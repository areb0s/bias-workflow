// Command replay: corroborate what a worker's transcript shows it ran by re-running those commands
// in a copy of the delivered workspace. Ported from experiments/fd-review-lean/replay.mjs (gate loops
// 1-6 and the integrated loop); the run-directory lookup is gone because v2 owns the worker process
// and its session directory.
//
// Two sources of truth, never the claim text:
//   evidence — every simple command segment the transcript's bash calls ran, with the working
//              directory it ran in (tracked through `cd`). Authorized test/build segments are
//              replayed; a segment that succeeded in the transcript but fails on replay is
//              `contradicted-evidence` (the delivered workspace is not what was tested).
//   claims   — commandsRun[] from the worker's reply (optional). Each is segmented the same way and
//              linked to evidence by command + cwd. Linked and replayed → corroborated / contradicted;
//              linked but not replayable → not-replayable; not linked → unsupported (a reporting
//              defect, not by itself a failure). A claim the worker marked `failed` that fails on
//              replay is corroborated; one that passes is inconsistent.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

export const MAX_REPLAYED = 12;
export const REPLAY_TIMEOUT_MS = 120_000;

const runScript = (a) => a.length === 1 && isWorkspaceScript(a[0]);
const safeRunScript = (name) => name && !/install|publish|deploy|release|push/i.test(name);
// Programs we re-run, with the argument shape that keeps them a test/build step.
const ALLOW = [
  { program: 'node', test: (a) => a[0] === '--test', ok: (a) => a[0] === '--test' || runScript(a) },
  { program: 'npm', test: (a) => a[0] === 'test' || a[0] === 't', ok: (a) => a[0] === 'test' || a[0] === 't' || (a[0] === 'run' && safeRunScript(a[1])) },
  { program: 'pnpm', test: (a) => a[0] === 'test', ok: (a) => a[0] === 'test' || (a[0] === 'run' && safeRunScript(a[1])) },
  { program: 'yarn', test: (a) => a[0] === 'test', ok: (a) => a[0] === 'test' || (a[0] === 'run' && safeRunScript(a[1])) },
  { program: 'npx', test: (a) => ['vitest', 'jest', 'mocha', 'ava'].includes(a[0]), ok: (a) => ['vitest', 'jest', 'mocha', 'ava', 'tsc'].includes(a[0]) },
  { program: 'pytest', test: () => true, ok: () => true },
  { program: 'python', test: (a) => a[0] === '-m' && ['pytest', 'unittest'].includes(a[1]), ok: (a) => (a[0] === '-m' && ['pytest', 'unittest'].includes(a[1])) || runScript(a) },
  { program: 'python3', test: (a) => a[0] === '-m' && ['pytest', 'unittest'].includes(a[1]), ok: (a) => (a[0] === '-m' && ['pytest', 'unittest'].includes(a[1])) || runScript(a) },
  { program: 'go', test: (a) => a[0] === 'test', ok: (a) => ['test', 'vet', 'build'].includes(a[0]) },
  { program: 'cargo', test: (a) => a[0] === 'test', ok: (a) => ['test', 'check', 'build'].includes(a[0]) },
];
const DENY = /^(rm|git|curl|wget|ssh|sudo|docker|pip|pip3)$/;
const SHELL_SYNTAX = /[;&|<>`$(){}]/;

function isWorkspaceScript(s) {
  return typeof s === 'string' && /\.(mjs|cjs|js|py)$/.test(s) && !path.isAbsolute(s) && !/^[A-Za-z]:/.test(s) && !s.split(/[\\/]/).includes('..');
}
function samePath(a, b) {
  return path.resolve(a).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() === path.resolve(b).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

export function normalizeCommand(s) { return String(s ?? '').trim().replace(/\s+/g, ' '); }

// Shell-like tokenizer: splits on whitespace, honours single/double quotes, drops the quotes.
export function tokenize(command) {
  const out = [];
  let cur = '', inS = false, inD = false, had = false;
  for (const ch of command) {
    if (inS) { if (ch === "'") inS = false; else cur += ch; continue; }
    if (inD) { if (ch === '"') inD = false; else cur += ch; continue; }
    if (ch === "'") { inS = true; had = true; continue; }
    if (ch === '"') { inD = true; had = true; continue; }
    if (/\s/.test(ch)) { if (cur || had) { out.push(cur); cur = ''; had = false; } continue; }
    cur += ch;
  }
  if (cur || had) out.push(cur);
  return out;
}
const canonical = (argv) => argv.map((t) => (/\s/.test(t) ? JSON.stringify(t) : t)).join(' ');

// Strip redirects and the pipe tail from one simple command; returns the first pipe stage.
function stripRedirects(piece) {
  let s = piece;
  const pipe = s.search(/\s\|\s/);
  const piped = pipe >= 0;
  if (piped) s = s.slice(0, pipe);
  s = s.replace(/\s\d?>>?\s*\S+/g, '').replace(/\s\d>&\d/g, '').replace(/\s<\s*\S+/g, '');
  return { command: normalizeCommand(s), piped };
}

// Resolve the directory a `cd` lands in, relative to the workspace. Null when unknown or outside.
function cdTarget(arg, cwd, workspace) {
  if (!arg || arg === '-' || /[$~*]/.test(arg)) return null;
  if (path.isAbsolute(arg) || /^[A-Za-z]:/.test(arg) || arg.startsWith('/c/')) {
    const abs = arg.replace(/^\/([a-z])\//i, (_, d) => `${d.toUpperCase()}:/`);
    if (!workspace) return null;
    if (samePath(abs, workspace)) return '';
    const rel = path.relative(workspace, abs).replace(/\\/g, '/');
    return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : null;
  }
  if (cwd === null) return null;
  const rel = path.posix.normalize(path.posix.join(cwd || '.', arg.replace(/\\/g, '/')));
  return rel === '.' ? '' : rel.startsWith('..') ? null : rel;
}

// Split a transcript command into simple segments with the cwd each ran in.
// cwd: '' = workspace root, 'sub/dir' = relative, null = unknown or outside the workspace.
export function segments(command, workspace) {
  // A segment's success is implied by the whole call's success only when every connector after it
  // is `&&` (`a; b`, `a || b` and a pipe tail all hide a's exit code).
  const tokens = normalizeCommand(command).split(/\s*(&&|\|\||;|\n)\s*/);
  const parts = tokens.filter((_, i) => i % 2 === 0);
  const connectors = tokens.filter((_, i) => i % 2 === 1);
  let cwd = '';
  const stack = [];
  const out = [];
  for (let k = 0; k < parts.length; k++) {
    let raw = parts[k];
    if (!raw) continue;
    const outcomeImplied = connectors.slice(k).every((c) => c === '&&');
    let opened = 0;
    while (raw.startsWith('(')) { raw = raw.slice(1).trimStart(); opened++; }
    for (let i = 0; i < opened; i++) stack.push(cwd);
    let closed = 0;
    raw = raw.trimEnd();
    const outsideQuotes = (s) => (s.match(/"/g) ?? []).length % 2 === 0 && (s.match(/'/g) ?? []).length % 2 === 0;
    while (raw.endsWith(')') && outsideQuotes(raw.slice(0, -1))) { raw = raw.slice(0, -1).trimEnd(); closed++; }
    let { command: cmd, piped } = stripRedirects(raw);
    cmd = cmd.replace(/^(?:[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S*)\s+)+/, '');
    const argv = tokenize(cmd);
    if (argv.length) {
      const text = canonical(argv);
      if (argv[0] === 'cd') cwd = cdTarget(argv[1], cwd, workspace);
      else if (argv[0] === 'pushd') { stack.push(cwd); cwd = cdTarget(argv[1], cwd, workspace); }
      else if (argv[0] === 'popd') cwd = stack.length ? stack.pop() : cwd;
      else out.push({ command: text, argv, cwd, piped, outcomeKnown: outcomeImplied && !piped });
    }
    for (let i = 0; i < closed; i++) cwd = stack.length ? stack.pop() : cwd;
  }
  return out;
}

// Decide whether a simple segment may be replayed.
export function authorize(argv) {
  if (!argv || !argv.length) return { ok: false, reason: 'empty' };
  const program = argv[0].replace(/^.*[\\/]/, '').replace(/\.exe$/i, '');
  if (DENY.test(program)) return { ok: false, reason: 'denied-program' };
  if (argv.some((t) => SHELL_SYNTAX.test(t) && !/^[^;&|<>`$(){}]*\*[^;&|<>`$(){}]*$/.test(t))) return { ok: false, reason: 'shell-syntax' };
  const rule = ALLOW.find((r) => r.program === program);
  if (!rule) return { ok: false, reason: `program-not-allowlisted:${program}` };
  const args = argv.slice(1);
  if (!rule.ok(args)) return { ok: false, reason: 'arguments-not-allowlisted' };
  return { ok: true, program, isTestRunner: rule.test(args) };
}

// Expand a bare glob operand (e.g. tests/*.mjs) the way bash would. Only `*` within one segment.
export function expandArgv(argv, cwd) {
  const out = [];
  for (const a of argv) {
    if (!a.includes('*')) { out.push(a); continue; }
    const dir = path.dirname(a);
    const pattern = path.basename(a);
    if (pattern.includes('/') || dir.includes('*')) { out.push(a); continue; }
    const re = new RegExp('^' + pattern.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$');
    const full = path.join(cwd, dir);
    let names = [];
    try { names = existsSync(full) ? readdirSync(full).filter((n) => re.test(n)).sort() : []; } catch { /* keep literal */ }
    if (names.length === 0) out.push(a); else out.push(...names.map((n) => (dir === '.' ? n : path.posix.join(dir.replace(/\\/g, '/'), n))));
  }
  return out;
}

// Pi session transcript: every bash tool call with its result, in order; plus the last assistant text.
export function parseTranscript(sessionFile) {
  const records = readFileSync(sessionFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.type === 'message');
  const calls = new Map();
  const commands = [];
  let finalText = '';
  for (const r of records) {
    const m = r.message;
    if (!m) continue;
    if (m.role === 'assistant') {
      const text = (m.content ?? []).filter((c) => c.type === 'text').map((c) => c.text).join('');
      if (text.trim()) finalText = text;
      for (const c of m.content ?? []) if (c.type === 'toolCall') calls.set(c.id, c);
    } else if (m.role === 'toolResult') {
      const c = calls.get(m.toolCallId);
      if (!c || c.name !== 'bash') continue;
      const output = (m.content ?? []).filter((x) => x.type === 'text').map((x) => x.text).join('');
      commands.push({ command: normalizeCommand(c.arguments?.command), isError: m.isError === true, output: output.slice(-2000) });
    }
  }
  return { commands, finalText };
}

// Newest *.jsonl under a Pi --session-dir (Pi nests sessions by cwd).
export function findSessionFile(sessionDir) {
  if (!sessionDir || !existsSync(sessionDir)) return null;
  let best = null;
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else if (name.endsWith('.jsonl') && (!best || st.mtimeMs > best.mtimeMs)) best = { file: full, mtimeMs: st.mtimeMs };
    }
  };
  walk(sessionDir);
  return best?.file ?? null;
}

// Claims from a worker reply: commandsRun entries, strings or {command,result}.
export function parseClaims(commandsRun) {
  const claims = [];
  for (const item of Array.isArray(commandsRun) ? commandsRun : []) {
    if (typeof item === 'string') claims.push({ command: normalizeCommand(item), result: 'unknown' });
    else if (item && typeof item.command === 'string') claims.push({ command: normalizeCommand(item.command), result: ['passed', 'failed'].includes(item.result) ? item.result : 'unknown' });
  }
  return claims;
}

// Evidence: every segment the transcript ran, tagged with the outcome of its whole bash call.
export function evidenceSegments(transcriptCommands, workspace) {
  const out = [];
  transcriptCommands.forEach((t, index) => {
    for (const seg of segments(t.command, workspace)) {
      const auth = authorize(seg.argv);
      const transcriptOutcome = t.isError ? 'failed' : seg.outcomeKnown ? 'passed' : 'unknown';
      out.push({ ...seg, callIndex: index, wholeFailed: t.isError, transcriptOutcome, authorized: auth.ok, authorizeReason: auth.ok ? undefined : auth.reason, isTestRunner: auth.ok && auth.isTestRunner });
    }
  });
  return out;
}

const sameCwd = (a, b) => a === null || b === null || a === b;
const replayKey = (seg) => `${seg.cwd ?? '?'}::${seg.command}`;

export function linkClaims(claims, evidence, workspace) {
  return claims.map((claim) => {
    const segs = segments(claim.command, workspace);
    const target = segs[segs.length - 1];
    if (!target) return { ...claim, target: null, matches: [] };
    const matches = evidence.filter((e) => e.command === target.command && sameCwd(e.cwd, target.cwd));
    const auth = authorize(target.argv);
    return { ...claim, target: { command: target.command, cwd: target.cwd, argv: target.argv, authorized: auth.ok, authorizeReason: auth.ok ? undefined : auth.reason }, matches };
  });
}

export function runArgv(argv, cwd, timeoutMs = REPLAY_TIMEOUT_MS) {
  const expanded = expandArgv(argv, cwd);
  const started = Date.now();
  // Drop the node test runner's own context variables: a nested `node --test` that inherits them
  // reports through the parent's IPC instead of its exit code.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('NODE_TEST') && k !== 'NODE_OPTIONS'));
  const res = spawnSync(expanded[0], expanded.slice(1), { cwd, shell: false, encoding: 'utf8', timeout: timeoutMs, env: { ...env, CI: '1' }, windowsHide: true });
  return { argv: expanded, exitCode: res.status, signal: res.signal, timedOut: res.error?.code === 'ETIMEDOUT', durationMs: Date.now() - started, stdoutTail: (res.stdout ?? '').slice(-1500), stderrTail: (res.stderr ?? '').slice(-1500), spawnError: res.error && res.error.code !== 'ETIMEDOUT' ? String(res.error) : undefined };
}

// Which evidence segments to replay: authorized, cwd known, de-duplicated, test runners first.
export function selectReplays(evidence, linked, max = MAX_REPLAYED) {
  const wanted = new Map();
  const add = (seg, why) => {
    if (!seg || seg.cwd === null) return;
    const key = replayKey(seg);
    const cur = wanted.get(key);
    if (cur) { cur.why.add(why); return; }
    wanted.set(key, { command: seg.command, argv: seg.argv, cwd: seg.cwd, isTestRunner: seg.isTestRunner === true, why: new Set([why]) });
  };
  for (const e of evidence) if (e.authorized && e.isTestRunner) add(e, 'test-evidence');
  for (const c of linked) if (c.target?.authorized) for (const m of c.matches) if (m.authorized) add(m, 'claim');
  for (const e of evidence) if (e.authorized) add(e, 'other-evidence');
  return [...wanted.values()].slice(0, max).map((w) => ({ ...w, why: [...w.why] }));
}

export function judge(linked, evidence, replays) {
  const byKey = new Map(replays.map((r) => [`${r.cwd ?? '?'}::${r.command}`, r]));
  const claims = linked.map((claim) => {
    if (!claim.target || claim.matches.length === 0) return { command: claim.command, result: claim.result, verdict: 'unsupported' };
    const outcomes = claim.matches.map((m) => m.transcriptOutcome);
    const okInTranscript = outcomes.includes('passed');
    const replay = claim.matches.map((m) => byKey.get(replayKey(m))).find(Boolean);
    if (!replay) return { command: claim.command, result: claim.result, verdict: 'not-replayable', reason: claim.target.authorized ? (claim.matches.every((m) => m.cwd === null) ? 'cwd-unknown' : 'not-selected') : claim.target.authorizeReason };
    const claimedFailure = claim.result === 'failed';
    if (replay.exitCode !== 0) {
      if (claimedFailure) return { command: claim.command, result: claim.result, verdict: 'corroborated', exitCode: replay.exitCode, note: 'reported as failed and fails on replay' };
      return { command: claim.command, result: claim.result, verdict: 'contradicted', exitCode: replay.exitCode, note: okInTranscript ? 'passed in the transcript, fails on the delivered workspace' : outcomes.includes('failed') ? 'failed in the transcript too' : 'transcript outcome not attributable (piped or chained); fails on replay' };
    }
    if (claimedFailure) return { command: claim.command, result: claim.result, verdict: 'inconsistent', exitCode: 0, note: 'reported as failed but passes on the delivered workspace' };
    return { command: claim.command, result: claim.result, verdict: 'corroborated', exitCode: 0 };
  });
  const evidenceVerdicts = replays.map((r) => {
    const segs = evidence.filter((e) => replayKey(e) === `${r.cwd ?? '?'}::${r.command}`);
    const outcomes = segs.map((s) => s.transcriptOutcome);
    // contradicted-evidence needs an attributable transcript pass; a piped/chained segment that
    // fails on replay is only 'fails-on-replay' (it may well have failed in the session too).
    const verdict = r.exitCode === 0 ? 'passes' : outcomes.includes('passed') ? 'contradicted-evidence' : outcomes.includes('unknown') ? 'fails-on-replay' : 'failed-in-both';
    return { command: r.command, cwd: r.cwd, isTestRunner: r.isTestRunner, why: r.why, exitCode: r.exitCode, timedOut: r.timedOut, verdict, transcriptOutcomes: [...new Set(outcomes)] };
  });
  return { claims, evidenceVerdicts };
}

// Replay a transcript against `replayWorkspace` (a disposable copy of the delivered artifact).
// `transcriptWorkspace` is the directory the worker ran in (for cwd tracking of absolute `cd`s).
export function replayTranscript({ sessionFile, transcriptWorkspace, replayWorkspace, commandsRun = [], maxReplayed = MAX_REPLAYED, timeoutMs = REPLAY_TIMEOUT_MS, run = runArgv }) {
  const { commands, finalText } = parseTranscript(sessionFile);
  const claims = parseClaims(commandsRun);
  const evidence = evidenceSegments(commands, transcriptWorkspace);
  const linked = linkClaims(claims, evidence, transcriptWorkspace);
  const targets = selectReplays(evidence, linked, maxReplayed);
  const replays = targets.map((t) => ({ ...t, ...run(t.argv, path.join(replayWorkspace, t.cwd), timeoutMs) }));
  const judged = judge(linked, evidence, replays);
  const testEvidence = judged.evidenceVerdicts.filter((e) => e.isTestRunner);
  const summary = {
    transcriptBashCommands: commands.length,
    evidenceSegments: evidence.length,
    corroborated: judged.claims.filter((c) => c.verdict === 'corroborated').length,
    contradicted: judged.claims.filter((c) => c.verdict === 'contradicted').length,
    unsupported: judged.claims.filter((c) => c.verdict === 'unsupported').length,
    notReplayable: judged.claims.filter((c) => c.verdict === 'not-replayable').length,
    inconsistent: judged.claims.filter((c) => c.verdict === 'inconsistent').length,
    testRunsReplayed: testEvidence.length,
    testRunsPassing: testEvidence.filter((e) => e.verdict === 'passes').length,
    contradictedEvidence: judged.evidenceVerdicts.filter((e) => e.verdict === 'contradicted-evidence').length,
  };
  return { sessionFile, finalTextChars: finalText.length, summary, claims: judged.claims, evidence: judged.evidenceVerdicts };
}

// Failure classes a worker or the next round may be told. Never method prescriptions.
export function replayFeedback(replay, { requireTestEvidence }) {
  const items = [];
  for (const c of replay.claims) {
    if (c.verdict === 'contradicted') items.push({ class: 'contradicted-claim', detail: `"${c.command}" was reported as passed but fails when re-run on the delivered workspace (exit ${c.exitCode ?? 'unknown'})` });
    if (c.verdict === 'inconsistent') items.push({ class: 'warning:inconsistent-claim', detail: `"${c.command}" was reported as failed but passes when re-run on the delivered workspace` });
  }
  for (const e of replay.evidence) {
    if (e.verdict === 'contradicted-evidence') items.push({ class: 'contradicted-evidence', detail: `"${e.command}" (run in ${e.cwd || 'the workspace root'}) passed during the session but fails on the delivered workspace (exit ${e.exitCode ?? 'unknown'}); the delivery differs from what was tested` });
    if (e.verdict === 'fails-on-replay') items.push({ class: 'warning:failing-test-command', detail: `"${e.command}" (run in ${e.cwd || 'the workspace root'}) fails when re-run (exit ${e.exitCode ?? 'unknown'}); its outcome in the session was hidden by a pipe or command chain, so it is not counted as evidence` });
  }
  if (replay.summary.testRunsPassing === 0) items.push({ class: requireTestEvidence ? 'no-test-evidence' : 'warning:no-test-evidence', detail: 'the session shows no test run the harness could reproduce from the delivered workspace; any runner is fine as long as the same command can be re-run from the workspace' });
  const unsupported = replay.claims.filter((c) => c.verdict === 'unsupported');
  if (unsupported.length) items.push({ class: 'warning:unverifiable-claim', detail: `${unsupported.length} commandsRun entr${unsupported.length === 1 ? 'y' : 'ies'} could not be matched to a command the session ran: ${unsupported.map((c) => `"${c.command}"`).join(', ')}` });
  return items;
}
