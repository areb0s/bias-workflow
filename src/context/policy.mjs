// Stateful trigger policy and config loading for brief-style compaction.
//
// Primary trigger: a bias-workflow run completed (the unit of work changed, so the context should be
// reset to a brief). Safety net: the absolute token budget. Both obey the consecutive-compaction guard
// (at least `minNewTokensBetweenCompactions` of new context since the last compaction). Percent-of-window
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
  const state = { tokensAtLastCompaction: null, compactions: 0, lastReason: null, pendingEvent: null };

  const guard = (tokens) => state.tokensAtLastCompaction !== null && Number.isFinite(tokens) && tokens - state.tokensAtLastCompaction < resolved.minNewTokensBetweenCompactions;

  return {
    get resolved() { return resolved; },
    get state() { return { ...state }; },
    /** @param {string | null} nextModelKey @param {number} [nextWindow] */
    setModel(nextModelKey, nextWindow = contextWindow) { modelKey = nextModelKey; contextWindow = nextWindow; resolved = resolveForModel(config, modelKey, contextWindow, reserveTokens); return resolved; },

    // Called when a workflow run finishes. Returns a decision; the host compacts when `trigger` is true.
    onWorkflowRunCompleted({ tokens }) {
      if (!resolved.triggers.workflowRunCompleted) return { trigger: false, reason: 'event-trigger-disabled' };
      if (guard(tokens)) return { trigger: false, reason: 'too-soon-after-compaction', newTokens: tokens - state.tokensAtLastCompaction };
      state.pendingEvent = 'workflow-run-completed';
      return { trigger: true, reason: 'workflow-run-completed' };
    },

    // Called when the host knows the current context size (e.g. after each agent turn).
    onTokens({ tokens }) {
      if (!resolved.triggers.budget) return { trigger: false, reason: 'budget-trigger-disabled' };
      return shouldTrigger({ tokens, budgetTokens: resolved.budgetTokens, tokensAtLastCompaction: state.tokensAtLastCompaction, minNewTokensBetweenCompactions: resolved.minNewTokensBetweenCompactions });
    },

    // Record a completed compaction and the context size it left behind.
    recordCompaction({ tokensAfter, reason = state.pendingEvent ?? 'over-budget' }) {
      state.tokensAtLastCompaction = Number.isFinite(tokensAfter) ? tokensAfter : 0;
      state.compactions++;
      state.lastReason = reason;
      state.pendingEvent = null;
    },
  };
}
