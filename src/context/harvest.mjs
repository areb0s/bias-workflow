// Harvest the user's own sentences from a Pi session so a brief can quote them verbatim even when the
// messages have already been compacted away (transition from a Pi summary, or any non-brief handoff).
//
// Input is Pi session entries (session-format.md): { type: 'message', id, timestamp, message: { role,
// content: string | [{ type: 'text', text }] } }. Output is a bounded, oldest-first candidate list.
import { estimateTokensFromText } from './brief.mjs';

export function userTextOf(message) {
  if (!message || message.role !== 'user') return null;
  const c = message.content;
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.filter((p) => p && p.type === 'text' && typeof p.text === 'string').map((p) => p.text).join('\n');
  return null;
}

// Pi marks injected user-role content (tool results rendered as user turns, system reminders) in ways
// that differ by provider; the common signal is XML-ish wrappers at the start. Keep real user prose.
const INJECTED = /^\s*<(system-reminder|tool_result|function_results|attached-files?|context)\b/i;

export function harvestUserMessages(entries, { excludeIds = new Set(), maxCharsPerMessage = 400, maxTotalTokens = 6000 } = {}) {
  const out = [];
  for (const e of entries ?? []) {
    if (!e || e.type !== 'message' || excludeIds.has(e.id)) continue;
    const text = userTextOf(e.message);
    if (!text || !text.trim() || INJECTED.test(text)) continue;
    const trimmed = text.trim().replace(/\s*\n\s*/g, ' ⏎ ');
    out.push({ id: e.id ?? null, timestamp: e.timestamp ?? null, text: trimmed.length > maxCharsPerMessage ? trimmed.slice(0, maxCharsPerMessage) + '…' : trimmed, chars: trimmed.length });
  }
  // Bound the block: constraints are short, so drop the longest messages first until under the cap.
  const tokens = (list) => list.reduce((n, c) => n + estimateTokensFromText(c.text) + 8, 0);
  let kept = out;
  let dropped = 0;
  while (kept.length && tokens(kept) > maxTotalTokens) {
    let longest = 0;
    for (let i = 1; i < kept.length; i++) if (kept[i].text.length > kept[longest].text.length) longest = i;
    kept = kept.filter((_, i) => i !== longest);
    dropped++;
  }
  return { candidates: kept.map(({ chars, ...c }) => c), total: out.length, dropped, tokensEst: tokens(kept) };
}
