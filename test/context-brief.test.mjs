import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BRIEF_SECTIONS, briefInstructions, harnessNote, normalizeConfig, resolveForModel } from '../src/context/brief.ts';
import { createContextPolicy, loadContextConfig } from '../src/context/policy.ts';

const goodBrief = BRIEF_SECTIONS.map((s) => `## ${s}\n- x`).join('\n');

test('briefInstructions: says whether the conversation starts with nothing, our brief or another summary', () => {
  const rule = (previousSummary) => briefInstructions(24000, previousSummary).match(/^- (There is no previous handoff|This conversation starts with .*? (?=\())/m)?.[1];
  const none = 'There is no previous handoff', brief = 'This conversation starts with your previous brief ', summary = 'This conversation starts with a compacted summary ';
  for (const [previousSummary, expected] of [
    [undefined, none], ['  ', none],
    [goodBrief, brief], [`${harnessNote(24000)}\n\n${goodBrief}`, brief],
    ['## Goal\n- x', summary], [goodBrief.replace('## Pointers', '## Files'), summary],
  ]) assert.equal(rule(previousSummary), expected);
});

test('normalizeConfig: overrides and validation; keys of removed settings are not errors', () => {
  const { config, problems } = normalizeConfig({ budgetTokens: 60000, modelOverrides: { 'a/b': { budgetTokens: 24000 } } });
  assert.equal(config.budgetTokens, 60000);
  assert.deepEqual(config.modelOverrides, { 'a/b': { budgetTokens: 24000 } });
  assert.deepEqual(problems, []);
  // Unknown keys from the removed run-completed trigger are ignored, not errors: the package switch is the only off.
  const legacy = normalizeConfig({ triggers: { workflowRunCompleted: true, budget: false }, keepRecent: { budget: true }, minNewTokensBetweenCompactions: 8000 });
  assert.deepEqual(legacy.problems, []);
  // The removed brief length cap is ignored the same way, at the top level and per model.
  const capped = normalizeConfig({ briefMaxTokens: 4000, modelOverrides: { 'a/b': { briefMaxTokens: 2000, budgetTokens: 30000 } } });
  assert.deepEqual(capped.problems, []);
  assert.deepEqual(capped.config.modelOverrides, { 'a/b': { budgetTokens: 30000 } });
  // So is the cap of the removed user-message harvest.
  const harvested = normalizeConfig({ candidateMaxTokens: 6000 });
  assert.deepEqual(harvested.problems, []);
  const bad = normalizeConfig({ budgetTokens: -1, modelOverrides: [] });
  assert.ok(bad.problems.some((p) => p.includes('budgetTokens')));
  assert.ok(bad.problems.some((p) => p.includes('modelOverrides must be an object')));
});

test('resolveForModel: absolute budget, per-model override wins, no window bound', () => {
  const { config } = normalizeConfig({ modelOverrides: { 'claude-bridge/claude-fable-5-1': { budgetTokens: 60000 } } });
  assert.deepEqual(resolveForModel(config, 'claude-bridge/claude-fable-5-1'), { budgetTokens: 60000 });
  assert.deepEqual(resolveForModel(config, 'openai-codex/gpt-6.1-sol'), { budgetTokens: 24000 });
});

test('brief prompt: the instruction asks for every section in BRIEF_SECTIONS', () => {
  for (const s of BRIEF_SECTIONS) assert.ok(briefInstructions(24000).includes(`## ${s}`), s);
});

// The tested wording for the default budget of 24,000, character for character.
const testedNote = '> Harness note: this context is reset again after about 24,000 tokens of new content (roughly 90,000 characters, counting everything you read, write and think). What you only read does not survive that reset; what you write to files does. Start with the first step under Next. Open only what that step still lacks, and write its result before reading for the next one.';
const testedInstruction = 'The context that starts from the brief is also small: once about 24,000 tokens of new content (roughly 90,000 characters of everything read, written and thought) have been added, it is reset the same way, and whatever was only read is gone.';
const testedLines = [
  '- If this context left nothing behind (no file written, no step finished), the first step was too large. Do not repeat the same Next: cut a smaller first step and put what it needs in the brief.\n\nUse this EXACT format:',
  '## Task\n- [the current request(s), quoted exactly; this handoff instruction is not one of them]\n',
  '- Next: [ordered steps. The first is one small piece of work that leaves something behind: one file written, one check run or one answer given, not a whole stage such as "write all tests". Name only what it has to open, or say that it has to open nothing]\n',
];
const at32000 = (text) => text.replace('24,000', '32,000').replace('90,000', '120,000');

test('reset cycle: the instruction and the harness note state the tested wording with the budget\'s numbers', () => {
  const inPlace = (text) => `and nothing else from it survives. ${text} Files on disk, run directories`;
  assert.equal(harnessNote(24000), testedNote);
  const instruction = briefInstructions(24000);
  assert.ok(instruction.includes(inPlace(testedInstruction)));
  for (const line of testedLines) assert.ok(instruction.includes(`\n${line}`), line);
  assert.equal(harnessNote(32000), at32000(testedNote));
  assert.equal(briefInstructions(32000), at32000(instruction));
});

test('acceptBrief: every section present; length and order are not judged', () => {
  const problemsOf = (text) => acceptBrief(text, 24000).problems;
  assert.deepEqual(problemsOf(goodBrief), []);
  assert.deepEqual(problemsOf('## Task\n- x'), BRIEF_SECTIONS.slice(1).map((s) => `missing section: ${s}`));
  assert.deepEqual(problemsOf(goodBrief + '\n' + 'y'.repeat(400000)), []);
  assert.deepEqual(acceptBrief('   ', 24000), { brief: null, problems: ['empty brief'] });
  // A section of an earlier brief format does not make the brief unusable.
  assert.deepEqual(problemsOf(goodBrief.replace('## State', '## User constraints\n- x\n## State')), []);
  // Headings quoted in a sentence or in a block do not reject the brief.
  const quoting = goodBrief.replace('## State\n', '## State\n- Note: the last heading is "## Pointers" and comes after "## Open decisions".\n');
  assert.notEqual(quoting, goodBrief);
  assert.deepEqual(problemsOf(quoting), []);
  const fenced = goodBrief.replace('## Task\n', '## Task\n```\n## Pointers\n## State\n```\n');
  assert.notEqual(fenced, goodBrief);
  assert.deepEqual(problemsOf(fenced), []);
  // Nothing is missing from a brief with its sections in another order.
  const reordered = '## Task\n## Plan and completion criteria\n## State\n## Open decisions\n## Pointers';
  assert.deepEqual(acceptBrief(reordered, 24000), { brief: `${harnessNote(24000)}\n\n${reordered}`, problems: [] });
  // A heading counts only at the start of a line.
  assert.deepEqual(problemsOf('## Task\n- x\n## State\n- the rest: ## Plan and completion criteria, ## Open decisions, ## Pointers'), ['missing section: Plan and completion criteria', 'missing section: Open decisions', 'missing section: Pointers']);
});

test('createContextPolicy: the budget is growth since a measured baseline, so the fixed prefix never counts', () => {
  const { config } = normalizeConfig({ budgetTokens: 48000 });
  // The live session that looped: ~30-50K of fixed prefix behind claude-bridge, 69-75K total right after each compaction.
  const p = createContextPolicy(config, { modelKey: 'x/y' });
  // Session start: the first measurement is the baseline (prefix + first turn), no trigger.
  assert.equal(p.onTokens({ tokens: 60000 }).calibrated, true);
  assert.equal(p.onTokens({ tokens: 100000 }).trigger, false);
  assert.equal(p.onTokens({ tokens: 108001 }).trigger, true);
  p.recordCompaction();
  assert.equal(p.state.baselineProvisional, true);
  assert.equal(p.onTokens({ tokens: 75000 }).calibrated, true);
  assert.equal(p.state.baseline, 75000);
  // 75K total right after the compaction is 0 growth: far under budget even though it is above 48K in absolute terms.
  assert.equal(p.onTokens({ tokens: 75000 }).trigger, false);
  assert.equal(p.onTokens({ tokens: 100000 }).trigger, false);
  assert.equal(p.onTokens({ tokens: 75000 + 48001 }).trigger, true);
  p.recordCompaction();
  assert.equal(p.onTokens({ tokens: 75000 }).calibrated, true);
  // A model switch changes the prefix: the baseline is re-measured, not reused (no growth to carry here).
  p.setModel('x/other');
  assert.equal(p.state.baselineProvisional, true);
  assert.equal(p.state.carriedGrowth, 0);
  assert.equal(p.onTokens({ tokens: 40000 }).calibrated, true);
  assert.equal(p.onTokens({ tokens: 88000 }).trigger, false);
  assert.equal(p.onTokens({ tokens: 88001 }).trigger, true);
  // Same model again: baseline kept.
  p.setModel('x/other');
  assert.equal(p.state.baselineProvisional, false);
});

test('createContextPolicy: first-response measurement excludes the user message and the first turn; growth is carried across a model switch and a restart', () => {
  const { config } = normalizeConfig({ budgetTokens: 48000 });
  const p = createContextPolicy(config, { modelKey: 'x/y' });
  p.recordCompaction();
  // Provider counted 69,000 for the first request: prefix + brief + kept + a 1,000-token user message.
  assert.equal(p.onFirstResponse({ promptTokens: 69000, userMessageTokens: 1000 }), 68000);
  assert.equal(p.onFirstResponse({ promptTokens: 90000 }), null); // later responses do not move it
  // The whole first turn (user message, tool output, response) counts as growth: 75.5K at turn end = 7.5K.
  assert.equal(p.onTokens({ tokens: 75500 }).trigger, false);
  assert.equal(p.onTokens({ tokens: 68000 + 48001 }).trigger, true);
  // Model switch at 100K (32K of growth): the new provider counts 140K for its first request.
  p.onTokens({ tokens: 100000 });
  p.setModel('x/other');
  assert.equal(p.state.carriedGrowth, 32000);
  assert.equal(p.onFirstResponse({ promptTokens: 140000, userMessageTokens: 500 }), 140000 - 500 - 32000);
  assert.equal(p.onTokens({ tokens: 140000 + 15000 }).trigger, false); // 32K carried + 15.5K new
  assert.equal(p.onTokens({ tokens: 140000 + 16001 }).trigger, true);
  // Restart: restored baseline plus the last measured size carry the growth into the re-measurement.
  const r = createContextPolicy(config, { modelKey: 'x/y' });
  r.restore({ baseline: 68000, lastTokens: 90000 });
  assert.equal(r.state.baselineProvisional, true);
  assert.equal(r.state.carriedGrowth, 22000);
  assert.equal(r.onFirstResponse({ promptTokens: 92000, userMessageTokens: 0 }), 70000);
  // Restart without a later measurement: nothing to carry.
  const r2 = createContextPolicy(config, { modelKey: 'x/y' });
  r2.restore({ baseline: 68000 });
  assert.equal(r2.state.carriedGrowth, 0);
  assert.equal(r2.onTokens({ tokens: 70000 }).calibrated, true);
});

test('createContextPolicy: growth over the budget triggers, a compaction resets the baseline, a model switch keeps the budget', () => {
  const { config } = normalizeConfig({ budgetTokens: 48000 });
  const p = createContextPolicy(config, { modelKey: 'x/y' });
  assert.equal(p.resolved.budgetTokens, 48000);
  assert.equal(p.onTokens({ tokens: 20000 }).calibrated, true);
  assert.equal(p.onTokens({ tokens: 60000 }).trigger, false);
  assert.equal(p.onTokens({ tokens: 68001 }).trigger, true);
  p.recordCompaction();
  // The first measurement after a compaction replaces the estimate (45000) and never triggers.
  assert.equal(p.onTokens({ tokens: 50000 }).calibrated, true);
  assert.equal(p.state.baseline, 50000);
  assert.equal(p.onTokens({ tokens: 53000 }).trigger, false);
  assert.equal(p.onTokens({ tokens: 98001 }).trigger, true);
  // A model switch keeps the budget: the model's window does not bound it.
  p.setModel('x/tiny');
  assert.equal(p.resolved.budgetTokens, 48000);
});

test('loadContextConfig: project file wins over user file, invalid JSON reported, defaults otherwise', () => {
  const files = {
    'P/.pi/bias-workflow.json': JSON.stringify({ context: { budgetTokens: 60000 } }),
    'H/.pi/agent/bias-workflow.json': JSON.stringify({ context: { budgetTokens: 30000 } }),
  };
  const norm = (f) => f.replace(/\\/g, '/');
  const io = { readFile: (f) => files[norm(f)], exists: (f) => norm(f) in files };
  const both = loadContextConfig({ projectDir: 'P', homeDir: 'H', ...io });
  assert.equal(both.config.budgetTokens, 60000);
  const userOnly = loadContextConfig({ projectDir: 'Q', homeDir: 'H', ...io });
  assert.equal(userOnly.config.budgetTokens, 30000);
  const none = loadContextConfig({ projectDir: 'Q', homeDir: 'Z', ...io });
  assert.equal(none.config.budgetTokens, 24000);
  files['P/.pi/bias-workflow.json'] = '{bad';
  const broken = loadContextConfig({ projectDir: 'P', homeDir: 'H', ...io });
  assert.equal(broken.config.budgetTokens, 30000);
  assert.ok(broken.problems[0].includes('bias-workflow.json'));
});

import { acceptBrief, livePrefixOf, modelKeyOf, recentTurns, replayAssistantTexts, withLivePrefix } from '../src/context/hook.ts';

test('live prefix: the brief request is sent with the tool declarations and system prompt of the session\'s last request', () => {
  const tools = [{ name: 'write', cache_control: { type: 'ephemeral' } }], system = [{ type: 'text', text: 'prompt for this run' }];
  const sent = { model: 'm-1', max_tokens: 64000, stream: true, tools, system, messages: [{ role: 'user', content: 'hi' }], thinking: { type: 'adaptive' } };
  const live = livePrefixOf(sent);
  assert.deepEqual(Object.keys(live).sort(), ['model', 'system', 'tools']);
  assert.equal(live.tools, tools); assert.equal(live.system, system); // as sent, not copies
  // Payloads that are not a request with a prefix record nothing.
  for (const bad of [null, undefined, 'x', {}, { model: 'm-1' }, { tools, system }]) assert.equal(livePrefixOf(bad), null);
  assert.deepEqual(livePrefixOf({ model: 'm-1', tools }), { model: 'm-1', tools, system: undefined });

  // The brief payload keeps its own conversation and limits; only the prefix is replaced.
  const own = { model: 'm-1', max_tokens: 8000, stream: true, tools: [{ name: 'read' }, { name: 'write' }], system: [{ type: 'text', text: 'base prompt' }], messages: [{ role: 'user', content: 'hi' }, { role: 'user', content: 'Stop work.' }] };
  const out = withLivePrefix(own, live);
  assert.equal(out.tools, tools); assert.equal(out.system, system);
  assert.equal(out.messages, own.messages); assert.equal(out.max_tokens, 8000); assert.equal('thinking' in out, false);
  assert.notEqual(out, own); assert.equal(own.system[0].text, 'base prompt'); // the built payload is not mutated
  // A recorded prefix without a system prompt leaves the payload's own in place.
  assert.equal(withLivePrefix(own, { model: 'm-1', tools, system: undefined }).system, own.system);
  // Nothing recorded, another model, or a payload that is not an object: the payload stays as built (undefined = no replacement).
  assert.equal(withLivePrefix(own, null), undefined);
  assert.equal(withLivePrefix(own, { ...live, model: 'm-2' }), undefined);
  assert.equal(withLivePrefix('raw', live), undefined);
});

test('recentTurns: the last user turns before the cut, with every assistant text in order', () => {
  const user = (id, text) => ({ id, type: 'message', message: { role: 'user', content: [{ type: 'text', text }] } });
  const asst = (id, ...parts) => ({ id, type: 'message', message: { role: 'assistant', content: parts } });
  const text = (t) => ({ type: 'text', text: t });
  const entries = [
    user('u1', 'first'), asst('a1', { type: 'thinking', thinking: 'hidden' }, { type: 'toolCall', name: 'bash' }),
    { id: 't1', type: 'message', message: { role: 'toolResult', content: [text('tool output')] } },
    asst('a2', text('working')), asst('a3', text('answer one')),
    { id: 'c0', type: 'compaction', summary: 'old' }, { id: 'x1', type: 'custom', customType: 'other', data: {} },
    user('u2', 'second'), asst('a4', { type: 'toolCall', name: 'read' }),
    user('u3', 'third'), asst('a5', text('answer three')),
    { id: 'c1', type: 'compaction', summary: 'new' },
    user('u4', 'after'),
  ];
  // Brief-only compaction: the cut is the compaction itself; earlier compactions do not stop the walk.
  assert.deepEqual(recentTurns(entries, 'c1'), [{ user: 'first', assistants: ['working', 'answer one'] }, { user: 'second', assistants: [] }, { user: 'third', assistants: ['answer three'] }]);
  assert.deepEqual(recentTurns(entries, 'c1', 2), [{ user: 'second', assistants: [] }, { user: 'third', assistants: ['answer three'] }]);
  // Default summary keeping recent entries: only what precedes the first kept entry is on the card.
  assert.deepEqual(recentTurns(entries, 'u3'), [{ user: 'first', assistants: ['working', 'answer one'] }, { user: 'second', assistants: [] }]);
  // An unknown id falls back to the whole branch; no entries give no turns.
  assert.equal(recentTurns(entries, 'zzz').length, 4);
  assert.deepEqual(recentTurns([], 'c1'), []);
});

test('recentTurns: background follow-ups do not replace substantive answers or duplicate old replay', () => {
  const message = (id, role, ...content) => ({ id, type: 'message', message: { role, content } });
  const text = (text) => ({ type: 'text', text });
  const entries = [
    message('u', 'user', text('request')),
    message('a', 'assistant', text('substantive answer')),
    { id: 'n1', type: 'custom_message', customType: 'subagent-notify', content: 'finished', display: false },
    message('b', 'assistant', text('follow-up one')),
    { id: 'n2', type: 'custom_message', customType: 'bias-workflow-result', content: 'finished', display: true },
    message('c', 'assistant', text('follow-up two')),
    { id: 'old', type: 'compaction', summary: 'old brief' },
    { id: 'replay', type: 'custom', customType: 'bias-workflow-earlier', data: { turns: [{ user: 'request', assistant: 'do not copy' }] } },
    message('d', 'assistant', text('after earlier compaction')),
    { id: 'cut', type: 'compaction', summary: 'new brief' },
    message('after', 'assistant', text('retained answer')),
  ];
  const before = structuredClone(entries);
  const expected = [{ user: 'request', assistants: ['substantive answer', 'follow-up one', 'follow-up two', 'after earlier compaction'] }];
  assert.deepEqual(recentTurns(entries, 'cut'), expected);
  assert.deepEqual(recentTurns(entries.slice(0, -1), null), expected);
  assert.deepEqual(recentTurns(entries, 'c'), [{ user: 'request', assistants: ['substantive answer', 'follow-up one'] }]);
  assert.deepEqual(entries, before); // Display selection never rewrites the source history.
  const userNotice = entries.slice(0, 4).map((e) => e.id === 'n1' ? message('n1', 'user', text('finished')) : e);
  assert.deepEqual(recentTurns(userNotice, null), [
    { user: 'request', assistants: ['substantive answer'] },
    { user: 'finished', assistants: ['follow-up one'] },
  ]);
});

test('recentTurns: preserve text alongside tools, omit non-text and empty messages', () => {
  const entries = [
    { id: 'u', type: 'message', message: { role: 'user', content: 'request' } },
    { id: 'a', type: 'message', message: { role: 'assistant', content: [
      { type: 'thinking', thinking: 'private reasoning' },
      { type: 'text', text: 'progress' }, { type: 'toolCall', name: 'read' }, { type: 'text', text: 'more progress' },
    ] } },
    { id: 't', type: 'message', message: { role: 'toolResult', content: [{ type: 'text', text: 'tool output' }] } },
    { id: 'b', type: 'message', message: { role: 'assistant', content: [{ type: 'toolCall', name: 'bash' }] } },
    { id: 'empty', type: 'message', message: { role: 'assistant', content: [null, { type: 'text', text: '  ' }] } },
    { id: 'missing', type: 'message', message: { role: 'assistant' } },
    { id: 'c', type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'final answer' }] } },
  ];
  assert.deepEqual(recentTurns(entries, null), [{ user: 'request', assistants: ['progress\nmore progress', 'final answer'] }]);
});

test('replayAssistantTexts: current lists and legacy single-answer entries both render without duplication', () => {
  const current = { user: 'request', assistants: ['progress', 'answer', 'follow-up'] };
  assert.deepEqual(replayAssistantTexts(current), current.assistants);
  assert.deepEqual(replayAssistantTexts({ assistant: 'legacy answer' }), ['legacy answer']);
  assert.deepEqual(replayAssistantTexts({ ...current, assistant: 'legacy answer' }), current.assistants);
  assert.deepEqual(replayAssistantTexts({ assistants: [], assistant: 'legacy answer' }), []);
  assert.deepEqual(replayAssistantTexts({ assistants: [null, '', '  ', 42, 'answer'] }), ['answer']);
  for (const empty of [undefined, null, {}, { assistant: '' }, { assistant: '  ' }]) {
    assert.deepEqual(replayAssistantTexts(empty), []);
  }
});

test('recentTurns: the default limit counts user turns, not assistant messages', () => {
  const entries = Array.from({ length: 12 }, (_, i) => [
    { id: `u${i}`, type: 'message', message: { role: 'user', content: `question ${i}` } },
    ...['progress', 'answer', 'follow-up'].map((label, j) => ({ id: `a${i}-${j}`, type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: `${label} ${i}` }] } })),
  ]).flat();
  assert.deepEqual(recentTurns(entries, null), Array.from({ length: 10 }, (_, n) => {
    const i = n + 2;
    return { user: `question ${i}`, assistants: [`progress ${i}`, `answer ${i}`, `follow-up ${i}`] };
  }));
});

test('recentTurns: with no kept entry the turn in progress is part of the replay', () => {
  const turn = [{ type: 'message', id: 'u', message: { role: 'user', content: 'request' } }, { type: 'message', id: 'a', message: { role: 'assistant', content: [{ type: 'text', text: 'progress' }, { type: 'toolCall', id: 't', name: 'ls', arguments: {} }] } }, { type: 'message', id: 'r', message: { role: 'toolResult', content: [{ type: 'text', text: 'out' }] } }];
  assert.deepEqual(recentTurns(turn, null), [{ user: 'request', assistants: ['progress'] }]);
});

test('hook: an accepted brief starts with one harness note, a copied one is replaced; a refused brief gets none', () => {
  const expected = `${testedNote}\n\n${goodBrief}`;
  assert.equal(acceptBrief(goodBrief, 24000).brief, expected);
  // Copied from the previous brief: on top (another budget's numbers, CRLF) or further down.
  assert.equal(acceptBrief(`${at32000(testedNote)}\n\n${goodBrief}`, 24000).brief, expected);
  assert.equal(acceptBrief(`${testedNote}\r\n\r\n${goodBrief}`, 24000).brief, expected);
  assert.equal(acceptBrief(goodBrief.replace('## State', `${testedNote}\n## State`), 24000).brief, expected);
  assert.equal(acceptBrief(`${goodBrief}\n\n${testedNote}`, 24000).brief, expected);
  assert.deepEqual(acceptBrief('  ', 24000), { brief: null, problems: ['empty brief'] });
  assert.deepEqual(acceptBrief('## Task only', 24000), { brief: null, problems: BRIEF_SECTIONS.slice(1).map((s) => `missing section: ${s}`) });
});

test('modelKeyOf: provider and id; the removed writer-model key is ignored', () => {
  assert.equal(modelKeyOf({ provider: 'claude-bridge', id: 'claude-fable-5-1' }), 'claude-bridge/claude-fable-5-1');
  assert.equal(modelKeyOf(undefined), null);
  // A separate writer model is gone: the brief's author is the session model. The old key is ignored.
  assert.deepEqual(normalizeConfig({ briefModel: 'openai-codex/gpt-6.1-sol' }).problems, []);
});
