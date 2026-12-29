// Glue between Pi's `session_before_compact` preparation and the brief module. Pure: the extension
// supplies the preparation, the session's conversation and the model call; this file decides what to
// ask and whether to accept the answer.
import type { CompactionEntry, ContextWithSystemEvent, ExtensionContext, SessionBeforeCompactEvent, SessionEntry, SessionMessageEntry, SessionProjection } from '@earendil-works/pi-coding-agent';
import { briefInstructions, classifyHandoff, harnessNote, validateBrief } from './brief.ts';

type Messages = ContextWithSystemEvent['messages'];

// Message list of the session's last request, and the session's leaf when it was sent.
export interface SentRequest {
  messages: Messages;
  leafId: string | null;
}

// One turn of the display-only entry. Older versions persisted a single `assistant` text.
export interface ReplayTurn {
  user: string;
  assistants?: string[];
  assistant?: string;
}

export const modelKeyOf = (model: ExtensionContext['model']) => (model ? `${model.provider}/${model.id}` : null);

// Build the model request for one compaction. The brief is the session model's next turn in the live
// conversation, so the request is the session's own request plus one user message, and the provider
// can serve everything before that message from its prompt cache. A cache hit needs the request to
// match the earlier one, which takes three things:
//  - the conversation: see liveConversation.
//  - the fixed prefix: see livePrefixOf.
//  - the thinking level: the extension passes the session's own to the model call.
// `instruction` is the user message appended after the conversation. The new context is the brief
// alone: no earlier message is carried (firstKeptEntryId null for Pi). The baseline after a
// compaction is the fixed prefix plus the brief.
export function prepareBriefRequest({ preparation, conversation, budgetTokens }: { preparation: Pick<SessionBeforeCompactEvent['preparation'], 'previousSummary'>; conversation: Messages; budgetTokens?: number }) {
  const handoff = classifyHandoff(preparation.previousSummary);
  return { messages: [...conversation], instruction: briefInstructions({ handoff, budgetTokens }), handoff, firstKeptEntryId: null };
}

// The conversation the brief continues: the message list the session last sent, then what the
// conversation gained after it. Pi's projection alone is not that list, because extensions can rewrite
// the messages of each request (`context` and `context_with_system`) without the session recording it.
// `sent` is the list with the id of the session's leaf when it was sent. When that entry is no longer in
// the projection (compacted away, another branch) or nothing is recorded, the projection is used: system
// messages, the previous compaction summary as the first user message, then everything since.
export function liveConversation(projection: SessionProjection, sent: SentRequest | null) {
  const at = projection.entries.findIndex((e) => e.sourceEntry.id === sent?.leafId);
  return at < 0 ? projection.messages : [...sent!.messages, ...projection.entries.slice(at + 1).flatMap((e) => e.messages)];
}

// The summary of the branch's newest compaction: what Pi passes as `preparation.previousSummary` on
// its own compaction path, for a compaction made at a turn boundary, where Pi prepares nothing.
export function lastCompactionSummary(branchEntries: SessionEntry[]) {
  const entries = branchEntries ?? [];
  for (let i = entries.length - 1; i >= 0; i--) if (entries[i]!.type === 'compaction') return (entries[i] as CompactionEntry).summary;
  return undefined;
}

// The fixed prefix of a provider request as it was sent: the tool declarations and the system prompt.
// Pi shapes both per request, after the session projection: a `before_agent_start` handler can replace
// the prompt for one run (and the replacement is gone once the run has settled, which is when the
// budget trigger compacts), and tool loadouts hide declarations. An extension sees neither step, only
// the outcome in `before_provider_request`. So the extension records the prefix of the session's last
// request there and the brief request is sent with it. Returns null for a payload without either.
export function livePrefixOf(payload: unknown) {
  if (!payload || typeof payload !== 'object') return null;
  const { model, tools, system } = payload as Record<string, unknown>;
  if (typeof model !== 'string' || (tools === undefined && system === undefined)) return null;
  return { model, tools, system };
}

// The brief request's payload with the recorded prefix in place of its own. Undefined (the payload
// stays as built) when nothing is recorded or the model differs.
export function withLivePrefix(payload: unknown, live: ReturnType<typeof livePrefixOf>) {
  if (!live || !payload || typeof payload !== 'object' || (payload as Record<string, unknown>).model !== live.model) return undefined;
  const out: Record<string, unknown> = { ...payload };
  if (live.tools !== undefined) out.tools = live.tools;
  if (live.system !== undefined) out.system = live.system;
  return out;
}

// Accept or refuse a generated brief. A refused brief cancels the compaction (see the extension).
// An accepted one gets the harness note on top, in place of any the model copied from the previous brief.
export function acceptBrief(text: string, budgetTokens: number) {
  const trimmed = (text ?? '').trim();
  if (!trimmed) return { ok: false, problems: ['empty brief'], brief: null, tokens: 0 };
  const check = validateBrief(trimmed);
  const brief = check.ok ? `${harnessNote(budgetTokens)}\n\n${trimmed.replace(/^> Harness note:.*\n?/gm, '').trim()}` : null;
  return { ok: check.ok, problems: check.problems, brief, tokens: check.tokens };
}

// Provider-counted size of a request: everything the model read. Excludes the response.
export function promptTokensOf(usage: CompactionEntry['usage']) {
  if (!usage) return null;
  const n = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
  return n > 0 ? n : null;
}

// Text of a user message (string or text parts), for the user-message estimate.
export function userMessageText(message: Messages[number]) {
  if (!message || message.role !== 'user') return '';
  const c = message.content;
  if (typeof c === 'string') return c;
  return Array.isArray(c) ? c.filter((p) => p && p.type === 'text').map((p) => p.text ?? '').join('\n') : '';
}

// The conversation a compaction removes from the screen, for the display-only entry: the last `turns`
// user messages before `firstKeptEntryId` (the compaction's own id when nothing is kept), each with
// every assistant text that followed it, in chronological order (including progress and background
// follow-ups). Tool calls, tool results, thinking and custom replay entries are left out.
export function recentTurns(branchEntries: SessionEntry[], firstKeptEntryId: string | null, turns = 10) {
  const entries = branchEntries ?? [];
  const cut = entries.findIndex((e) => e.id === firstKeptEntryId);
  const out: ReplayTurn[] = [];
  let answers: string[] = [];
  for (let i = (cut < 0 ? entries.length : cut) - 1; i >= 0 && out.length < turns; i--) {
    const m = entries[i]!.type === 'message' ? (entries[i] as SessionMessageEntry).message : null;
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
export function replayAssistantTexts(turn: ReplayTurn) {
  const texts = Array.isArray(turn?.assistants) ? turn.assistants : [turn?.assistant];
  return texts.filter((text) => typeof text === 'string' && text.trim()) as string[];
}
