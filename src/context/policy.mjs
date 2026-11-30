// Stateful trigger policy and config loading for brief-style compaction.
//
// Primary trigger: a bias-workflow run completed (the unit of work changed, so the context should be
// reset to a brief). Safety net: the absolute token budget, applied to growth since the measured
// baseline (so the fixed prefix never counts). The event trigger obeys the consecutive-compaction
// guard (at least `minNewTokensBetweenCompactions` of new context since the baseline). Percent-of-window
// thresholds are deliberately not supported: they scale with the model window, not the task.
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

// Per-session policy object. The host feeds token counts and events; the policy answers whether to
// compact now and records the outcome so the guard has a reference point.
/**
 * @param {ReturnType<typeof normalizeConfig>['config']} config
 * @param {{ modelKey?: string | null, contextWindow?: number, reserveTokens?: number }} [options]
 */
export function createContextPolicy(config, { modelKey = null, contextWindow = Infinity, reserveTokens = 16384 } = {}) {
  let resolved = resolveForModel(config, modelKey, contextWindow, reserveTokens);
  // `baseline` is the provider-measured context size the budget is counted from. It is provisional
  // (an estimate, or stale) right after a compaction, at session start and after a model switch,
  // because the fixed prefix differs per provider and Pi cannot measure until the next model response.
  // The first real measurement replaces it without triggering. Growth = tokens - baseline is pure
  // content, whatever the prefix is (9K bare, 30-50K behind a provider that wraps the prompt).
  const state = { baseline: null, baselineProvisional: true, baselineModelKey: modelKey, measuredSinceCompaction: false, compactions: 0, lastReason: null, pendingEvent: null };

  const calibrate = (tokens) => {
    if (!Number.isFinite(tokens)) return false;
    state.measuredSinceCompaction = true;
    if (!state.baselineProvisional && state.baseline !== null) return false;
    state.baseline = tokens;
    state.baselineProvisional = false;
    state.baselineModelKey = modelKey;
    return true;
  };
  const guard = (tokens) => state.baseline !== null && Number.isFinite(tokens) && tokens - state.baseline < resolved.minNewTokensBetweenCompactions;

  return {
    get resolved() { return resolved; },
    get state() { return { ...state }; },
    /** @param {string | null} nextModelKey @param {number} [nextWindow] */
    setModel(nextModelKey, nextWindow = contextWindow) {
      if (nextModelKey !== state.baselineModelKey) state.baselineProvisional = true; // different prefix: re-measure
      modelKey = nextModelKey; contextWindow = nextWindow;
      resolved = resolveForModel(config, modelKey, contextWindow, reserveTokens);
      return resolved;
    },

    // Called when a workflow run finishes. Returns a decision; the host compacts when `trigger` is true.
    onWorkflowRunCompleted({ tokens }) {
      if (!resolved.triggers.workflowRunCompleted) return { trigger: false, reason: 'event-trigger-disabled' };
      // A run that finished before any model turn since the last compaction has nothing new to brief.
      const nothingSinceCompaction = state.compactions > 0 && !state.measuredSinceCompaction;
      const justCalibrated = calibrate(tokens);
      if (nothingSinceCompaction || (!justCalibrated && guard(tokens))) return { trigger: false, reason: 'too-soon-after-compaction', newTokens: tokens - state.baseline };
      state.pendingEvent = 'workflow-run-completed';
      return { trigger: true, reason: 'workflow-run-completed' };
    },

    // Called when the host knows the current context size (e.g. after each agent turn).
    onTokens({ tokens }) {
      if (!resolved.triggers.budget) return { trigger: false, reason: 'budget-trigger-disabled' };
      if (calibrate(tokens)) return { trigger: false, reason: 'baseline-calibrated', baseline: tokens };
      return shouldTrigger({ tokens, baseline: state.baseline, budgetTokens: resolved.budgetTokens, windowCeiling: resolved.windowCeiling });
    },

    // Record a completed compaction and the (estimated) context size it left behind.
    recordCompaction({ tokensAfter, reason = state.pendingEvent ?? 'over-budget' }) {
      state.baseline = Number.isFinite(tokensAfter) ? tokensAfter : 0;
      state.baselineProvisional = true;
      state.measuredSinceCompaction = false;
      state.compactions++;
      state.lastReason = reason;
      state.pendingEvent = null;
    },
  };
}
