// Glue between Pi's `session_before_compact` preparation and the brief module. Pure: the extension
// supplies the preparation, the branch entries and the model call; this file decides what to ask
// and whether to accept the answer.
import { buildBriefPrompt, classifyHandoff, estimateTokensFromText, validateBrief } from './brief.mjs';
import { harvestUserMessages } from './harvest.mjs';

// Only for the provisional post-compaction estimate (replaced by the first real measurement). A bare
// session measured ~9K; behind a provider that wraps the prompt and tools it was 30-50K.
export const PREFIX_TOKENS_ESTIMATE = 9000;
// Pi's default for `compaction.keepRecentTokens` (docs/settings.md); the host passes the live value.
export const PI_KEEP_RECENT_TOKENS_DEFAULT = 20000;

export const modelKeyOf = (model) => (model ? `${model.provider}/${model.id}` : null);

// Which entries are still in the window: identity with the prepared messages when possible,
// otherwise anything at or after the first summarized message's timestamp.
function windowEntryIds(branchEntries, messages) {
  const inWindow = new Set(messages);
  const ids = new Set();
  let earliest = Infinity;
  for (const m of messages) if (Number.isFinite(m?.timestamp) && m.timestamp < earliest) earliest = m.timestamp;
  for (const e of branchEntries ?? []) {
    if (e.type !== 'message') continue;
    const ts = typeof e.timestamp === 'string' ? Date.parse(e.timestamp) : e.timestamp;
    if (inWindow.has(e.message) || (Number.isFinite(ts) && ts >= earliest)) ids.add(e.id);
  }
  return ids;
}

// Build the model request for one compaction. `resolved` comes from resolveForModel().
export function prepareBriefRequest({ preparation, branchEntries, resolved }) {
  const messages = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages];
  const handoff = classifyHandoff(preparation.previousSummary);
  let candidates = [];
  let harvest = null;
  if (handoff.kind !== 'brief') {
    const excludeIds = windowEntryIds(branchEntries, messages);
    const h = harvestUserMessages(branchEntries, { excludeIds, maxTotalTokens: resolved.candidateMaxTokens });
    candidates = h.candidates;
    harvest = { total: h.total, dropped: h.dropped, tokensEst: h.tokensEst };
  }
  return { messages, handoff, candidates, harvest, build: (conversationText) => buildBriefPrompt({ conversationText, previousHandoff: handoff, candidates, briefMaxTokens: resolved.briefMaxTokens }) };
}

// Accept or refuse a generated brief. Refusal means the caller falls back to Pi's default summary.
export function acceptBrief(text, resolved) {
  const trimmed = (text ?? '').trim();
  if (!trimmed) return { ok: false, problems: ['empty brief'], brief: null, tokens: 0 };
  const check = validateBrief(trimmed, { briefMaxTokens: resolved.briefMaxTokens });
  return { ok: check.ok, problems: check.problems, brief: check.ok ? trimmed : null, tokens: check.tokens };
}

// Context size right after a compaction, for the consecutive-compaction guard (Pi reports null
// until the next assistant response). `keepRecentTokens` is Pi's setting: what it left uncompacted.
export function estimateAfterCompaction(briefText, keepRecentTokens = PI_KEEP_RECENT_TOKENS_DEFAULT, prefixTokens = PREFIX_TOKENS_ESTIMATE) {
  return prefixTokens + estimateTokensFromText(briefText) + keepRecentTokens;
}

// Provider-counted size of a request: everything the model read. Excludes the response.
export function promptTokensOf(usage) {
  if (!usage) return null;
  const n = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
  return n > 0 ? n : null;
}

// Text of a user message (string or text parts), for the user-message estimate.
export function userMessageText(message) {
  if (!message || message.role !== 'user') return '';
  const c = message.content;
  if (typeof c === 'string') return c;
  return Array.isArray(c) ? c.filter((p) => p && p.type === 'text').map((p) => p.text ?? '').join('\n') : '';
}
