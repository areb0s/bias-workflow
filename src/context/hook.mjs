// Glue between Pi's `session_before_compact` preparation and the brief module. Pure: the extension
// supplies the preparation, the session's conversation and the model call; this file decides what to
// ask and whether to accept the answer.
import { briefInstructions, classifyHandoff, validateBrief } from './brief.mjs';

export const modelKeyOf = (model) => (model ? `${model.provider}/${model.id}` : null);

// Build the model request for one compaction. The brief is the session model's next turn in the live
// conversation, so the request is the session's own request plus one user message, and the provider
// can serve everything before that message from its prompt cache. A cache hit needs the request to
// match the earlier one from its first byte, which takes two things:
//  - the conversation: `conversation` is Pi's projection of the session, the list every request of
//    the session is built from (system messages, the previous compaction summary as the first user
//    message, then everything since, custom messages and the messages Pi would have kept included).
//    A list rebuilt from the compaction preparation put the previous brief at the end instead.
//  - the fixed prefix: see livePrefixOf.
// `instruction` is the user message appended after the conversation. The new context is the brief
// alone: no earlier message is carried (firstKeptEntryId null for Pi). The baseline after a
// compaction is the fixed prefix plus the brief.
export function prepareBriefRequest({ preparation, conversation }) {
  const handoff = classifyHandoff(preparation.previousSummary);
  return { messages: [...conversation], instruction: briefInstructions({ handoff }), handoff, firstKeptEntryId: null };
}

// The fixed prefix of a provider request as it was sent: the tool declarations and the system prompt.
// Pi shapes both per request, after the session projection: a `before_agent_start` handler can replace
// the prompt for one run (and the replacement is gone once the run has settled, which is when the
// budget trigger compacts), and tool loadouts hide declarations. An extension sees neither step, only
// the outcome in `before_provider_request`. So the extension records the prefix of the session's last
// request there and the brief request is sent with it. Returns null for a payload without either.
export function livePrefixOf(payload) {
  if (!payload || typeof payload !== 'object') return null;
  const { model, tools, system } = payload;
  if (typeof model !== 'string' || (tools === undefined && system === undefined)) return null;
  return { model, tools, system };
}

// The brief request's payload with the recorded prefix in place of its own. Undefined (the payload
// stays as built) when nothing is recorded or the model differs.
export function withLivePrefix(payload, live) {
  if (!live || !payload || typeof payload !== 'object' || payload.model !== live.model) return undefined;
  const out = { ...payload };
  if (live.tools !== undefined) out.tools = live.tools;
  if (live.system !== undefined) out.system = live.system;
  return out;
}

// What the compaction handler returns when no brief was produced. The compaction is cancelled: the
// session stays as it was and the budget trigger tries again at the next idle point. Only an
// overflowed context goes on to Pi's default summary (undefined), because the brief request is that
// same conversation plus the instruction and the session cannot continue without a compaction.
export function briefFailureResult(reason) {
  return reason === 'overflow' ? undefined : { cancel: true };
}

// Accept or refuse a generated brief. Refusal is handled by `briefFailureResult`.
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
// every assistant text that followed it, in chronological order (including progress and background
// follow-ups). Tool calls, tool results, thinking and custom replay entries are left out.
export function recentTurns(branchEntries, firstKeptEntryId, turns = 10) {
  const entries = branchEntries ?? [];
  const cut = entries.findIndex((e) => e.id === firstKeptEntryId);
  const out = [];
  let answers = [];
  for (let i = (cut < 0 ? entries.length : cut) - 1; i >= 0 && out.length < turns; i--) {
    const m = entries[i].type === 'message' ? entries[i].message : null;
    if (m?.role === 'assistant' && Array.isArray(m.content)) {
      const text = m.content.filter((p) => p && p.type === 'text').map((p) => p.text ?? '').join('\n').trim();
      if (text) answers.push(text);
    } else if (m?.role === 'user') {
      const user = userMessageText(m).trim();
      if (user || answers.length) out.push({ user, assistants: answers.reverse() });
      answers = [];
    }
  }
  return out.reverse();
}

// Read both current replay lists and the single-answer shape persisted by older versions.
// An explicit list takes precedence, so a legacy field cannot duplicate an answer.
export function replayAssistantTexts(turn) {
  const texts = Array.isArray(turn?.assistants) ? turn.assistants : [turn?.assistant];
  return texts.filter((text) => typeof text === 'string' && text.trim());
}
