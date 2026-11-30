import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BRIEF_SECTIONS, BRIEF_PROMPT_VERSION, briefInstructions, buildBriefPrompt, classifyHandoff, DEFAULT_CONTEXT_CONFIG, extractConstraints, isBrief, normalizeConfig, resolveForModel, shouldTrigger, validateBrief } from '../src/context/brief.mjs';
import { harvestUserMessages, userTextOf } from '../src/context/harvest.mjs';
import { createContextPolicy, loadContextConfig } from '../src/context/policy.mjs';

const goodBrief = BRIEF_SECTIONS.map((s) => `## ${s}\n- x`).join('\n');

test('normalizeConfig: defaults, overrides, triggers and validation', () => {
  const { config, problems } = normalizeConfig({ budgetTokens: 60000, triggers: { budget: false }, modelOverrides: { 'a/b': { budgetTokens: 24000 } } });
  assert.equal(config.budgetTokens, 60000);
  assert.equal(config.briefMaxTokens, DEFAULT_CONTEXT_CONFIG.briefMaxTokens);
  assert.equal('keepRecentTokens' in config, false);
  assert.deepEqual(config.triggers, { workflowRunCompleted: true, budget: false });
  assert.deepEqual(config.modelOverrides, { 'a/b': { budgetTokens: 24000 } });
  assert.deepEqual(problems, []);
  const bad = normalizeConfig({ budgetTokens: -1, briefMaxTokens: 10000, triggers: { budget: 'yes' }, modelOverrides: [] });
  assert.ok(bad.problems.some((p) => p.includes('budgetTokens')));
  assert.ok(!bad.problems.some((p) => p.includes('keepRecentTokens')));
  assert.ok(bad.problems.some((p) => p.includes('triggers.budget')));
  assert.ok(bad.problems.some((p) => p.includes('modelOverrides must be an object')));
});

test('resolveForModel: absolute budget bounded by the window, per-model override wins', () => {
  const { config } = normalizeConfig({ modelOverrides: { 'claude-bridge/claude-fable-5-1': { budgetTokens: 60000 } } });
  const big = resolveForModel(config, 'claude-bridge/claude-fable-5-1', 1000000);
  assert.equal(big.budgetTokens, 60000);
  assert.equal(big.budgetLimitedByWindow, false);
  const dflt = resolveForModel(config, 'openai-codex/gpt-6.1-sol', 272000);
  assert.equal(dflt.budgetTokens, 48000);
  const small = resolveForModel(config, 'x/tiny', 32000, 16384);
  assert.equal(small.budgetTokens, 32000 - 16384);
  assert.equal(small.budgetLimitedByWindow, true);
});

test('shouldTrigger: growth over the baseline, window ceiling as the last resort', () => {
  const base = { budgetTokens: 48000, windowCeiling: 180000 };
  // No baseline yet: only the ceiling can trigger.
  assert.equal(shouldTrigger({ ...base, tokens: 100000 }).trigger, false);
  assert.equal(shouldTrigger({ ...base, tokens: 180001 }).reason, 'window-ceiling');
  assert.equal(shouldTrigger({ ...base, tokens: 90000, baseline: 45000 }).reason, 'under-budget');
  const over = shouldTrigger({ ...base, tokens: 93001, baseline: 45000 });
  assert.equal(over.trigger, true);
  assert.equal(over.reason, 'over-budget');
  assert.equal(over.growth, 48001);
  assert.equal(shouldTrigger({ ...base, tokens: NaN, baseline: 1 }).reason, 'unknown-size');
});

test('brief prompt v3: standing constraints only, exact quotes, handoff kinds', () => {
  assert.equal(BRIEF_PROMPT_VERSION, 3);
  const withBrief = briefInstructions({ briefMaxTokens: 4000, handoff: { kind: 'brief', text: goodBrief } });
  assert.match(withBrief, /not a summary of what happened/);
  assert.match(withBrief, /STANDING instructions/);
  assert.match(withBrief, /NOT constraints: a bare go-ahead or retry/);
  assert.match(withBrief, /Copy each constraint sentence EXACTLY as the user wrote it/);
  assert.match(withBrief, /Instruction files such as AGENTS.md are pointers, not user constraints/);
  assert.match(withBrief, /stays, unchanged, unless a later user message explicitly withdraws it/);
  assert.match(withBrief, /about 2800 words/);
  for (const s of BRIEF_SECTIONS) assert.ok(withBrief.includes(`## ${s}`), s);

  const withSummary = briefInstructions({ briefMaxTokens: 4000, handoff: { kind: 'summary', text: 'old' }, hasCandidates: true });
  assert.match(withSummary, /is NOT a brief: its statements about user constraints are paraphrases/);
  assert.match(withSummary, /- \(summary\) \[the summary's wording\]/);
  assert.match(withSummary, /<user-messages>/);
  assert.doesNotMatch(withSummary, /<previous-brief>/);
});

test('buildBriefPrompt: classifies the previous handoff and only attaches candidates at a transition', () => {
  const cands = [{ timestamp: '2026-11-01T00:00:00Z', text: '품질 우선' }];
  const fromSummary = buildBriefPrompt({ conversationText: 'hello', previousBrief: 'Pi narrative summary', candidates: cands, briefMaxTokens: 4000 });
  assert.match(fromSummary, /<conversation>\nhello\n<\/conversation>/);
  assert.match(fromSummary, /<previous-summary>\nPi narrative summary\n<\/previous-summary>/);
  assert.match(fromSummary, /<user-messages[^>]*>\n\[2026-11-01T00:00:00Z\] 품질 우선\n<\/user-messages>/);

  const fromBrief = buildBriefPrompt({ conversationText: 'hello', previousBrief: goodBrief, candidates: cands, briefMaxTokens: 4000 });
  assert.match(fromBrief, /<previous-brief>/);
  assert.doesNotMatch(fromBrief, /<user-messages/);

  const fresh = buildBriefPrompt({ conversationText: 'hello', previousBrief: null, briefMaxTokens: 4000 });
  assert.doesNotMatch(fresh, /<previous-/);
  assert.match(fresh, /There is no previous handoff/);
  assert.deepEqual(classifyHandoff('   '), { kind: 'none', text: null });
  assert.equal(isBrief(goodBrief), true);
  assert.equal(isBrief('## Task\n## State\n## User constraints'), false);
});

test('validateBrief and extractConstraints', () => {
  assert.equal(validateBrief(goodBrief, { briefMaxTokens: 4000 }).ok, true);
  const missing = validateBrief('## Task\n- x', { briefMaxTokens: 4000 });
  assert.equal(missing.ok, false);
  assert.ok(missing.problems.some((p) => p.includes('missing section: State')));
  const huge = validateBrief(goodBrief + '\n' + 'y'.repeat(40000), { briefMaxTokens: 4000 });
  assert.ok(huge.problems.some((p) => p.includes('above the 4000 cap')));
  const brief = '## Task\n- "do x"\n\n## User constraints\n- "그렇게 진행해봐 너무 과도한 진행만 제한하고"\n- (summary) keep packages disabled\n- "품질 우선"\n\n## State\n- Now: y';
  assert.deepEqual(extractConstraints(brief), ['그렇게 진행해봐 너무 과도한 진행만 제한하고', '품질 우선']);
  assert.deepEqual(extractConstraints('no section'), []);
});

test('harvestUserMessages: user text only, excluded ids, injected wrappers skipped, bounded by dropping longest', () => {
  const e = (id, role, content, ts = '2026-11-01T00:00:00Z') => ({ type: 'message', id, timestamp: ts, message: { role, content } });
  const entries = [
    e('a', 'user', [{ type: 'text', text: '  첫 번째 규칙\n두 줄  ' }]),
    e('b', 'assistant', 'reply'),
    e('c', 'user', '<system-reminder>injected</system-reminder>'),
    e('d', 'user', 'x'.repeat(1000)),
    e('e', 'user', 'in window'),
    { type: 'compaction', id: 'f', summary: 's' },
    e('g', 'user', [{ type: 'image', data: '...' }]),
  ];
  assert.equal(userTextOf(entries[0].message), '  첫 번째 규칙\n두 줄  ');
  assert.equal(userTextOf(entries[1].message), null);
  const h = harvestUserMessages(entries, { excludeIds: new Set(['e']), maxCharsPerMessage: 50, maxTotalTokens: 100000 });
  assert.deepEqual(h.candidates.map((c) => c.id), ['a', 'd']);
  assert.equal(h.candidates[0].text, '첫 번째 규칙 ⏎ 두 줄');
  assert.equal(h.candidates[1].text.length, 51);
  assert.equal(h.dropped, 0);
  const bounded = harvestUserMessages(entries, { maxCharsPerMessage: 400, maxTotalTokens: 40 });
  assert.deepEqual(bounded.candidates.map((c) => c.id), ['a', 'e']);
  assert.equal(bounded.dropped, 1);
  assert.equal(bounded.total, 3);
});

test('createContextPolicy: the budget is growth since a measured baseline, so the fixed prefix never counts', () => {
  const { config } = normalizeConfig({ budgetTokens: 48000, minNewTokensBetweenCompactions: 8000 });
  // The live session that looped: ~30-50K of fixed prefix behind claude-bridge, 69-75K total right after each compaction.
  const p = createContextPolicy(config, { modelKey: 'x/y', contextWindow: 1000000 });
  // Session start: the first measurement is the baseline (prefix + first turn), no trigger.
  assert.equal(p.onTokens({ tokens: 60000 }).reason, 'baseline-calibrated');
  assert.equal(p.onTokens({ tokens: 100000 }).reason, 'under-budget');
  assert.equal(p.onTokens({ tokens: 108001 }).trigger, true);
  p.recordCompaction({ tokensAfter: 22000, reason: 'workflow-run-completed' }); // estimate with the 9K prefix guess
  assert.equal(p.state.baselineProvisional, true);
  assert.equal(p.onTokens({ tokens: 75000 }).reason, 'baseline-calibrated');
  assert.equal(p.state.baseline, 75000);
  // 75K total right after the compaction is 0 growth: far under budget even though it is above 48K in absolute terms.
  assert.equal(p.onTokens({ tokens: 75000 }).reason, 'under-budget');
  assert.equal(p.onTokens({ tokens: 100000 }).reason, 'under-budget');
  assert.equal(p.onTokens({ tokens: 75000 + 48001 }).trigger, true);
  p.recordCompaction({ tokensAfter: 20000 });
  assert.equal(p.onTokens({ tokens: 75000 }).reason, 'baseline-calibrated');
  // A model switch changes the prefix: the baseline is re-measured, not reused (no growth to carry here).
  p.setModel('x/other', 1000000);
  assert.equal(p.state.baselineProvisional, true);
  assert.equal(p.state.carriedGrowth, 0);
  assert.equal(p.onTokens({ tokens: 40000 }).reason, 'baseline-calibrated');
  assert.equal(p.onTokens({ tokens: 88000 }).reason, 'under-budget');
  assert.equal(p.onTokens({ tokens: 88001 }).trigger, true);
  // Same model again: baseline kept.
  p.setModel('x/other', 1000000);
  assert.equal(p.state.baselineProvisional, false);
});

test('createContextPolicy: first-response measurement excludes the user message and the first turn; growth is carried across a model switch and a restart', () => {
  const { config } = normalizeConfig({ budgetTokens: 48000 });
  const p = createContextPolicy(config, { modelKey: 'x/y', contextWindow: 1000000 });
  p.recordCompaction({ tokensAfter: 30000, reason: 'workflow-run-completed' });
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
  p.setModel('x/other', 1000000);
  assert.equal(p.state.carriedGrowth, 32000);
  assert.equal(p.onFirstResponse({ promptTokens: 140000, userMessageTokens: 500 }), 140000 - 500 - 32000);
  assert.equal(p.onTokens({ tokens: 140000 + 15000 }).reason, 'under-budget'); // 32K carried + 15.5K new
  assert.equal(p.onTokens({ tokens: 140000 + 16001 }).trigger, true);
  // Restart: restored baseline plus the last measured size carry the growth into the re-measurement.
  const r = createContextPolicy(config, { modelKey: 'x/y', contextWindow: 1000000 });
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
  // Window ceiling is the last resort (small window, big baseline).
  const small = createContextPolicy(config, { modelKey: 'x/y', contextWindow: 100000, reserveTokens: 16384 });
  assert.equal(small.onTokens({ tokens: 50000 }).reason, 'baseline-calibrated');
  assert.equal(small.onTokens({ tokens: 84000 }).reason, 'window-ceiling');
});

test('createContextPolicy: event trigger first, budget as safety net, guard applies to both', () => {
  const { config } = normalizeConfig({ budgetTokens: 48000, minNewTokensBetweenCompactions: 8000 });
  const p = createContextPolicy(config, { modelKey: 'x/y', contextWindow: 200000 });
  assert.equal(p.resolved.budgetTokens, 48000);
  assert.deepEqual(p.onWorkflowRunCompleted({ tokens: 20000 }), { trigger: true, reason: 'workflow-run-completed' });
  p.recordCompaction({ tokensAfter: 12000 });
  assert.equal(p.state.compactions, 1);
  assert.equal(p.state.lastReason, 'workflow-run-completed');
  // First measurement after the compaction (16K) becomes the baseline; 0 new tokens: another event does not re-compact
  assert.equal(p.onWorkflowRunCompleted({ tokens: 16000 }).reason, 'too-soon-after-compaction');
  assert.equal(p.state.baseline, 16000);
  assert.equal(p.onWorkflowRunCompleted({ tokens: 24000 }).trigger, true);
  p.recordCompaction({ tokensAfter: 12000 });
  assert.equal(p.onTokens({ tokens: 20000 }).reason, 'baseline-calibrated');
  assert.equal(p.onTokens({ tokens: 60000 }).trigger, false);
  assert.equal(p.onTokens({ tokens: 68001 }).trigger, true);
  p.recordCompaction({ tokensAfter: 45000 });
  // The first measurement after a compaction replaces the estimate (45000) and never triggers.
  assert.equal(p.onTokens({ tokens: 50000 }).reason, 'baseline-calibrated');
  assert.equal(p.state.baseline, 50000);
  assert.equal(p.onTokens({ tokens: 53000 }).reason, 'under-budget');
  assert.equal(p.onTokens({ tokens: 98001 }).trigger, true);
  assert.equal(p.state.lastReason, 'over-budget');
  // window change re-resolves the budget
  p.setModel('x/tiny', 32000);
  assert.equal(p.resolved.budgetTokens, 32000 - 16384);
  // disabled triggers
  const off = createContextPolicy(normalizeConfig({ triggers: { workflowRunCompleted: false, budget: false } }).config);
  assert.equal(off.onWorkflowRunCompleted({ tokens: 1 }).reason, 'event-trigger-disabled');
  assert.equal(off.onTokens({ tokens: 1e6 }).reason, 'budget-trigger-disabled');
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
  assert.equal(none.config.budgetTokens, 48000);
  assert.equal(none.source, null);
  files['P/.pi/bias-workflow.json'] = '{bad';
  const broken = loadContextConfig({ projectDir: 'P', homeDir: 'H', ...io });
  assert.equal(broken.config.budgetTokens, 30000);
  assert.ok(broken.problems[0].includes('bias-workflow.json'));
});

import { prepareBriefRequest, acceptBrief, estimateAfterCompaction, modelKeyOf, keptMessagesAfter } from '../src/context/hook.mjs';

test('hook: keepRecent false briefs the messages Pi would have kept and keeps no preceding entries; per-trigger config', () => {
  const { config, problems } = normalizeConfig({});
  assert.deepEqual(config.keepRecent, { workflowRunCompleted: false, budget: true });
  assert.deepEqual(problems, []);
  assert.deepEqual(normalizeConfig({ keepRecent: { workflowRunCompleted: true } }).config.keepRecent, { workflowRunCompleted: true, budget: true });
  assert.ok(normalizeConfig({ keepRecent: { budget: 'no' } }).problems.some((p) => p.includes('keepRecent.budget')));
  const resolved = resolveForModel(config, 'p/m', 200000);
  assert.deepEqual(resolved.keepRecent, config.keepRecent);
  const msg = (role, text, ts) => ({ role, content: [{ type: 'text', text }], timestamp: ts });
  const older = msg('user', '먼저 한 일', 1000), cutUser = msg('user', '최근 작업 시작', 2000), cutAsst = msg('assistant', '최근 결과', 3000), sys = msg('system', 'prompt', 2500);
  const branchEntries = [
    { type: 'message', id: 'a', timestamp: '1970-01-01T00:00:01.000Z', message: older },
    { type: 'message', id: 'b', timestamp: '1970-01-01T00:00:02.000Z', message: cutUser },
    { type: 'message', id: 's', timestamp: '1970-01-01T00:00:02.500Z', message: sys },
    { type: 'message', id: 'c', timestamp: '1970-01-01T00:00:03.000Z', message: cutAsst },
  ];
  assert.deepEqual(keptMessagesAfter(branchEntries, 'b'), [cutUser, cutAsst]);
  assert.deepEqual(keptMessagesAfter(branchEntries, 'zzz'), []);
  const preparation = { messagesToSummarize: [older], turnPrefixMessages: [], previousSummary: undefined, tokensBefore: 50000, firstKeptEntryId: 'b' };
  const carried = prepareBriefRequest({ preparation, branchEntries, resolved, keepRecent: true });
  assert.deepEqual(carried.messages, [older]); assert.equal(carried.firstKeptEntryId, 'b'); assert.equal(carried.keptMessages, 0);
  const briefed = prepareBriefRequest({ preparation, branchEntries, resolved, keepRecent: false });
  assert.deepEqual(briefed.messages, [older, cutUser, cutAsst]); assert.equal(briefed.firstKeptEntryId, null); assert.equal(briefed.keptMessages, 2);
  assert.equal(prepareBriefRequest({ preparation, branchEntries, resolved }).firstKeptEntryId, 'b'); // default carries
  assert.equal(estimateAfterCompaction('x'.repeat(4000), 0), 9000 + 1000);
  // The event trigger does not ask for a compaction below Pi's keep-recent floor (Pi would refuse: session too small).
  const p = createContextPolicy(config, { modelKey: 'p/m', contextWindow: 200000, floorTokens: 20000 });
  p.recordCompaction({ tokensAfter: 30000 });
  p.onFirstResponse({ promptTokens: 60000 });
  assert.equal(p.onWorkflowRunCompleted({ tokens: 60000 + 12000 }).reason, 'too-soon-after-compaction');
  assert.equal(p.onWorkflowRunCompleted({ tokens: 60000 + 20000 }).trigger, true);
});
test('hook: transition harvests user messages outside the window; brief handoff carries no candidates; acceptance validates structure', () => {
  const { config } = normalizeConfig({});
  const resolved = resolveForModel(config, 'p/m', 200000);
  const msg = (role, text, ts) => ({ role, content: [{ type: 'text', text }], timestamp: ts });
  const old = msg('user', '품질 우선으로 해', 1000), mid = msg('assistant', 'ok', 2000), recent = msg('user', '다음 단계 진행', 3000);
  const branchEntries = [
    { type: 'message', id: 'a', timestamp: '1970-01-01T00:00:01.000Z', message: old },
    { type: 'message', id: 'b', timestamp: '1970-01-01T00:00:02.000Z', message: mid },
    { type: 'message', id: 'c', timestamp: '1970-01-01T00:00:03.000Z', message: recent },
  ];
  const preparation = { messagesToSummarize: [recent], turnPrefixMessages: [], previousSummary: 'Pi narrative summary', tokensBefore: 50000, firstKeptEntryId: 'c' };
  const req = prepareBriefRequest({ preparation, branchEntries, resolved });
  assert.equal(req.handoff.kind, 'summary');
  assert.deepEqual(req.candidates.map((c) => c.id), ['a']);
  assert.equal(req.harvest.total, 1);
  const prompt = req.build('conversation text');
  assert.match(prompt, /<previous-summary>/); assert.match(prompt, /품질 우선으로 해/);
  const briefText = ['Task', 'User constraints', 'State', 'Plan and completion criteria', 'Open decisions', 'Pointers'].map((s) => `## ${s}\n- x`).join('\n');
  const fromBrief = prepareBriefRequest({ preparation: { ...preparation, previousSummary: briefText }, branchEntries, resolved });
  assert.equal(fromBrief.handoff.kind, 'brief'); assert.deepEqual(fromBrief.candidates, []); assert.equal(fromBrief.harvest, null);
  assert.equal(acceptBrief(briefText, resolved).ok, true);
  assert.equal(acceptBrief('', resolved).ok, false);
  assert.equal(acceptBrief('## Task only', resolved).ok, false);
  assert.equal(estimateAfterCompaction('x'.repeat(4000), 20000), 9000 + 1000 + 20000);
  assert.equal(estimateAfterCompaction('x'.repeat(4000)), 9000 + 1000 + 20000);
  assert.equal(modelKeyOf({ provider: 'claude-bridge', id: 'claude-fable-5-1' }), 'claude-bridge/claude-fable-5-1');
  assert.equal(modelKeyOf(undefined), null);
  const withBriefModel = normalizeConfig({ briefModel: 'openai-codex/gpt-6.1-sol' });
  assert.equal(withBriefModel.config.briefModel, 'openai-codex/gpt-6.1-sol');
  assert.ok(normalizeConfig({ briefModel: 'nope' }).problems.some((p) => p.includes('briefModel')));
});
