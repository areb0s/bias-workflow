import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { BRIEF_SECTIONS, briefInstructions, harnessNote } from '../src/context/brief.ts';

// The repository has no node_modules: Pi's packages are replaced by the names the extension imports.
const stubs = {
  '@earendil-works/pi-coding-agent': 'export const convertToLlm = (messages) => messages; export const getMarkdownTheme = () => ({}); export class AssistantMessageComponent {} export class UserMessageComponent {}',
  '@earendil-works/pi-tui': 'export class Container {} export class Spacer {}',
};
registerHooks({
  resolve: (specifier, context, nextResolve) => (stubs[specifier] ? { url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`, shortCircuit: true } : nextResolve(specifier, context)),
});
const { default: biasWorkflow } = await import('../extensions/index.ts');

const goodBrief = BRIEF_SECTIONS.map((s) => `## ${s}\n- x`).join('\n');

// A project directory with this context config, so that the config in the user's home is not read.
function projectWith(context) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bias-workflow-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, '.pi'));
  writeFileSync(path.join(dir, '.pi', 'bias-workflow.json'), JSON.stringify({ context }));
  return dir;
}
const defaults = projectWith({});
const override = projectWith({ modelOverrides: { 'p/m-1': { budgetTokens: 32000 } } });

const user = (content) => ({ role: 'user', content });
// An entry of Pi's session projection; state-only entries have no messages.
const entry = (id, ...messages) => ({ sourceEntry: { id }, messages });

// One compaction at the given thinking level: the arguments of the model call, what the handler returned and
// the entries it recorded.
// `session.entries` is the projection, its last entry the leaf; `before` runs the session's earlier events;
// `answer` is the model's text; `branch` is the session's branch; `compact` fires the compaction.
const manual = (handlers, ctx, signal, customInstructions) => handlers.session_before_compact({ preparation: { tokensBefore: 150000 }, signal, reason: 'manual', customInstructions }, ctx);
async function compactAt(thinkingLevel, { session = { entries: [entry('e1', user('hi'))] }, before = () => {}, cwd = defaults, answer = goodBrief, branch = [], compact = manual } = {}) {
  const handlers = {}, calls = [], records = [];
  biasWorkflow({ on: (name, handler) => { handlers[name] = handler; }, appendEntry: (type, data) => { records.push([type, data]); }, registerEntryRenderer() {}, getThinkingLevel: () => thinkingLevel });
  handlers.before_provider_request({ payload: { model: 'm-1', tools: ['live tools'], system: 'live system' } });
  const signal = new AbortController().signal;
  const ctx = {
    model: { provider: 'p', id: 'm-1', maxTokens: 64000, contextWindow: 200000 },
    sessionManager: { buildSessionProjection: () => ({ entries: session.entries, messages: session.entries.flatMap((e) => e.messages) }), getLeafId: () => session.entries.at(-1).sourceEntry.id, getEntries: () => [], getBranch: () => branch, getSessionId: () => 'session-1' },
    cwd,
    hasUI: false,
    modelRegistry: { streamSimple: (...args) => { calls.push(args); return { result: async () => ({ content: [{ type: 'text', text: answer }], stopReason: 'stop' }) }; } },
  };
  before(handlers, ctx);
  // 150000 tokens used: the model's own output limit does not fit the window, and Pi alone lowers it.
  const result = await compact(handlers, ctx, signal);
  assert.equal(calls.length, 1);
  const [model, context, options] = calls[0];
  return { ctx, signal, result, model, context, options, records };
}

test('brief request: sent with the session\'s thinking level, and with no output limit of ours', async () => {
  const { ctx, signal, result, model, context, options } = await compactAt('high');
  assert.equal(options.reasoning, 'high');
  assert.equal('maxTokens' in options, false);
  // The rest of the request: the session's model, conversation, abort signal, id and fixed prefix.
  assert.equal(model, ctx.model);
  assert.equal(context.messages.length, 2);
  assert.equal(options.signal, signal);
  assert.equal(options.sessionId, 'session-1');
  assert.deepEqual(options.onPayload({ model: 'm-1', tools: [], system: '', thinking: 'as built' }), { model: 'm-1', tools: ['live tools'], system: 'live system', thinking: 'as built' });
  assert.equal(result.compaction.summary, `${harnessNote(24000)}\n\n${goodBrief}`);
});

// The same compaction in the middle of a request: one turn sets the baseline, the next one grows past the budget.
async function turnEnd(handlers, ctx) {
  let tokens = 50000;
  ctx.getContextUsage = () => ({ tokens });
  const event = { outcome: 'completed', toolResults: [{}], entries: [] };
  assert.equal(await handlers.turn_end(event, ctx), undefined);
  tokens = 150000;
  return handlers.turn_end(event, ctx);
}

for (const [name, compact, summaryOf, refusal] of [
  ['session_before_compact', manual, (result) => result.compaction.summary, { cancel: true }],
  ['turn_end', turnEnd, (result) => result.entries.find((e) => e.type === 'compaction').summary, undefined],
]) {
  test(`${name}: the instruction is told the newest compaction on the branch`, async () => {
    const other = { type: 'compaction', summary: '## Goal\n- x' }, ours = { type: 'compaction', summary: goodBrief };
    for (const branch of [[other, ours, { type: 'message' }], [ours, other]]) {
      const { context } = await compactAt('off', { branch, compact });
      assert.equal(context.messages.at(-1).content[0].text, briefInstructions(24000, branch[1].summary));
    }
  });

  test(`${name}: the instruction and the one harness note on the summary state the model's budget`, async () => {
    for (const [cwd, budgetTokens] of [[defaults, 24000], [override, 32000]]) {
      // The model copied the previous brief's note into its answer.
      const { result, context } = await compactAt('off', { cwd, compact, answer: `${harnessNote(48000)}\n\n${goodBrief}` });
      assert.equal(context.messages.at(-1).content[0].text, briefInstructions(budgetTokens));
      assert.equal(summaryOf(result), `${harnessNote(budgetTokens)}\n\n${goodBrief}`);
    }
  });

  test(`${name}: a refused brief makes no compaction and records why`, async () => {
    const failures = (records) => records.filter(([, data]) => data.kind === 'brief-diagnostic').map(([type, { problem, problems }]) => ({ type, problem, problems }));
    const { result, records } = await compactAt('off', { compact, answer: `## ${BRIEF_SECTIONS[0]}\n- x` });
    assert.deepEqual(result, refusal);
    assert.deepEqual(failures(records), [{ type: 'bias-workflow-context', problem: 'brief rejected', problems: BRIEF_SECTIONS.slice(1).map((s) => `missing section: ${s}`) }]);
    assert.deepEqual(failures((await compactAt('off', { compact })).records), []);
  });
}

test('ACP model: turn_end neither compacts nor sets the baseline; agent_settled and session_before_compact still compact', async () => {
  const { result, records } = await compactAt('off', {
    before: (_handlers, ctx) => { ctx.model.api = 'acp'; },
    compact: async (handlers, ctx, signal) => {
      const { streamSimple } = ctx.modelRegistry;
      ctx.modelRegistry.streamSimple = () => assert.fail('turn_end called the model');
      assert.equal(await turnEnd(handlers, ctx), undefined);
      ctx.modelRegistry.streamSimple = streamSimple;
      let compaction;
      ctx.isIdle = () => true;
      ctx.compact = () => { compaction = manual(handlers, ctx, signal); };
      handlers.agent_settled({}, ctx); // the first measurement, at 150000 tokens
      assert.equal(compaction, undefined);
      ctx.getContextUsage = () => ({ tokens: 180000 });
      handlers.agent_settled({}, ctx);
      return compaction;
    },
  });
  assert.equal(result.compaction.summary, `${harnessNote(24000)}\n\n${goodBrief}`);
  assert.deepEqual(records.map(([, { kind, tokens }]) => ({ kind, tokens })), [{ kind: 'baseline', tokens: 150000 }]);
});

test('/compact <text>: the instruction gains one line, which gives the text as the user\'s own words', async () => {
  const text = '"표로 답하기"는 빼';
  const { context } = await compactAt('off', { compact: (handlers, ctx, signal) => manual(handlers, ctx, signal, text) });
  const plain = briefInstructions(24000).split('\n');
  const lines = context.messages.at(-1).content[0].text.split('\n');
  const [added] = lines.splice(lines.findIndex((line, i) => line !== plain[i]), 1);
  assert.deepEqual(lines, plain);
  assert.match(added, /^- .*written by the user/);
  assert.ok(added.endsWith(`The user's text: ${text}`));
});

test('brief request: thinking level "off" passes no reasoning', async () => {
  assert.equal((await compactAt('off')).options.reasoning, undefined);
});

// A session whose last request went out with its messages rewritten by another extension. `then` is what happened since.
async function briefMessagesAfter(then) {
  const session = { entries: [entry('e1', user('one')), entry('e2', user('two'))] };
  const rewritten = [user('one, rewritten'), user('added'), user('two')];
  const { context } = await compactAt('off', {
    session,
    before: (handlers, ctx) => {
      const event = { messages: [...rewritten] };
      assert.equal(handlers.context_with_system(event, ctx), undefined); // the session's own request stays as it is
      assert.deepEqual(event.messages, rewritten);
      then({ session, handlers, ctx });
    },
  });
  return { rewritten, messages: context.messages.slice(0, -1) }; // without the instruction
}

test('brief request: continues the messages last sent, then what the conversation gained', async () => {
  const { rewritten, messages } = await briefMessagesAfter(({ session }) => {
    session.entries.push(entry('e3', user('answer')), entry('state'), entry('e4', user('result a'), user('result b')));
  });
  assert.deepEqual(messages, [...rewritten, user('answer'), user('result a'), user('result b')]);
});

test('brief request: built from the projection when the recorded place is gone', async () => {
  const { messages } = await briefMessagesAfter(({ session }) => {
    session.entries = [entry('compaction', user('summary')), entry('e3', user('three'))];
  });
  assert.deepEqual(messages, [user('summary'), user('three')]);
});

test('brief request: built from the projection after session_start, when nothing is recorded', async () => {
  const { messages } = await briefMessagesAfter(({ handlers, ctx }) => { handlers.session_start({}, ctx); });
  assert.deepEqual(messages, [user('one'), user('two')]);
});
