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
import { type ContextConfig, normalizeConfig, type RawContextConfig, resolveForModel } from './brief.ts';

export const CONFIG_FILE = 'bias-workflow.json';

export function loadContextConfig({ projectDir, homeDir, readFile = (f) => readFileSync(f, 'utf8'), exists = existsSync }: { projectDir?: string; homeDir?: string; readFile?: (file: string) => string; exists?: (file: string) => boolean } = {}) {
  const candidates: string[] = [];
  if (projectDir) candidates.push(path.join(projectDir, '.pi', CONFIG_FILE));
  if (homeDir) candidates.push(path.join(homeDir, '.pi', 'agent', CONFIG_FILE));
  const problems: string[] = [];
  for (const file of candidates) {
    if (!exists(file)) continue;
    let raw: { context?: RawContextConfig } | null;
    try { raw = JSON.parse(readFile(file)); } catch (e) { problems.push(`${file}: ${(e as Error).message}`); continue; }
    const section = raw && typeof raw === 'object' ? raw.context ?? {} : {};
    const n = normalizeConfig(section);
    return { config: n.config, problems: [...problems, ...n.problems.map((p) => `${file}: context.${p}`)] };
  }
  return { config: normalizeConfig({}).config, problems };
}

// Per-session policy object. The host feeds token counts; the policy answers whether to compact now
// and records the outcome so the next baseline is measured fresh.
export function createContextPolicy(config: ContextConfig, { modelKey = null }: { modelKey?: string | null } = {}) {
  let resolved = resolveForModel(config, modelKey);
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
  const state: { baseline: number | null; baselineProvisional: boolean; carriedGrowth: number; lastTokens: number | null } = {
    baseline: null, baselineProvisional: true, carriedGrowth: 0, lastTokens: null,
  };

  const setBaseline = (tokens: number) => {
    state.baseline = Math.max(0, Math.round(tokens - state.carriedGrowth));
    state.carriedGrowth = 0;
    state.baselineProvisional = false;
  };
  // The prefix is about to differ: keep what was added since the baseline as carried growth.
  const invalidate = () => {
    if (!state.baselineProvisional && state.baseline !== null && state.lastTokens !== null) state.carriedGrowth = Math.max(0, state.lastTokens - state.baseline);
    state.baselineProvisional = true;
  };

  return {
    get resolved() { return resolved; },
    get state() { return { ...state }; },
    setModel(nextModelKey: string | null) {
      if (nextModelKey !== modelKey) invalidate();
      modelKey = nextModelKey;
      resolved = resolveForModel(config, modelKey);
    },

    // First assistant response after a compaction (or start / switch): `promptTokens` is what the
    // provider counted for the request (input + cache read + cache write), which is prefix + brief +
    // kept messages + the user message; `userMessageTokens` is an estimate of that user message.
    // Returns the new baseline, or null when the baseline was already measured.
    onFirstResponse({ promptTokens, userMessageTokens = 0 }: { promptTokens: number; userMessageTokens?: number }) {
      if (!Number.isFinite(promptTokens) || !state.baselineProvisional) return null;
      setBaseline(promptTokens - Math.max(0, userMessageTokens || 0));
      return state.baseline;
    },

    // Session restart: the recorded baseline and the last measured size, so growth is carried.
    restore({ baseline, lastTokens = null }: { baseline: number; lastTokens?: number | null }) {
      if (!Number.isFinite(baseline)) return;
      state.baseline = baseline; state.baselineProvisional = false;
      state.lastTokens = Number.isFinite(lastTokens) ? lastTokens : null;
      invalidate(); // the prefix may differ after a restart (tools, extensions): re-measure, carry growth
    },

    // Called when the host knows the current context size (after each agent turn). The host compacts
    // when `trigger` is true. `calibrated`: no first-response measurement arrived, so this one became
    // the baseline.
    onTokens({ tokens }: { tokens: number }) {
      if (!Number.isFinite(tokens)) return { trigger: false, calibrated: false };
      state.lastTokens = tokens;
      if (state.baselineProvisional) { setBaseline(tokens); return { trigger: false, calibrated: true }; }
      return { trigger: tokens - state.baseline! > resolved.budgetTokens, calibrated: false };
    },

    // Record a completed compaction. The size it left behind is unknown until the next response
    // measures it (`onFirstResponse`, or the end-of-turn fallback).
    recordCompaction() {
      state.baseline = null;
      state.baselineProvisional = true;
      state.carriedGrowth = 0;
      state.lastTokens = null;
    },
  };
}
