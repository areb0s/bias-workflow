import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { BRIEF_SECTIONS } from '../src/context/brief.mjs';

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

// One compaction at the given thinking level: the arguments of the model call and what the handler returned.
async function compactAt(thinkingLevel) {
  const handlers = {}, calls = [];
  biasWorkflow({ on: (name, handler) => { handlers[name] = handler; }, appendEntry() {}, registerEntryRenderer() {}, getThinkingLevel: () => thinkingLevel });
  handlers.before_provider_request({ payload: { model: 'm-1', tools: ['live tools'], system: 'live system' } });
  const signal = new AbortController().signal;
  const ctx = {
    model: { provider: 'p', id: 'm-1', maxTokens: 64000, contextWindow: 200000 },
    sessionManager: { buildSessionProjection: () => ({ messages: [{ role: 'user', content: 'hi' }] }), getSessionId: () => 'session-1' },
    modelRegistry: { streamSimple: (...args) => { calls.push(args); return { result: async () => ({ content: [{ type: 'text', text: goodBrief }], stopReason: 'stop' }) }; } },
  };
  // 150000 tokens used: the model's own output limit does not fit the window, and Pi alone lowers it.
  const result = await handlers.session_before_compact({ preparation: { tokensBefore: 150000 }, signal, reason: 'manual' }, ctx);
  assert.equal(calls.length, 1);
  const [model, context, options] = calls[0];
  return { ctx, signal, result, model, context, options };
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
  assert.equal(result.compaction.summary, goodBrief);
});

test('brief request: thinking level "off" passes no reasoning', async () => {
  assert.equal((await compactAt('off')).options.reasoning, undefined);
});
