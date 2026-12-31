import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const skillDir = new URL('../skills/bias-workflow/', import.meta.url);
const read = (name) => readFileSync(new URL(name, skillDir), 'utf8').replaceAll('\r\n', '\n');
const skill = read('SKILL.md');
const parallel = read('parallel.md');
const blueprint = read('blueprint.md');
const several = read('several.md');
const fenced = (text, lang = '') => [...text.matchAll(/^```(\w*)\n([\s\S]*?)\n```$/gm)].filter((m) => m[1] === lang).map((m) => m[2]);
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

test('frontmatter: the name matches the folder, the description is a plain YAML scalar, links resolve', () => {
  const [, name, description] = skill.match(/^---\nname: (.+)\ndescription: (.+)\n---\n/);
  assert.equal(name, 'bias-workflow');
  assert.doesNotMatch(description, /: | #/);
  for (const text of [skill, parallel, blueprint, several]) {
    for (const [, target] of text.matchAll(/\]\(([^)]+)\)/g)) assert.ok(existsSync(new URL(target, skillDir)), target);
  }
});

test('fixed texts: the implementation guidelines and the candidate message are verbatim', () => {
  // Fixed by the user. A changed hash means the fixed text changed, not that the test is stale.
  assert.deepEqual(fenced(skill).map(sha256), ['b6e9bc2bddc6c29968eaea30958af5315f5576249fa51d4091ba9dc778f4a011']);
  assert.deepEqual(fenced(parallel).map(sha256), ['6a069b21cf75d17ac50f587460f06128c31d7f60ec6ac2f2a9876a74c396bf87']);
});

test('models: SKILL.md lists every settings key once, each launch names its key, and no model is written in the skill', () => {
  const keys = ['build', 'candidates', 'judge', 'verify'];
  const listed = (text) => [...text.matchAll(/^\| `(\w+)` \|/gm)].map((m) => m[1]);
  assert.match(skill, /`bias\.workflow` in `~\/\.pi\/agent\/settings\.json`/);
  assert.deepEqual(listed(skill), keys);

  const lineWith = (text, part) => text.split('\n').find((line) => line.includes(part));
  assert.match(lineWith(parallel, 'label: "<work> build 1", model,'), /`build`/);
  assert.match(lineWith(parallel, '`args` is'), /`candidates`.*`judge`/);
  assert.match(lineWith(several, 'agent `worker`'), /`model` from `verify`/);

  for (const text of [skill, parallel, blueprint, several]) {
    assert.doesNotMatch(text, /claude|deepseek|gpt|gemini|default model|another model and/i);
  }

  const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const example = fenced(readme, 'json').map((json) => JSON.parse(json)).find(({ bias }) => bias);
  assert.deepEqual(Object.keys(example.bias.workflow), keys);
});

const AsyncFunction = (async () => {}).constructor;
const [message] = fenced(parallel);
const defaults = {
  message,
  intent: 'INTENT',
  rubric: 'RUBRIC',
  candidates: [{ dir: '/a', model: 'm1' }, { dir: '/b', model: 'm2' }],
  judge: { model: 'm3' },
};
async function runScript(okByDir, args = defaults, broken = []) {
  const launched = [];
  const judges = [];
  let judged;
  const runs = {
    all: async (items) => {
      launched.push(...items);
      return items.map(({ cwd, model }) => {
        const ok = okByDir[cwd] && !broken.includes(model);
        return { ok, state: ok ? 'completed' : 'failed', error: ok ? undefined : `${model} broke` };
      });
    },
    run: async (key, params) => {
      judges.push([key, params.model]);
      if (broken.includes(params.model)) throw new Error(`${params.model} broke`);
      judged = params;
      return { ok: true, output: 'VERDICT' };
    },
  };
  const result = await new AsyncFunction('runs', 'args', fenced(parallel, 'js')[0])(runs, args);
  return { launched, judges, judged, result };
}

test('parallel script: candidates get one message that differs only in the folder and never see the rubric', async () => {
  const { launched, judged, result } = await runScript({ '/a': true, '/b': true });
  assert.deepEqual(launched.map(({ agent, model, cwd }) => [agent, model, cwd]), [['worker', 'm1', '/a'], ['worker', 'm2', '/b']]);
  assert.equal(launched[0].task.replaceAll('/a', '/b'), launched[1].task.replaceAll('/a', '/b'));
  assert.match(launched[0].task, /^Work location: \/a$/m);
  assert.ok(launched[0].task.includes('in /a/rationale.md.'));
  assert.doesNotMatch(JSON.stringify(launched), /RUBRIC/);
  assert.equal(judged.agent, 'reviewer');
  assert.equal(judged.model, 'm3');
  for (const part of ['INTENT', 'RUBRIC', '/a', '/b']) assert.ok(judged.task.split('\n').includes(part), part);
  assert.equal(result.judge.output, 'VERDICT');
});

test('parallel script: the run list takes its names from the work folders', async () => {
  const dirs = ['C:/tmp/rename-work-folders/build-1', 'C:\\tmp\\rename-work-folders\\build-2\\', '/tmp/rename-work-folders/blueprint-1'];
  const { launched } = await runScript({}, { ...defaults, candidates: dirs.map((dir) => ({ dir, model: 'm' })) });
  assert.deepEqual(launched.map(({ key, label }) => [key, label]), [
    ['build-1', 'rename-work-folders build 1'],
    ['build-2', 'rename-work-folders build 2'],
    ['blueprint-1', 'rename-work-folders blueprint 1'],
  ]);
});

test('design message: same inputs as the implementation message, and the same script fills it', async () => {
  const [designMessage] = fenced(blueprint);
  const inputs = (text) => text.split('\n').slice(1, 9);
  assert.deepEqual(inputs(designMessage), inputs(message));
  const { launched } = await runScript({ '/a': true, '/b': true }, { ...defaults, message: designMessage });
  assert.ok(launched[0].task.includes('in /a/rationale.md write'));
  assert.doesNotMatch(launched[0].task, /<work location>|<this candidate's own folder>/);
});

test('parallel script: a failed candidate is reported but not judged; with none left there is no judge', async () => {
  const one = await runScript({ '/a': false, '/b': true });
  assert.equal(one.judged.task.split('\n').includes('/a'), false);
  assert.ok(one.judged.task.split('\n').includes('/b'));
  assert.deepEqual(one.result.candidates.map((c) => c.ok), [false, true]);
  const none = await runScript({ '/a': false, '/b': false });
  assert.equal(none.judged, undefined);
  assert.equal(none.result.candidates.length, 2);
});

test('parallel script: a failing model hands the same work to the next listed one, without touching the others', async () => {
  const args = {
    ...defaults,
    candidates: [{ dir: '/a', model: 'm1', fallback: ['m2', 'm4', 'm5'] }, { dir: '/b', model: 'm6' }],
    judge: { model: 'm1', fallback: ['m2', 'm3', 'm4'] },
  };
  const { launched, judges, judged, result } = await runScript({ '/a': true, '/b': true }, args, ['m1', 'm2']);
  assert.deepEqual(launched.map(({ cwd, model }) => [cwd, model]), [['/a', 'm1'], ['/b', 'm6'], ['/a', 'm2'], ['/a', 'm4']]);
  assert.equal(new Set(launched.map(({ key }) => key)).size, 4);
  assert.equal(launched[2].task, launched[0].task);
  assert.deepEqual(judges.map(([, model]) => model), ['m1', 'm2', 'm3']);
  assert.equal(new Set(judges.map(([key]) => key)).size, 3);
  assert.ok(judged.task.split('\n').includes('/a'));
  const failed = [{ model: 'm1', error: 'm1 broke' }, { model: 'm2', error: 'm2 broke' }];
  assert.deepEqual(result.candidates.map((c) => [c.ok, c.model, c.failed]), [[true, 'm4', failed], [true, 'm6', []]]);
  assert.deepEqual([result.judge.ok, result.judge.model, result.judge.failed], [true, 'm3', failed]);
});

test('parallel script: when every model of a place fails, the result names them', async () => {
  const args = { ...defaults, candidates: [{ dir: '/a', model: 'm1', fallback: ['m2'] }, { dir: '/b', model: 'm6' }], judge: { model: 'm2', fallback: ['m1'] } };
  const { result } = await runScript({ '/a': true, '/b': true }, args, ['m1', 'm2']);
  assert.deepEqual(result.candidates.map((c) => [c.ok, c.failed.map((f) => f.model)]), [[false, ['m1', 'm2']], [true, []]]);
  assert.deepEqual([result.judge.ok, result.judge.failed.map((f) => f.model)], [false, ['m2', 'm1']]);
});

test('parallel script: a stopped candidate is not launched again with the next model', async () => {
  const launched = [];
  const runs = { all: async (items) => { launched.push(...items); return items.map(() => ({ ok: false, stopped: true })); } };
  const args = { ...defaults, candidates: [{ dir: '/a', model: 'm1', fallback: ['m2'] }] };
  await new AsyncFunction('runs', 'args', fenced(parallel, 'js')[0])(runs, args);
  assert.equal(launched.length, 1);
});
