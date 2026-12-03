// Glue between Pi's `session_before_compact` preparation and the brief module. Pure: the extension
// supplies the preparation, the branch entries and the model call; this file decides what to ask
// and whether to accept the answer.
import { buildHandoffInstruction, classifyHandoff, validateBrief } from './brief.mjs';
import { harvestUserMessages } from './harvest.mjs';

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

// Messages Pi planned to keep (from its `compaction.keepRecentTokens` cut point to the end of the
// branch). Pi leaves them out of `messagesToSummarize` because they would stay verbatim; this hook
// keeps nothing, so they must reach the brief instead, or the newest work is lost. Custom messages
// (extension-injected context such as bias-memory recall) are included the way Pi's projection
// includes them in `messagesToSummarize`; `convertToLlm` renders them as user messages.
export function keptMessagesAfter(branchEntries, firstKeptEntryId) {
  const entries = branchEntries ?? [];
  const start = entries.findIndex((e) => e.id === firstKeptEntryId);
  if (start < 0) return [];
  const out = [];
  for (const e of entries.slice(start)) {
    if (e.type === 'message' && e.message && e.message.role !== 'system') out.push(e.message);
    else if (e.type === 'custom_message') out.push({ role: 'custom', customType: e.customType, content: e.content ?? [], display: e.display, details: e.details, timestamp: typeof e.timestamp === 'string' ? Date.parse(e.timestamp) : e.timestamp });
  }
  return out;
}

// Build the model request for one compaction. `resolved` comes from resolveForModel(). The brief is
// the session model's next turn in the live conversation: `messages` are the conversation so far
// and `instruction` is the user message appended after them. The new context is the brief alone: no
// earlier message is carried (firstKeptEntryId null for Pi), so the messages Pi would have kept join
// the conversation the writer sees. The baseline after a compaction is then the fixed prefix plus the brief.
export function prepareBriefRequest({ preparation, branchEntries, resolved }) {
  const kept = keptMessagesAfter(branchEntries, preparation.firstKeptEntryId);
  const messages = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages, ...kept];
  const firstKeptEntryId = null;
  const handoff = classifyHandoff(preparation.previousSummary);
  let candidates = [];
  let harvest = null;
  if (handoff.kind !== 'brief') {
    const excludeIds = windowEntryIds(branchEntries, messages);
    const h = harvestUserMessages(branchEntries, { excludeIds, maxTotalTokens: resolved.candidateMaxTokens });
    candidates = h.candidates;
    harvest = { total: h.total, dropped: h.dropped, tokensEst: h.tokensEst };
  }
  const instruction = buildHandoffInstruction({ previousHandoff: handoff, candidates });
  return { messages, instruction, handoff, candidates, harvest, firstKeptEntryId, keptMessages: kept.length };
}

// Accept or refuse a generated brief. Refusal means the caller falls back to Pi's default summary.
export function acceptBrief(text) {
  const trimmed = (text ?? '').trim();
  if (!trimmed) return { ok: false, problems: ['empty brief'], brief: null, tokens: 0 };
  const check = validateBrief(trimmed);
  return { ok: check.ok, problems: check.problems, brief: check.ok ? trimmed : null, tokens: check.tokens };
}

// Output limit for the brief request. We set no cap of our own: undefined lets the provider use the
// model's own output limit. A number is returned only when the context window has less room than
// that, because providers refuse a request whose input plus output limit exceeds the window.
// `windowCeiling` is the window minus Pi's reserve, which also absorbs the input estimate's error.
export function outputLimitFor({ modelMaxTokens, windowCeiling, inputTokens }) {
  if (!(modelMaxTokens > 0) || !Number.isFinite(windowCeiling) || !Number.isFinite(inputTokens)) return undefined;
  const room = Math.max(1, Math.floor(windowCeiling - inputTokens));
  return modelMaxTokens <= room ? undefined : room;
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

// The conversation a compaction removes from the screen, for the display-only entry: the last `turns`
// user messages before `firstKeptEntryId` (the compaction's own id when nothing is kept), each with
// the last assistant text that followed it. Tool calls, tool results and thinking are left out.
export function recentTurns(branchEntries, firstKeptEntryId, turns = 10) {
  const entries = branchEntries ?? [];
  const cut = entries.findIndex((e) => e.id === firstKeptEntryId);
  const out = [];
  let answer = '';
  for (let i = (cut < 0 ? entries.length : cut) - 1; i >= 0 && out.length < turns; i--) {
    const m = entries[i].type === 'message' ? entries[i].message : null;
    if (m?.role === 'assistant' && !answer && Array.isArray(m.content)) answer = m.content.filter((p) => p && p.type === 'text').map((p) => p.text ?? '').join('\n').trim();
    else if (m?.role === 'user') {
      const user = userMessageText(m).trim();
      if (user || answer) out.push({ user, assistant: answer });
      answer = '';
    }
  }
  return out.reverse();
}
