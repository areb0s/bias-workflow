// Stateful trigger policy and config loading for brief-style compaction.
//
// One trigger: the absolute token budget, applied to growth since the measured baseline (so the
// fixed prefix never counts). A finished workflow run does not compact: the main session still needs
// the conversation that produced the spec to judge the result. Percent-of-window thresholds are
// deliberately not supported: they scale with the model window, not the task.
//
// Config lookup: <project>/.pi/bias-workflow.json → ~/.pi/agent/bias-workflow.json → defaults; the
// `context` key holds this module's settings. There is no `enabled` flag: disabling the bias-workflow
// package disables the policy.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { normalizeConfig, resolveForModel, shouldTrigger } from './brief.mjs';

export const CONFIG_FILE = 'bias-workflow.json';

/**
 * @param {{ projectDir?: string, homeDir?: string, readFile?: (file: string) => string, exists?: (file: string) => boolean }} [options]
 */
export function loadContextConfig({ projectDir, homeDir, readFile = (f) => readFileSync(f, 'utf8'), exists = existsSync } = {}) {
  const candidates = [];
  if (projectDir) candidates.push({ scope: 'project', file: path.join(projectDir, '.pi', CONFIG_FILE) });
  if (homeDir) candidates.push({ scope: 'user', file: path.join(homeDir, '.pi', 'agent', CONFIG_FILE) });
  const problems = [];
  for (const c of candidates) {
    if (!exists(c.file)) continue;
    let raw;
    try { raw = JSON.parse(readFile(c.file)); } catch (e) { problems.push(`${c.file}: ${e.message}`); continue; }
    const section = raw && typeof raw === 'object' ? raw.context ?? {} : {};
    const n = normalizeConfig(section);
    return { config: n.config, source: c, problems: [...problems, ...n.problems.map((p) => `${c.file}: context.${p}`)] };
  }
  return { config: normalizeConfig({}).config, source: null, problems };
}

// Per-session policy object. The host feeds token counts; the policy answers whether to compact now
// and records the outcome so the next baseline is measured fresh.
/**
 * @param {ReturnType<typeof normalizeConfig>['config']} config
 * @param {{ modelKey?: string | null, contextWindow?: number, reserveTokens?: number }} [options]
 */
export function createContextPolicy(config, { modelKey = null, contextWindow = Infinity, reserveTokens = 16384 } = {}) {
  let resolved = resolveForModel(config, modelKey, contextWindow, reserveTokens);
  // `baseline` is the provider-measured context size the budget is counted from: prefix + brief +
  // the recent messages Pi kept, i.e. the state right after the last compaction. It is unknown
  // (null) right after a compaction and provisional (stale) at session start and after a model
  // switch, because the fixed prefix differs per provider and Pi cannot measure until the next
  // model response; no decision uses the baseline until it has been measured.
  // The preferred measurement is the first response's prompt size minus the user message that
  // triggered it (`onFirstResponse`); the first end-of-turn measurement is the fallback. Growth =
  // tokens - baseline is then content added since the compaction, whatever the prefix is.
  // When the prefix changes (model switch, restart) the growth so far is carried into the new
  // baseline instead of being forgiven.
  const state = {
    baseline: null, baselineProvisional: true, baselineSource: null, baselineModelKey: modelKey,
    carriedGrowth: 0, lastTokens: null,
    compactions: 0, lastReason: null,
  };

  const setBaseline = (tokens, source) => {
    state.baseline = Math.max(0, Math.round(tokens - state.carriedGrowth));
    state.carriedGrowth = 0;
    state.baselineProvisional = false;
    state.baselineSource = source;
    state.baselineModelKey = modelKey;
  };
  // End-of-turn fallback: only when no first-response measurement arrived.
  const calibrate = (tokens) => {
    if (!Number.isFinite(tokens)) return false;
    state.lastTokens = tokens;
    if (!state.baselineProvisional && state.baseline !== null) return false;
    setBaseline(tokens, 'turn-end');
    return true;
  };
  // The prefix is about to differ: keep what was added since the baseline as carried growth.
  const invalidate = () => {
    if (state.baseline !== null && state.lastTokens !== null && !state.baselineProvisional) state.carriedGrowth = Math.max(0, state.lastTokens - state.baseline);
    state.baselineProvisional = true;
  };

  return {
    get resolved() { return resolved; },
    get state() { return { ...state }; },
    /** @param {string | null} nextModelKey @param {number} [nextWindow] */
    setModel(nextModelKey, nextWindow = contextWindow) {
      if (nextModelKey !== state.baselineModelKey) { invalidate(); state.baselineModelKey = nextModelKey; }
      modelKey = nextModelKey; contextWindow = nextWindow;
      resolved = resolveForModel(config, modelKey, contextWindow, reserveTokens);
      return resolved;
    },

    // First assistant response after a compaction (or start / switch): `promptTokens` is what the
    // provider counted for the request (input + cache read + cache write), which is prefix + brief +
    // kept messages + the user message; `userMessageTokens` is an estimate of that user message.
    // Returns the new baseline, or null when the baseline was already measured.
    /** @param {{ promptTokens: number | null, userMessageTokens?: number }} m @returns {number | null} */
    onFirstResponse({ promptTokens, userMessageTokens = 0 }) {
      if (!Number.isFinite(promptTokens)) return null;
      if (!state.baselineProvisional && state.baseline !== null) return null;
      setBaseline(promptTokens - Math.max(0, userMessageTokens || 0), 'first-response');
      return state.baseline;
    },

    // Session restart: the recorded baseline and the last measured size, so growth is carried.
    /** @param {{ baseline: number | null, lastTokens?: number | null }} r */
    restore({ baseline, lastTokens = null }) {
      if (!Number.isFinite(baseline)) return;
      state.baseline = baseline; state.baselineProvisional = false; state.baselineSource = 'restored';
      state.lastTokens = Number.isFinite(lastTokens) ? lastTokens : null;
      invalidate(); // the prefix may differ after a restart (tools, extensions): re-measure, carry growth
    },

    // Called when the host knows the current context size (after each agent turn). The host compacts
    // when `trigger` is true.
    onTokens({ tokens }) {
      if (calibrate(tokens)) return { trigger: false, reason: 'baseline-calibrated', baseline: state.baseline };
      return shouldTrigger({ tokens, baseline: state.baseline, budgetTokens: resolved.budgetTokens, windowCeiling: resolved.windowCeiling });
    },

    // Record a completed compaction. The size it left behind is unknown until the next response
    // measures it (`onFirstResponse`, or the end-of-turn fallback).
    recordCompaction({ reason = 'over-budget' } = {}) {
      state.baseline = null;
      state.baselineProvisional = true;
      state.baselineSource = null;
      state.carriedGrowth = 0;
      state.lastTokens = null;
      state.compactions++;
      state.lastReason = reason;
    },
  };
}
