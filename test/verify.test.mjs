import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { authorize, evidenceSegments, findSessionFile, judge, linkClaims, parseClaims, replayFeedback, replayTranscript, segments, selectReplays } from '../src/verify/replay.mjs';
import { hygiene, importSpecifiers, isExternal } from '../src/verify/hygiene.mjs';

const WS = 'C:/ws';

test('segments: cwd tracking through cd/subshells, outcome attribution through connectors and pipes', () => {
  const s = segments('cd final && node --test tests/a.test.mjs && cd .. && node --test final/tests/b.test.mjs', WS);
  assert.deepEqual(s.map((x) => [x.command, x.cwd, x.outcomeKnown]), [['node --test tests/a.test.mjs', 'final', true], ['node --test final/tests/b.test.mjs', '', true]]);
  const sub = segments('(cd final && node --test) ; echo done', WS);
  assert.deepEqual(sub.map((x) => [x.command, x.cwd, x.outcomeKnown]), [['node --test', 'final', false], ['echo done', '', true]]);
  const piped = segments('node --test tests 2>&1 | head -20', WS);
  assert.equal(piped.length, 1); assert.equal(piped[0].piped, true); assert.equal(piped[0].outcomeKnown, false);
  const env = segments('CI=1 NODE_ENV=test npm test', WS);
  assert.equal(env[0].command, 'npm test');
  assert.equal(segments('cd /elsewhere && npm test', WS)[0].cwd, null);
  assert.equal(segments(`cd ${WS}/final && npm test`, WS)[0].cwd, 'final');
});

test('authorize: test runners and workspace scripts only; shell syntax and dangerous programs refused', () => {
  assert.deepEqual(authorize(['node', '--test', 'x.mjs']), { ok: true, program: 'node', isTestRunner: true });
  assert.equal(authorize(['node', 'check.mjs']).isTestRunner, false);
  assert.equal(authorize(['node', 'check.mjs']).ok, true);
  assert.equal(authorize(['node', '../outside.mjs']).ok, false);
  assert.equal(authorize(['npm', 'run', 'publish']).ok, false);
  assert.equal(authorize(['git', 'status']).reason, 'denied-program');
  assert.equal(authorize(['rm', '-rf', 'x']).reason, 'denied-program');
  assert.equal(authorize(['node', '--test', '$(x)']).reason, 'shell-syntax');
  assert.equal(authorize(['node', '--test', 'tests/*.mjs']).ok, true);
});

test('judge: claim results are honoured; contradicted-evidence needs an attributable transcript pass', () => {
  const commands = [
    { command: 'node --test a.test.mjs', isError: false },
    { command: 'node --test b.test.mjs 2>&1 | head', isError: false },
  ];
  const evidence = evidenceSegments(commands, WS);
  const linked = linkClaims(parseClaims([{ command: 'node --test a.test.mjs', result: 'failed' }, 'node --test b.test.mjs', 'node --test never-ran.mjs']), evidence, WS);
  const targets = selectReplays(evidence, linked);
  const replays = targets.map((t) => ({ ...t, exitCode: 1 }));
  const r = judge(linked, evidence, replays);
  assert.equal(r.claims[0].verdict, 'corroborated'); // reported failed, fails on replay
  assert.equal(r.claims[1].verdict, 'contradicted');
  assert.equal(r.claims[2].verdict, 'unsupported');
  assert.deepEqual(r.evidenceVerdicts.map((e) => e.verdict), ['contradicted-evidence', 'fails-on-replay']);
  const ok = judge(linked, evidence, targets.map((t) => ({ ...t, exitCode: 0 })));
  assert.equal(ok.claims[0].verdict, 'inconsistent');
  assert.equal(ok.claims[1].verdict, 'corroborated');
});

async function scratch(name) {
  let base = process.env.TMPDIR || os.tmpdir();
  if (process.platform === 'win32') base = base.replace(/^\/([a-z])\//i, '$1:/');
  return mkdtemp(path.join(base, name));
}
const session = (command, isError, final = 'done') => [
  { type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command } }] } },
  { type: 'message', message: { role: 'toolResult', toolCallId: 'c1', isError, content: [{ type: 'text', text: isError ? 'failed' : 'ok' }] } },
  { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: final }] } },
].map((e) => JSON.stringify(e)).join('\n') + '\n';

test('replayTranscript: re-runs the transcript test command in the replay workspace; a changed delivery is contradicted', async () => {
  const root = await scratch('v2-replay-');
  const worker = path.join(root, 'worker'); const delivered = path.join(root, 'delivered'); const sessions = path.join(root, 'sessions', 'nested');
  await mkdir(worker); await mkdir(delivered); await mkdir(sessions, { recursive: true });
  await writeFile(path.join(sessions, 'a.jsonl'), session('node --test check.test.mjs', false));
  const good = "import test from 'node:test'; import assert from 'node:assert/strict'; test('x', () => assert.equal(1, 1));\n";
  await writeFile(path.join(delivered, 'check.test.mjs'), good);
  const sessionFile = findSessionFile(path.join(root, 'sessions'));
  assert.ok(sessionFile.endsWith('a.jsonl'));
  const pass = replayTranscript({ sessionFile, transcriptWorkspace: worker, replayWorkspace: delivered, commandsRun: [{ command: 'node --test check.test.mjs', result: 'passed' }] });
  assert.equal(pass.summary.testRunsPassing, 1); assert.equal(pass.summary.contradicted, 0); assert.equal(pass.claims[0].verdict, 'corroborated');
  assert.deepEqual(replayFeedback(pass, { requireTestEvidence: true }), []);
  await writeFile(path.join(delivered, 'check.test.mjs'), good.replace('equal(1, 1)', 'equal(1, 2)'));
  const fail = replayTranscript({ sessionFile, transcriptWorkspace: worker, replayWorkspace: delivered, commandsRun: ['node --test check.test.mjs'] });
  assert.equal(fail.summary.contradictedEvidence, 1); assert.equal(fail.claims[0].verdict, 'contradicted');
  const classes = replayFeedback(fail, { requireTestEvidence: true }).map((i) => i.class);
  assert.ok(classes.includes('contradicted-evidence') && classes.includes('contradicted-claim') && classes.includes('no-test-evidence'));
  const soft = replayFeedback({ summary: { testRunsPassing: 0 }, claims: [], evidence: [] }, { requireTestEvidence: false });
  assert.deepEqual(soft.map((i) => i.class), ['warning:no-test-evidence']);
  assert.doesNotMatch(soft[0].detail, /node --test|plain command/);
  assert.equal(findSessionFile(path.join(root, 'missing')), null);
});

test('hygiene: external imports and declared dependencies; required paths', async () => {
  assert.deepEqual(importSpecifiers("import a from './a.mjs'; import 'node:fs'; const x = require('lodash'); await import('left-pad');"), ['./a.mjs', 'node:fs', 'lodash', 'left-pad']);
  assert.equal(isExternal('node:fs'), false); assert.equal(isExternal('fs/promises'), false); assert.equal(isExternal('./x.mjs'), false);
  assert.equal(isExternal('lodash'), true); assert.equal(isExternal('@scope/pkg'), true);
  const ws = await scratch('v2-hygiene-');
  await writeFile(path.join(ws, 'index.mjs'), "import _ from 'lodash';\n");
  await writeFile(path.join(ws, 'package.json'), JSON.stringify({ dependencies: { lodash: '1' } }));
  const items = hygiene(ws, { requiredPaths: ['src/index.mjs', 'index.mjs'], noExternalDependencies: true });
  assert.deepEqual(items.map((i) => i.class), ['required-path-missing', 'external-dependency']);
  assert.match(items[1].detail, /index.mjs imports "lodash"/); assert.match(items[1].detail, /package.json declares dependencies: lodash/);
  assert.deepEqual(hygiene(ws, {}), []);
});
