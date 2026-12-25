import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const skillDir = new URL('../skills/bias-workflow/', import.meta.url);
const read = (name) => readFileSync(new URL(name, skillDir), 'utf8').replaceAll('\r\n', '\n');
const skill = read('SKILL.md');
const parallel = read('parallel.md');
const design = read('design.md');
const fenced = (text, lang = '') => [...text.matchAll(/^```(\w*)\n([\s\S]*?)\n```$/gm)].filter((m) => m[1] === lang).map((m) => m[2]);
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

test('frontmatter: the name matches the folder, the description is a plain YAML scalar, links resolve', () => {
  const [, name, description] = skill.match(/^---\nname: (.+)\ndescription: (.+)\n---\n/);
  assert.equal(name, 'bias-workflow');
  assert.doesNotMatch(description, /: | #/);
  for (const text of [skill, parallel, design]) {
    for (const [, target] of text.matchAll(/\]\(([^)]+)\)/g)) assert.ok(existsSync(new URL(target, skillDir)), target);
  }
});

test('the skill files are in English and tell the model to write to the user in the user\'s language', () => {
  for (const text of [skill, parallel, design]) assert.doesNotMatch(text, /\p{Script=Hangul}/u);
  assert.match(skill, /Write what the user reads in the user's language/);
});

test('fixed texts: the implementation guidelines and the candidate message are verbatim', () => {
  // Fixed by the user. A changed hash means the fixed text changed, not that the test is stale.
  assert.deepEqual(fenced(skill).map(sha256), ['b6e9bc2bddc6c29968eaea30958af5315f5576249fa51d4091ba9dc778f4a011']);
  assert.deepEqual(fenced(parallel).map(sha256), ['9e96b294abe6edf81a4c61e3653556579c2665c9f30ece0f1185d8b8c5f8ff19']);
});

const section = (text, heading) => text.split(/^## /m).find((part) => part.startsWith(`${heading}\n`));

test('intent: the sentence says only what and why, the conditions are numbered lines approved with it and reach the judge', () => {
  const intent = section(skill, "1. Get the intent confirmed, don't guess it");
  assert.match(intent, /one sentence that says only what and why/);
  assert.match(intent, /conditions whose wording must be kept as numbered lines/);
  assert.match(intent, /Before showing them, check the sentence against each numbered line and cut any phrase that line already covers, even in other words\. Keep only what the sentence needs to name the result and what it is for\./);
  assert.match(intent, /^> .*this sentence and these conditions/m);
  assert.match(section(parallel, 'Run the candidates and the judge'), /`intent` is the intent sentence followed by the lines of what the user chose/);
});

const designStandard = 'each piece of state has one owner, each task has one way to do it, and callers need to know least';

test('design: the main model sketches two shapes, candidates compete only when it is large or contested', () => {
  assert.match(section(design, 'Sketch two shapes yourself'), /Sketch two different shapes[\s\S]*large or contested, run the design candidates/);
  assert.match(section(design, 'When to discard the design'), /design again from "Sketch two shapes yourself"/);
  assert.match(section(design, 'Fill in the facts first'), /^Trace every system the change touches/m);
  assert.match(section(design, 'Pick one'), new RegExp(`Pick the sketch where ${designStandard}`));
  assert.match(section(design, 'When to discard the design'), /If workarounds repeat, redesign instead of patching/);
});

test('design: competing candidates get the same standard, in the message and in the criteria, and are picked as in parallel.md', () => {
  assert.match(fenced(design)[0], new RegExp(designStandard));
  assert.match(section(design, 'Run the design candidates'), /make the standard in "Pick one" one of the evaluation criteria/);
  assert.match(section(design, 'Pick one'), /If candidates competed, follow steps 1 to 4 of "Pick one and graft"/);
});

test('design: no checklists besides the standard', () => {
  assert.doesNotMatch(design, /^- (?!There is no one to ask|Write only inside|Do not commit|<line the user confirmed)/m);
});

test('picking: the main model scores each criterion, checks its pick against the judge, and grafts only when the shapes differ', () => {
  const steps = section(parallel, 'Pick one and graft').match(/^\d\. .*$/gm);
  assert.match(steps[0], /score each one on each criterion.*not by a total score/);
  assert.match(steps[1], /Pick as the base the candidate a future maintainer can extend most easily without breaking existing invariants/);
  assert.match(steps[2], /Compare your pick with the judge's.*A different pick means one of you is biased or a criterion was ambiguous/);
  assert.match(steps[3], /converge on one shape, adopt that shape as is, without grafting\. Otherwise graft one or two strengths from each losing candidate/);
  assert.match(steps[4], /^5\. Put the result into the project/);
  assert.match(steps[6], /^7\. When done, delete the worktrees/);
  assert.match(section(parallel, 'Handing over just one'), /steps 5 to 7 of "Pick one and graft"/);
});

test('judge task: a score per candidate and criterion and a base, no total score, no files and lines', async () => {
  const { judged } = await runScript({ '/a': true, '/b': true });
  assert.match(judged.task, /^Score every candidate on each criterion\./m);
  assert.match(judged.task, /^Do not give total scores/m);
  assert.match(judged.task, /recommend as the base the candidate a future maintainer can extend most easily without breaking existing invariants/);
  assert.doesNotMatch(judged.task, /files and lines/);
});

test('evaluation criteria: written before handing over, sent to a single build, hidden from candidates, checked at the end', () => {
  const criteria = section(parallel, 'Write the evaluation criteria first');
  assert.match(criteria, /Before handing anything over, single or parallel, write criteria that fit/);
  assert.match(criteria, /When comparing candidates, write 3 to 6/);
  assert.match(criteria, /For single, send the criteria with the message\. For parallel, hide them from the candidates/);
  assert.match(section(parallel, 'Handing over just one'), /^1\. Write the evaluation criteria.*add the line `Evaluation criteria:`/m);
  assert.match(section(skill, '3. Judge only by results you ran'), /evaluation criteria written before the implementation was handed over/);
});

const AsyncFunction = (async () => {}).constructor;
const [message] = fenced(parallel);
const defaults = {
  message,
  intent: 'INTENT',
  rubric: 'RUBRIC',
  candidates: [{ dir: '/a', model: 'm1' }, { dir: '/b', model: 'm2' }],
  judgeModel: 'm3',
};
async function runScript(okByDir, args = defaults) {
  const launched = [];
  let judged;
  const runs = {
    all: async (items) => {
      launched.push(...items);
      return items.map(({ cwd }) => ({ ok: okByDir[cwd], state: okByDir[cwd] ? 'completed' : 'failed' }));
    },
    run: async (key, params) => {
      judged = params;
      return { ok: true, output: 'VERDICT' };
    },
  };
  const result = await new AsyncFunction('runs', 'args', fenced(parallel, 'js')[0])(runs, args);
  return { launched, judged, result };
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
  const dirs = ['C:/tmp/rename-work-folders/build-1', 'C:\\tmp\\rename-work-folders\\build-2\\', '/tmp/rename-work-folders/design-1'];
  const { launched } = await runScript({}, { ...defaults, candidates: dirs.map((dir) => ({ dir, model: 'm' })) });
  assert.deepEqual(launched.map(({ key, label }) => [key, label]), [
    ['build-1', 'rename-work-folders build 1'],
    ['build-2', 'rename-work-folders build 2'],
    ['design-1', 'rename-work-folders design 1'],
  ]);
});

test('work folders: builds and designs have their own names, a single build is labelled the same way', () => {
  assert.match(parallel, /`<work>\/build-<n>`/);
  assert.match(parallel, /subagent\(\{[^}]*label: "<work> build 1"/);
  assert.match(design, /`design-<n>` instead of `build-<n>`/);
  for (const text of [skill, parallel, design]) assert.doesNotMatch(text, /arena|candidate-/i);
});

test('design message: same inputs as the implementation message, and the same script fills it', async () => {
  const [designMessage] = fenced(design);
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
