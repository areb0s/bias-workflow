// Chat approval of a workflow agreement (pure; tested without Pi).
//
// `run` without an approval token shows the agreement and records an `agreement-shown` entry carrying
// a token: a hash of the config file bytes and the output directory. The model presents the agreement
// in the chat and asks the user. `run` with that token launches only when
//   1. an `agreement-shown` entry with the token is on the current branch,
//   2. the config file still hashes to the token (any edit after the user saw it invalidates it), and
//   3. a user message was sent after that entry (the model cannot write user messages), and
//   4. no run was launched with the token yet (one approval, one run).
// Whether that user message actually says yes is judged by the model; the launch result quotes it.
import { createHash } from 'node:crypto';

export const SHOWN = 'agreement-shown';
export const LAUNCHED = 'launched';

export function approvalToken(configBytes, output) {
  return createHash('sha256').update(configBytes).update('\0').update(String(output)).digest('hex').slice(0, 16);
}

function userText(message) {
  const c = message.content;
  if (typeof c === 'string') return c;
  return Array.isArray(c) ? c.filter((p) => p && p.type === 'text').map((p) => p.text ?? '').join('\n') : '';
}

// entries: the session branch, oldest first. customType: the extension's custom entry type.
// Returns { ok: true, shown, reply } or { ok: false, reason }.
export function checkApproval(entries, customType, token, configBytes) {
  let at = -1;
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e?.type === 'custom' && e.customType === customType && e.data?.kind === SHOWN && e.data.token === token) { at = i; break; }
  }
  if (at < 0) return { ok: false, reason: 'unknown approval token: run without approval first so the user sees the agreement' };
  const shown = entries[at].data;
  if (approvalToken(configBytes, shown.output) !== token) return { ok: false, reason: 'the config changed after the agreement was shown: run without approval again and show the new agreement' };
  if (entries.slice(at + 1).some((e) => e?.type === 'custom' && e.customType === customType && e.data?.kind === LAUNCHED && e.data.approval === token)) return { ok: false, reason: 'this approval was already used for a run: run without approval again and ask the user again' };
  // The latest user message is the one quoted: earlier replies may be questions about the agreement.
  for (let i = entries.length - 1; i > at; i--) {
    const m = entries[i]?.type === 'message' ? entries[i].message : null;
    if (m?.role === 'user') return { ok: true, shown, reply: userText(m) };
  }
  return { ok: false, reason: 'no user message since the agreement was shown: present it in the chat and wait for the user to approve' };
}
