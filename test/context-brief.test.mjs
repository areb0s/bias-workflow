import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BRIEF_SECTIONS, briefInstructions, classifyHandoff, harnessNote, isBrief, normalizeConfig, resolveForModel, shouldTrigger, validateBrief } from '../src/context/brief.ts';
import { createContextPolicy, loadContextConfig } from '../src/context/policy.ts';

const goodBrief = BRIEF_SECTIONS.map((s) => `## ${s}\n- x`).join('\n');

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
  assert.deepEqual(resolveForModel(config, 'claude-bridge/claude-fable-5-1'), { modelKey: 'claude-bridge/claude-fable-5-1', budgetTokens: 60000 });
  assert.deepEqual(resolveForModel(config, 'openai-codex/gpt-6.1-sol'), { modelKey: 'openai-codex/gpt-6.1-sol', budgetTokens: 24000 });
});

test('shouldTrigger: growth over the baseline is the only trigger', () => {
  const base = { budgetTokens: 48000 };
  // No baseline yet: nothing triggers, whatever the size.
  assert.equal(shouldTrigger({ ...base, tokens: 100000 }).trigger, false);
  assert.equal(shouldTrigger({ ...base, tokens: 10000000 }).trigger, false);
  assert.equal(shouldTrigger({ ...base, tokens: 90000, baseline: 45000 }).reason, 'under-budget');
  const over = shouldTrigger({ ...base, tokens: 93001, baseline: 45000 });
  assert.equal(over.trigger, true);
  assert.equal(over.reason, 'over-budget');
  assert.equal(over.growth, 48001);
  assert.equal(shouldTrigger({ ...base, tokens: NaN, baseline: 1 }).reason, 'unknown-size');
});

test('brief prompt: the instruction asks for every section in BRIEF_SECTIONS', () => {
  const withBrief = briefInstructions({ handoff: { kind: 'brief', text: goodBrief } });
  for (const s of BRIEF_SECTIONS) assert.ok(withBrief.includes(`## ${s}`), s);
});

// The tested wording for the default budget of 24,000, character for character.
const testedNote = '> Harness note: this context is reset again after about 24,000 tokens of new content (roughly 90,000 characters, counting everything you read, write and think). That is how often the context is cleared, not a budget for the task: the harness does it for you and the work continues from a new brief, as many times as needed, so do not cut scope or finish early because of it. What you only read does not survive a reset; what you write to files does. Start with the first step under Next. What the brief records as verified is settled, so do not open files again to confirm it; open only what that step still lacks, and write its result before reading for the next one.';
const testedInstruction = 'The context that starts from the brief is also small: once about 24,000 tokens of new content (roughly 90,000 characters of everything read, written and thought) have been added, it is reset the same way, and whatever was only read is gone. That is how often the context is cleared, not a budget for the task: the work continues from the next brief as many times as needed, so do not cut scope or plan to finish early because of it.';
const testedLines = [
  '- If this context left nothing behind (no file written, no step finished), the first step was too large. Do not repeat the same Next: cut a smaller first step and put what it needs in the brief.\n\nUse this EXACT format:',
  '## Task\n- [the current request(s), quoted exactly; this handoff instruction is not one of them]\n',
  '- Next: [ordered steps. The first is one small piece of work that leaves something behind: one file written, one check run or one answer given, not a whole stage such as "write all tests". Name only what it has to open, or say that it has to open nothing]\n',
];
const at32000 = (text) => text.replace('24,000', '32,000').replace('90,000', '120,000');

test('reset cycle: the instruction and the harness note state the tested wording with the budget\'s numbers', () => {
  const inPlace = (text) => `and nothing else from it survives. ${text} Files on disk, run directories`;
  assert.equal(harnessNote(24000), testedNote);
  assert.ok(briefInstructions().includes(inPlace(testedInstruction)));
  assert.equal(harnessNote(32000), at32000(testedNote));
  assert.ok(briefInstructions({ budgetTokens: 32000 }).includes(inPlace(at32000(testedInstruction))));
  for (const kind of ['none', 'brief', 'summary']) {
    const instruction = briefInstructions({ handoff: { kind } });
    for (const line of testedLines) assert.ok(instruction.includes(`\n${line}`), `${kind}: ${line}`);
    assert.equal(briefInstructions({ handoff: { kind }, budgetTokens: 32000 }), at32000(instruction));
  }
});

test('the instruction never embeds the previous handoff or the conversation; classifyHandoff and isBrief', () => {
  // The previous handoff is already the first user message of the conversation (Pi's compaction summary), so the instruction only points at it.
  const fromBrief = briefInstructions({ handoff: classifyHandoff(goodBrief) });
  assert.match(fromBrief, /^Stop work\./);
  assert.match(fromBrief, /This conversation starts with your previous brief \(the compacted summary in <summary>\)/);
  assert.equal(fromBrief.includes(goodBrief), false);
  const fromSummary = briefInstructions({ handoff: classifyHandoff('Pi narrative summary') });
  assert.match(fromSummary, /^Stop work\./);
  assert.match(fromSummary, /starts with a compacted summary \(in <summary>\) that was written by a different process and is NOT a brief/);
  assert.doesNotMatch(fromSummary, /Pi narrative summary|<conversation>|<user-messages|<previous-/);
  const fresh = briefInstructions();
  assert.match(fresh, /^Stop work\./);
  assert.match(fresh, /There is no previous handoff/);
  assert.doesNotMatch(fresh, /<summary>|<previous-/);
  assert.deepEqual(classifyHandoff('   '), { kind: 'none', text: null });
  assert.equal(isBrief(goodBrief), true);
  assert.equal(isBrief('## Task\n## Plan and completion criteria\n## State\n## Open decisions\n## Pointers'), false);
  // A brief written under v4 carries one more section and is still a brief, not a foreign summary.
  const v4Brief = ['Task', 'User constraints', 'State', 'Plan and completion criteria', 'Open decisions', 'Pointers'].map((s) => `## ${s}\n- x`).join('\n');
  assert.equal(isBrief(v4Brief), true);
  assert.equal(classifyHandoff(v4Brief).kind, 'brief');
  // The harness note on top does not change the kind.
  assert.equal(classifyHandoff(`${testedNote}\n\n${goodBrief}`).kind, 'brief');
});

test('validateBrief: sections present and in order; length is not judged', () => {
  assert.equal(validateBrief(goodBrief).ok, true);
  const missing = validateBrief('## Task\n- x');
  assert.equal(missing.ok, false);
  assert.ok(missing.problems.some((p) => p.includes('missing section: State')));
  // Length is not a reason to reject; the estimate is still reported.
  const huge = validateBrief(goodBrief + '\n' + 'y'.repeat(400000));
  assert.equal(huge.ok, true);
  assert.equal(huge.tokens > 100000, true);
  assert.equal(validateBrief('   ').ok, false);
  // A heading counts only at the start of a line: a body sentence that mentions a later heading does not
  // put the sections out of order, and a heading that appears only inside a sentence is still missing.
  const quoting = goodBrief.replace('## State\n', '## State\n- Note: the last heading is "## Pointers" and comes after "## Open decisions".\n');
  assert.notEqual(quoting, goodBrief);
  assert.deepEqual(validateBrief(quoting).problems, []);
  assert.equal(isBrief(quoting), true);
  // A heading repeated on a line of its own (a quoted block) before its real place does not reject the brief either.
  const fenced = goodBrief.replace('## Task\n', '## Task\n```\n## Pointers\n## State\n```\n');
  assert.notEqual(fenced, goodBrief);
  assert.deepEqual(validateBrief(fenced).problems, []);
  assert.equal(isBrief(fenced), true);
  // Real headings in the wrong order are still reported as such.
  assert.deepEqual(validateBrief('## Task\n## Plan and completion criteria\n## State\n## Open decisions\n## Pointers').problems, ['section out of order: Plan and completion criteria']);
  const inline = validateBrief('## Task\n- x\n## State\n- the rest: ## Plan and completion criteria, ## Open decisions, ## Pointers');
  assert.deepEqual(inline.problems, ['missing section: Plan and completion criteria', 'missing section: Open decisions', 'missing section: Pointers']);
});

test('createContextPolicy: the budget is growth since a measured baseline, so the fixed prefix never counts', () => {
  const { config } = normalizeConfig({ budgetTokens: 48000 });
  // The live session that looped: ~30-50K of fixed prefix behind claude-bridge, 69-75K total right after each compaction.
  const p = createContextPolicy(config, { modelKey: 'x/y' });
  // Session start: the first measurement is the baseline (prefix + first turn), no trigger.
  assert.equal(p.onTokens({ tokens: 60000 }).reason, 'baseline-calibrated');
  assert.equal(p.onTokens({ tokens: 100000 }).reason, 'under-budget');
  assert.equal(p.onTokens({ tokens: 108001 }).trigger, true);
  p.recordCompaction({});
  assert.equal(p.state.lastReason, 'over-budget');
  assert.equal(p.state.baselineProvisional, true);
  assert.equal(p.onTokens({ tokens: 75000 }).reason, 'baseline-calibrated');
  assert.equal(p.state.baseline, 75000);
  // 75K total right after the compaction is 0 growth: far under budget even though it is above 48K in absolute terms.
  assert.equal(p.onTokens({ tokens: 75000 }).reason, 'under-budget');
  assert.equal(p.onTokens({ tokens: 100000 }).reason, 'under-budget');
  assert.equal(p.onTokens({ tokens: 75000 + 48001 }).trigger, true);
  p.recordCompaction({});
  assert.equal(p.onTokens({ tokens: 75000 }).reason, 'baseline-calibrated');
  // A model switch changes the prefix: the baseline is re-measured, not reused (no growth to carry here).
  p.setModel('x/other');
  assert.equal(p.state.baselineProvisional, true);
  assert.equal(p.state.carriedGrowth, 0);
  assert.equal(p.onTokens({ tokens: 40000 }).reason, 'baseline-calibrated');
  assert.equal(p.onTokens({ tokens: 88000 }).reason, 'under-budget');
  assert.equal(p.onTokens({ tokens: 88001 }).trigger, true);
  // Same model again: baseline kept.
  p.setModel('x/other');
  assert.equal(p.state.baselineProvisional, false);
});

test('createContextPolicy: first-response measurement excludes the user message and the first turn; growth is carried across a model switch and a restart', () => {
  const { config } = normalizeConfig({ budgetTokens: 48000 });
  const p = createContextPolicy(config, { modelKey: 'x/y' });
  p.recordCompaction({ reason: 'manual' });
  assert.equal(p.state.lastReason, 'manual');
  // Provider counted 69,000 for the first request: prefix + brief + kept + a 1,000-token user message.
  assert.equal(p.onFirstResponse({ promptTokens: 69000, userMessageTokens: 1000 }), 68000);
  assert.equal(p.state.baselineSource, 'first-response');
  assert.equal(p.onFirstResponse({ promptTokens: 90000 }), null); // later responses do not move it
  // The whole first turn (user message, tool output, response) counts as growth: 75.5K at turn end = 7.5K.
  assert.equal(p.onTokens({ tokens: 75500 }).reason, 'under-budget');
  assert.equal(p.onTokens({ tokens: 75500 }).growth, 7500);
  assert.equal(p.onTokens({ tokens: 68000 + 48001 }).trigger, true);
  // Model switch at 100K (32K of growth): the new provider counts 140K for its first request.
  p.onTokens({ tokens: 100000 });
  p.setModel('x/other');
  assert.equal(p.state.carriedGrowth, 32000);
  assert.equal(p.onFirstResponse({ promptTokens: 140000, userMessageTokens: 500 }), 140000 - 500 - 32000);
  assert.equal(p.onTokens({ tokens: 140000 + 15000 }).reason, 'under-budget'); // 32K carried + 15.5K new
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
  assert.equal(r2.onTokens({ tokens: 70000 }).reason, 'baseline-calibrated');
  assert.equal(r2.state.baselineSource, 'turn-end');
});

test('createContextPolicy: growth over the budget triggers, a compaction resets the baseline, a model switch keeps the budget', () => {
  const { config } = normalizeConfig({ budgetTokens: 48000 });
  const p = createContextPolicy(config, { modelKey: 'x/y' });
  assert.equal(p.resolved.budgetTokens, 48000);
  assert.equal(p.onTokens({ tokens: 20000 }).reason, 'baseline-calibrated');
  assert.equal(p.onTokens({ tokens: 60000 }).trigger, false);
  assert.equal(p.onTokens({ tokens: 68001 }).trigger, true);
  p.recordCompaction({});
  // The first measurement after a compaction replaces the estimate (45000) and never triggers.
  assert.equal(p.onTokens({ tokens: 50000 }).reason, 'baseline-calibrated');
  assert.equal(p.state.baseline, 50000);
  assert.equal(p.onTokens({ tokens: 53000 }).reason, 'under-budget');
  assert.equal(p.onTokens({ tokens: 98001 }).trigger, true);
  assert.equal(p.state.lastReason, 'over-budget');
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
  assert.equal(both.source.scope, 'project');
  const userOnly = loadContextConfig({ projectDir: 'Q', homeDir: 'H', ...io });
  assert.equal(userOnly.config.budgetTokens, 30000);
  assert.equal(userOnly.source.scope, 'user');
  const none = loadContextConfig({ projectDir: 'Q', homeDir: 'Z', ...io });
  assert.equal(none.config.budgetTokens, 24000);
  assert.equal(none.source, null);
  files['P/.pi/bias-workflow.json'] = '{bad';
  const broken = loadContextConfig({ projectDir: 'P', homeDir: 'H', ...io });
  assert.equal(broken.config.budgetTokens, 30000);
  assert.ok(broken.problems[0].includes('bias-workflow.json'));
});

import { prepareBriefRequest, acceptBrief, lastCompactionSummary, livePrefixOf, modelKeyOf, recentTurns, replayAssistantTexts, withLivePrefix } from '../src/context/hook.ts';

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
  assert.deepEqual(recentTurns(undefined, 'c1'), []);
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

test('hook: the request is the session\'s own conversation, unchanged and in order, plus the instruction; nothing is carried', () => {
  const msg = (role, text, ts) => ({ role, content: [{ type: 'text', text }], timestamp: ts });
  // Pi's projection: the system message (prompt and tool declarations), the previous compaction summary, then everything since.
  const sys = { role: 'system', content: '', sections: [{ name: 'base', text: 'prompt' }], toolsAdded: [{ name: 'write', description: 'w', parameters: {} }, { name: 'read', description: 'r', parameters: {} }], timestamp: 0 };
  const summary = { role: 'compactionSummary', summary: goodBrief, tokensBefore: 40000, timestamp: 500 };
  const older = msg('user', '먼저 한 일', 1000), cutUser = msg('user', '최근 작업 시작', 2000), cutAsst = msg('assistant', '최근 결과', 3000);
  const recall = { role: 'custom', customType: 'bias-memory-recall', content: [{ type: 'text', text: 'bm-123 recalled' }], display: false, details: { ids: ['bm-123'] }, timestamp: 2200 };
  const conversation = [sys, summary, older, cutUser, recall, cutAsst];
  // Pi planned to keep 'cutUser' onward; the request carries the whole conversation whatever Pi planned, and keeps no entry.
  const preparation = { messagesToSummarize: [older], turnPrefixMessages: [], previousSummary: goodBrief, tokensBefore: 50000, firstKeptEntryId: 'b' };
  const request = prepareBriefRequest({ preparation, conversation });
  assert.deepEqual(request.messages, conversation);
  for (let i = 0; i < conversation.length; i++) assert.equal(request.messages[i], conversation[i]); // same objects: nothing rebuilt
  assert.notEqual(request.messages, conversation);
  assert.equal(request.firstKeptEntryId, null);
  assert.deepEqual(Object.keys(request).sort(), ['firstKeptEntryId', 'handoff', 'instruction', 'messages']);
  // The instruction is a separate final user message; neither the conversation nor the previous brief is serialized into it.
  assert.match(request.instruction, /^Stop work\./);
  assert.doesNotMatch(request.instruction, /<conversation>|먼저 한 일|<previous-/);
  assert.equal(request.instruction.includes(goodBrief), false);
  assert.equal(request.handoff.kind, 'brief');
});
test('hook: a turn-boundary compaction takes the previous handoff from the newest compaction on the branch', () => {
  const message = { type: 'message', id: 'm', message: { role: 'user', content: 'x' } };
  assert.equal(lastCompactionSummary([message]), undefined);
  assert.equal(lastCompactionSummary(undefined), undefined);
  const branch = [{ type: 'compaction', id: 'c1', summary: 'older' }, message, { type: 'compaction', id: 'c2', summary: goodBrief }, message, { type: 'custom', id: 'x', customType: 'bias-workflow-earlier', data: { summary: 'not a compaction' } }];
  assert.equal(lastCompactionSummary(branch), goodBrief);
  // The same request as on Pi's own path, built from that summary alone.
  assert.equal(prepareBriefRequest({ preparation: { previousSummary: lastCompactionSummary(branch) }, conversation: [] }).handoff.kind, 'brief');
  assert.equal(prepareBriefRequest({ preparation: { previousSummary: lastCompactionSummary([message]) }, conversation: [] }).handoff.kind, 'none');
  // With no kept entry the replay is cut at the end of the branch: the turn in progress is part of it.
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
  assert.deepEqual(acceptBrief('  ', 24000), { ok: false, problems: ['empty brief'], brief: null, tokens: 0 });
  assert.deepEqual(acceptBrief('## Task only', 24000), { ok: false, problems: BRIEF_SECTIONS.slice(1).map((s) => `missing section: ${s}`), brief: null, tokens: 3 });
});
test('hook: the previous handoff is classified and no user messages are harvested; acceptance validates structure', () => {
  const recent = { role: 'user', content: [{ type: 'text', text: '다음 단계 진행' }], timestamp: 3000 };
  const piSummary = { role: 'compactionSummary', summary: 'Pi narrative summary', tokensBefore: 40000, timestamp: 500 };
  const preparation = { messagesToSummarize: [recent], turnPrefixMessages: [], previousSummary: 'Pi narrative summary', tokensBefore: 50000, firstKeptEntryId: 'c' };
  const req = prepareBriefRequest({ preparation, conversation: [piSummary, recent] });
  assert.equal(req.handoff.kind, 'summary');
  assert.equal('candidates' in req, false); assert.equal('harvest' in req, false);
  assert.match(req.instruction, /is NOT a brief/); assert.doesNotMatch(req.instruction, /Pi narrative summary|<user-messages/);
  const briefText = goodBrief;
  const fromBrief = prepareBriefRequest({ preparation: { ...preparation, previousSummary: briefText }, conversation: [{ ...piSummary, summary: briefText }, recent] });
  assert.equal(fromBrief.handoff.kind, 'brief'); assert.match(fromBrief.instruction, /starts with your previous brief/);
  const first = prepareBriefRequest({ preparation: { ...preparation, previousSummary: undefined }, conversation: [recent] });
  assert.equal(first.handoff.kind, 'none'); assert.match(first.instruction, /There is no previous handoff/);
  assert.equal(acceptBrief(briefText, 24000).ok, true);
  assert.equal(acceptBrief(briefText + '\n' + 'y'.repeat(400000), 24000).ok, true);
  assert.equal(acceptBrief('', 24000).ok, false);
  assert.equal(acceptBrief('## Task only', 24000).ok, false);
  assert.equal(modelKeyOf({ provider: 'claude-bridge', id: 'claude-fable-5-1' }), 'claude-bridge/claude-fable-5-1');
  assert.equal(modelKeyOf(undefined), null);
  // A separate writer model is gone: the brief's author is the session model. The old key is ignored.
  const legacyWriter = normalizeConfig({ briefModel: 'openai-codex/gpt-6.1-sol' });
  assert.deepEqual(legacyWriter.problems, []);
});
