// The approval page ("합의서") of a workflow config: the short document the user reads and answers
// before a run is launched. The main session writes it into the config as `agreement`, next to the
// spec it summarizes; this module checks it against the spec and renders the fixed Korean page.
// Item numbers, counts, the not-ready banner and the run facts are computed here, so they cannot
// drift from the config. `agreement` sits outside `spec`: candidates never receive it and spec
// digests do not include it, while the approval token (a hash of the config file) does.
// No import from the engine, so contracts.mjs can call this module without a cycle.
import path from 'node:path';

// Display only: the page shows the score next to this bar, and nothing is gated on it.
export const COMPLETENESS_BAR = 0.9;
const VERDICT = { include: '포함', defer: '**보류**' };
const EFFORT = { small: '작음', medium: '중간', large: '큼' };
const RISK = { low: '낮음', medium: '중간', high: '높음' };
const COUNT_WORD = [null, null, '둘', '셋', '넷', '다섯', '여섯', '일곱', '여덟', '아홉', '열'];
const BREAK = '  '; // markdown hard line break

class Problem extends Error {}
const need = (ok, message) => { if (!ok) throw new Problem(message); };
const isObject = x => x !== null && typeof x === 'object' && !Array.isArray(x);
// Every sentence of the page is one line: it goes into a list item or a table cell.
const line = x => typeof x === 'string' && x.trim().length > 0 && x.length <= 2000 && !/[\r\n]/.test(x);
function fields(value, required, optional, label) {
  need(isObject(value), `${label}: object required`);
  const unknown = Object.keys(value).filter(k => !required.includes(k) && !optional.includes(k));
  need(unknown.length === 0, `${label}: unknown field ${unknown.join(', ')}`);
  const missing = required.filter(k => value[k] === undefined);
  need(missing.length === 0, `${label}: missing ${missing.join(', ')}`);
  return value;
}
function list(value, label, min = 0) {
  if (value === undefined && min === 0) return [];
  need(Array.isArray(value) && value.length >= min, `${label}: array${min ? ` with at least ${min} item${min > 1 ? 's' : ''}` : ''} required`);
  return value;
}
const lines = (value, names, label) => { for (const name of names) need(line(value[name]), `${label}.${name}: one line of text required`); };

// Requirements no trusted check covers. Only details can be here: every core requirement has a check.
function uncheckedIds(config) {
  const covered = new Set(config.checks.flatMap(c => c.covers));
  return [...config.spec.core.requirements, ...config.spec.details].map(r => r.id).filter(id => !covered.has(id));
}

function check(config) {
  const a = fields(config.agreement, ['title', 'outcomes', 'approach', 'effort', 'risk', 'completeness'], ['intent', 'urgent', 'decided', 'dropped', 'questions', 'defaults', 'unchecked', 'nonGoals', 'example'], 'agreement');
  lines(a, ['title'], 'agreement');
  for (const name of ['intent', 'urgent', 'example']) if (a[name] !== undefined) lines(a, [name], 'agreement');
  need(a.example === undefined || !a.example.includes('`'), 'agreement.example: no backticks');

  const core = config.spec.core.requirements.map(r => r.id);
  const known = new Set([...core, ...config.spec.details.map(r => r.id)]);
  const linked = new Set();
  const covers = (value, label) => {
    if (value === undefined) return;
    need(Array.isArray(value) && value.every(id => known.has(id)) && new Set(value).size === value.length, `${label}.covers: must name requirement ids of this spec, each once`);
    for (const id of value) linked.add(id);
  };

  list(a.decided, 'agreement.decided').forEach((item, i) => {
    const label = `agreement.decided[${i}]`;
    fields(item, ['topic', 'verdict', 'said', 'plan'], ['covers'], label);
    lines(item, ['topic', 'plan'], label);
    need(Object.hasOwn(VERDICT, item.verdict), `${label}.verdict: include or defer`);
    // null says the user never said it: the page then marks the item as the author's guess.
    need(item.said === null || line(item.said), `${label}.said: the user's words on one line, or null`);
    covers(item.covers, label);
  });
  list(a.dropped, 'agreement.dropped').forEach((item, i) => {
    const label = `agreement.dropped[${i}]`;
    fields(item, ['topic', 'said', 'plan', 'ifInclude', 'ifDefer'], [], label);
    lines(item, ['topic', 'said', 'plan', 'ifInclude', 'ifDefer'], label);
  });
  list(a.questions, 'agreement.questions').forEach((item, i) => {
    const label = `agreement.questions[${i}]`;
    fields(item, ['topic', 'situation', 'risk', 'options'], [], label);
    lines(item, ['topic', 'situation', 'risk'], label);
    need(Array.isArray(item.options) && item.options.length >= 2 && item.options.length <= 26, `${label}.options: 2 to 26 options required`);
    item.options.forEach((option, j) => {
      fields(option, ['text', 'score'], ['recommended'], `${label}.options[${j}]`);
      lines(option, ['text'], `${label}.options[${j}]`);
      need(Number.isInteger(option.score) && option.score >= 0 && option.score <= 10, `${label}.options[${j}].score: integer 0..10`);
      need(option.recommended === undefined || typeof option.recommended === 'boolean', `${label}.options[${j}].recommended: boolean`);
    });
    need(item.options.filter(o => o.recommended).length <= 1, `${label}.options: at most one recommended option`);
  });
  list(a.defaults, 'agreement.defaults').forEach((item, i) => {
    const label = `agreement.defaults[${i}]`;
    fields(item, ['default', 'cost', 'mitigation'], ['covers'], label);
    lines(item, ['default', 'cost', 'mitigation'], label);
    covers(item.covers, label);
  });
  list(a.outcomes, 'agreement.outcomes', 1).forEach((item, i) => {
    const label = `agreement.outcomes[${i}]`;
    fields(item, ['gain', 'check'], ['covers'], label);
    lines(item, ['gain', 'check'], label);
    covers(item.covers, label);
  });
  list(a.nonGoals, 'agreement.nonGoals').forEach((item, i) => need(line(item), `agreement.nonGoals[${i}]: one line of text required`));

  // The page replaces the full listing, so every mandatory requirement must stand behind a row the
  // user reads; a requirement named by no row would be approved unseen.
  const hidden = core.filter(id => !linked.has(id));
  need(hidden.length === 0, `agreement: core requirements shown by no decided/defaults/outcomes row (covers): ${hidden.join(', ')}`);

  const unchecked = list(a.unchecked, 'agreement.unchecked');
  unchecked.forEach((item, i) => { fields(item, ['requirement', 'text'], [], `agreement.unchecked[${i}]`); lines(item, ['text'], `agreement.unchecked[${i}]`); });
  const expected = uncheckedIds(config), named = unchecked.map(u => u.requirement);
  need(named.length === expected.length && expected.every(id => named.includes(id)), `agreement.unchecked: must name exactly the requirements no check covers (${expected.join(', ') || 'none'})`);

  fields(a.approach, ['chosen', 'rejected'], [], 'agreement.approach');
  fields(a.approach.chosen, ['text', 'reason'], [], 'agreement.approach.chosen');
  lines(a.approach.chosen, ['text', 'reason'], 'agreement.approach.chosen');
  list(a.approach.rejected, 'agreement.approach.rejected').forEach((item, i) => {
    fields(item, ['text', 'reason'], [], `agreement.approach.rejected[${i}]`);
    lines(item, ['text', 'reason'], `agreement.approach.rejected[${i}]`);
  });
  fields(a.effort, ['level', 'text'], [], 'agreement.effort');
  need(Object.hasOwn(EFFORT, a.effort.level), 'agreement.effort.level: small, medium or large');
  lines(a.effort, ['text'], 'agreement.effort');
  fields(a.risk, ['level', 'text'], [], 'agreement.risk');
  need(Object.hasOwn(RISK, a.risk.level), 'agreement.risk.level: low, medium or high');
  lines(a.risk, ['text'], 'agreement.risk');
  fields(a.completeness, ['score'], ['reasons'], 'agreement.completeness');
  need(typeof a.completeness.score === 'number' && a.completeness.score >= 0 && a.completeness.score <= 1, 'agreement.completeness.score: number 0..1');
  list(a.completeness.reasons, 'agreement.completeness.reasons').forEach((item, i) => need(line(item), `agreement.completeness.reasons[${i}]: one line of text required`));
}

// The first problem of `config.agreement` as a message, or null. Call after the spec and the checks
// are validated: the agreement is checked against both.
export function agreementProblem(config) {
  try { check(config); return null; } catch (error) { if (error instanceof Problem) return error.message; throw error; }
}

const cell = text => text.replace(/\|/g, '\\|');
const noDot = text => text.replace(/\.\s*$/, '');
const numbers = ns => { const t = ns.map(n => `${n}번`); return t.length === 1 ? t[0] : `${t.slice(0, -1).join(', ')}과 ${t.at(-1)}`; };
function duration(ms) {
  const seconds = Math.ceil(ms / 1000);
  if (seconds < 60) return `${seconds}초`;
  return seconds % 60 ? `${Math.floor(seconds / 60)}분 ${seconds % 60}초` : `${seconds / 60}분`;
}
function shownPath(configFile, cwd) {
  const relative = path.relative(cwd, configFile);
  return (relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative : configFile).replace(/\\/g, '/');
}

// Renders the page of a validated config that has an `agreement`. `ready` is false while an item is
// undecided (a dropped request or an open question): the page then says so and must not be approved.
// `open` holds those item numbers.
export function renderAgreement({ configFile, config, cwd = process.cwd() }) {
  const a = config.agreement, spec = config.spec;
  // One numbering across the sections, so the user can answer with a number alone.
  let last = 0;
  const numbered = items => (items ?? []).map(item => ({ n: ++last, item }));
  const decided = numbered(a.decided), dropped = numbered(a.dropped), questions = numbered(a.questions);
  const defaults = numbered(a.defaults), outcomes = numbered(a.outcomes), nonGoals = numbered(a.nonGoals);
  const open = [...dropped, ...questions].map(x => x.n);
  const total = spec.core.requirements.length + spec.details.length;
  const unchecked = a.unchecked ?? [];
  const checked = total - uncheckedIds(config).length;
  // Nested content sits at the item's content column, which moves with the width of the number.
  const pad = n => ' '.repeat(`${n}. `.length);
  const out = [`# 합의서: ${a.title}`];

  if (open.length) out.push(`> ⚠ **아직 승인할 수 없다.** ${numbers(open)}이 정해지지 않았다.`);
  if (a.urgent) out.push('## 긴급: 계획 밖 문제', `${a.urgent} 이번 계획은 이것을 고치지 않는다. 이번 계획에 넣으려면 \`긴급 포함\`.`);
  out.push('### 의도', a.intent ?? spec.core.intent);

  const guesses = decided.filter(x => x.item.said === null).length;
  const counts = [
    decided.length ? `네가 정한 것 ${decided.length}${guesses ? ` (그중 내 추측 ${guesses})` : ''}` : null,
    dropped.length ? `요청했는데 빠진 것 ${dropped.length}` : null,
    questions.length ? `답이 필요한 것 ${questions.length}` : null,
    defaults.length ? `내가 채운 것 ${defaults.length}` : null,
  ].filter(Boolean);
  const reasons = [...open.map(n => `${n}번 미정`), ...(unchecked.length ? [`확인 못 하는 요구사항 ${unchecked.length}개`] : []), ...(a.completeness.reasons ?? []).map(noDot)];
  out.push('### 요약', [
    ...(counts.length ? [`- ${counts.join(' · ')}`] : []),
    `- 자동 확인: 요구사항 ${total}개 중 ${checked}개`,
    `- 명세 완성도: ${a.completeness.score.toFixed(2)} (기준 ${COMPLETENESS_BAR.toFixed(2)})${reasons.length ? `${BREAK}\n  깎인 이유: ${reasons.join(', ')}.` : ''}`,
  ].join('\n'));

  if (decided.length) out.push('### 네가 정한 것', decided.map(({ n, item }) => [
    `${n}. **${item.topic}** · ${VERDICT[item.verdict]}`,
    `${pad(n)}- 네 말: ${item.said === null ? '기록에 없다. 내 추측이다.' : `"${item.said}"`}`,
    `${pad(n)}- 계획: ${item.plan}`,
  ].join('\n')).join('\n'));
  if (dropped.length) out.push('### 요청했는데 빠진 것', dropped.map(({ n, item }) => [
    `${n}. **${item.topic}** · **미정**`,
    `${pad(n)}- 네 말: "${item.said}"`,
    `${pad(n)}- 계획: ${item.plan}`,
    '',
    `${pad(n)}\`포함\`: ${item.ifInclude}${BREAK}`,
    `${pad(n)}\`보류\`: ${item.ifDefer}`,
  ].join('\n')).join('\n\n'));
  if (questions.length) out.push('### 답이 필요한 것', questions.map(({ n, item }) => [
    `${n}. **${item.topic}** · **미정**`,
    `${pad(n)}- 상황: ${item.situation}`,
    `${pad(n)}- 잘못 고르면: ${item.risk}`,
    '',
    item.options.map((option, i) => `${pad(n)}\`${String.fromCharCode(65 + i)}\` (${option.recommended ? '추천, ' : ''}해결 정도 ${option.score}/10): ${option.text}`).join(`${BREAK}\n`),
  ].join('\n')).join('\n\n'));
  if (defaults.length) out.push('### 내가 채운 것', '답이 없으면 이대로 간다.', [
    '| # | 기본값 | 감수할 점 | 대비책 |', '|---|---|---|---|',
    ...defaults.map(({ n, item }) => `| ${n} | ${cell(item.default)} | ${cell(item.cost)} | ${cell(item.mitigation)} |`),
  ].join('\n'));
  out.push('### 얻는 것과 확인 방법', [
    '| # | 얻는 것 | 확인 방법 |', '|---|---|---|',
    ...outcomes.map(({ n, item }) => `| ${n} | ${cell(item.gain)} | ${cell(item.check)} |`),
  ].join('\n'), `자동 확인 ${config.checks.length}개가 요구사항 ${total}개 중 ${checked}개를 확인한다.${unchecked.length ? ` 확인 못 하는 것: ${unchecked.map(u => noDot(u.text)).join(', ')}.` : ''}`);
  if (nonGoals.length) out.push('### 안 하는 것', nonGoals.map(({ n, item }) => `${n}. ${item}`).join('\n'));

  const rejected = a.approach.rejected ?? [];
  out.push('### 왜 이 방법', [
    `- **고른 방법**: ${a.approach.chosen.text}`, `  - 이유: ${a.approach.chosen.reason}`,
    ...rejected.flatMap((item, i) => [`- **버린 방법${rejected.length > 1 ? ` ${i + 1}` : ''}**: ${item.text}`, `  - 이유: ${item.reason}`]),
  ].join('\n'));
  out.push('### 작업량과 위험', `- **작업량 ${EFFORT[a.effort.level]}**: ${a.effort.text}\n- **위험 ${RISK[a.risk.level]}**: ${a.risk.text}`);

  const candidates = config.candidates.length, rounds = config.budget.rounds;
  out.push('### 승인하면', [
    `- 후보 ${COUNT_WORD[candidates] ? `${COUNT_WORD[candidates]}이` : `${candidates}개가`} 각자 구현한다. ${rounds === 1 ? '1라운드' : `최대 ${rounds}라운드`}, 각각 최대 ${duration(config.budget.jobTimeoutMs)}이다.`,
    `- 자동 확인 ${config.checks.length}개를 돌린 뒤 평가 모델이 판정한다.`,
    '- 원본에는 적용하지 않는다. 결과 요약이 대화로 온다.',
    '- 모델 호출 비용이 든다.',
  ].join('\n'));
  out.push('### 전체 명세', `\`${shownPath(configFile, cwd)}\` (요구사항 ${total}개, 제약 ${spec.core.constraints.length}개, 확인된 사실 ${(spec.core.facts ?? []).length}개)`);

  // The generated example shows how to answer an undecided item: a question first, else a dropped request.
  const generated = questions.length ? `${questions[0].n}번은 A로` : dropped.length ? `${dropped[0].n}번은 포함` : null;
  const examples = [a.example, generated].filter(Boolean).map(text => `- 예: \`${text}\``);
  out.push('### 답하는 법', '틀렸거나 빠진 항목 있어? 고칠 게 있으면 번호와 함께 말해줘. 없으면 `승인`.', ...(examples.length ? [examples.join('\n')] : []));

  return { text: out.join('\n\n'), ready: open.length === 0, open };
}
