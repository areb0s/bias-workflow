import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { validateConfig } from '../src/contracts.mjs';
import { agreementProblem, renderAgreement } from '../src/agreement.mjs';

const template = JSON.parse(await readFile(new URL('../examples/local-demo/workflow.json', import.meta.url), 'utf8'));
// The fixed page the user approved as the format. A checkout may hold it with CRLF line endings.
const sample = (await readFile(new URL('./fixtures/agreement-sample.md', import.meta.url), 'utf8')).replace(/\r\n/g, '\n').replace(/\n$/, '');
const cwd = path.resolve('/work');

// The smallest agreement the demo config accepts: nothing undecided, so it is ready to approve.
function minimal(extra = {}) {
  return {
    title: '중복 제거를 더 빠르게',
    outcomes: [{ gain: '같은 결과를 더 적은 일로 얻는다', check: '같은 입력에 같은 결과가 나오고, 읽는 횟수가 줄어든다', covers: ['unique-order', 'input-preserved'] }],
    approach: { chosen: { text: '이미 본 값을 따로 기억해 둔다.', reason: '값마다 처음부터 다시 훑지 않아도 된다.' }, rejected: [] },
    effort: { level: 'small', text: '함수 하나를 고친다.' },
    risk: { level: 'low', text: '결과가 달라지면 자동 확인이 잡는다.' },
    completeness: { score: 0.95 },
    ...extra,
  };
}
function demo(extra) { const config = structuredClone(template); config.agreement = minimal(extra); return config; }
const render = (config, configFile = path.join(cwd, 'examples', 'local-demo', 'workflow.json')) => renderAgreement({ configFile, config: validateConfig(config), cwd });
const dropped = topic => ({ topic, said: '이것도 해줘', plan: '하지 않는다.', ifInclude: '이번에 같이 한다.', ifDefer: '이번엔 하지 않는다.' });
const question = topic => ({ topic, situation: '상황이다.', risk: '잘못된다.', options: [{ text: '첫째로 한다.', score: 8, recommended: true }, { text: '둘째로 한다.', score: 5 }] });

// The task of the fixed sample: a trash for a notes app. Nine requirements, one of them without a check.
function noteTrash() {
  const config = structuredClone(template);
  const check = (id, covers, metrics = []) => ({ id, command: ['node', '{configDir}/verify.mjs'], covers, metrics, verifierFiles: ['./verify.mjs'] });
  config.spec.core.intent = 'Deleted notes can be restored for 30 days.';
  config.spec.core.constraints = ['c1', 'c2', 'c3', 'c4'];
  config.spec.core.requirements = ['restore', 'retention', 'empty-trash', 'search-excludes', 'no-confirm', 'trash-read-only', 'purge-on-open', 'attachments-kept'].map(id => ({ id, text: `Requirement ${id}.` }));
  config.spec.core.facts = Array.from({ length: 7 }, (_, i) => ({ statement: `Fact ${i + 1}.`, evidence: ['unique.mjs:1'] }));
  config.spec.details = [{ id: 'backup-before-migration', text: 'Back up before the storage format changes.' }];
  config.checks = [
    check('behavior', ['restore', 'no-confirm', 'trash-read-only'], ['arrayReads']),
    check('retention', ['retention', 'purge-on-open']),
    check('empty', ['empty-trash', 'attachments-kept']),
    check('search', ['search-excludes']),
  ];
  config.budget.jobTimeoutMs = 2400000;
  config.agreement = {
    title: '지운 메모 되살리기 (휴지통)',
    intent: '실수로 지운 메모를 30일 안에는 되살릴 수 있게 한다.',
    urgent: '지금도 메모를 지우면 첨부 사진 파일이 지워지지 않고 남는다.',
    decided: [
      { topic: '되살리기', verdict: 'include', said: '실수로 지운 거 되살릴 수 있으면 좋겠어', plan: '지운 메모는 휴지통에 들어가고, 거기서 되살린다.', covers: ['restore'] },
      { topic: '보관 기간', verdict: 'include', said: '30일 정도면 충분할거같아', plan: '지운 지 30일이 지나면 완전히 지운다.', covers: ['retention'] },
      { topic: '비우기', verdict: 'include', said: '휴지통 비우기 버튼도 있어야지', plan: '한 번 더 물은 뒤 휴지통 전체를 완전히 지운다.', covers: ['empty-trash'] },
      { topic: '검색', verdict: 'include', said: '지운 메모는 검색에 안나왔으면 해', plan: '휴지통의 메모는 검색 결과에서 뺀다.', covers: ['search-excludes'] },
      { topic: '기기 간 동기화', verdict: 'defer', said: '휴대폰 동기화는 나중에 하자', plan: '이번에 하지 않는다.' },
      { topic: '지울 때 확인 창 없애기', verdict: 'include', said: null, plan: '지울 때 묻는 창을 없앤다. 휴지통이 있으니 매번 묻지 않는다.', covers: ['no-confirm'] },
    ],
    dropped: [
      { topic: '폴더째 되살리기', said: '폴더째 지운 것도 한번에 되살리고 싶어', plan: '메모를 하나씩만 되살린다.', ifInclude: '이번에 같이 한다. 작업량이 중간에서 큼으로 늘어난다.', ifDefer: '이번엔 하지 않는다.' },
    ],
    questions: [
      { topic: '원래 폴더가 사라진 메모를 되살리면 어디에 두나', situation: '메모를 지운 뒤 그 폴더까지 지웠다면, 되살린 메모가 돌아갈 곳이 없다.', risk: '되살린 메모를 못 찾아서 없어진 줄 안다.', options: [
        { text: '같은 이름의 폴더를 다시 만든다. 메모가 원래 자리로 돌아가지만, 지웠던 폴더가 다시 생긴다.', score: 9, recommended: true },
        { text: '"되살린 메모" 폴더에 모은다. 폴더가 멋대로 생기지 않지만, 직접 다시 정리해야 한다.', score: 7 },
      ] },
    ],
    defaults: [
      { default: '휴지통 안의 메모는 읽기만 된다', cost: '고치려면 먼저 되살려야 한다', mitigation: '메모 화면에 되살리기 버튼을 둔다', covers: ['trash-read-only'] },
      { default: '30일 지난 메모는 앱을 열 때 지운다', cost: '앱을 오래 안 열면 30일 넘게 남는다', mitigation: '다음에 열 때 밀린 것을 한꺼번에 지운다', covers: ['purge-on-open'] },
      { default: '첨부 사진도 휴지통에 같이 보관한다', cost: '저장 공간을 최대 30일치 더 쓴다', mitigation: '휴지통 화면에 차지하는 용량을 보여준다', covers: ['attachments-kept'] },
    ],
    outcomes: [
      { gain: '지운 메모를 휴지통에서 보고 되살린다', check: '메모를 지우면 휴지통에 보이고, 되살리면 원래 폴더에 다시 보인다', covers: ['restore'] },
      { gain: '30일 지난 메모는 알아서 사라진다', check: '지운 날짜가 31일 전인 메모가 앱을 열면 휴지통에서 사라진다', covers: ['retention'] },
      { gain: '휴지통을 한 번에 비운다', check: '비우기를 누르면 한 번 더 묻고, 확인하면 휴지통이 빈다', covers: ['empty-trash'] },
      { gain: '지운 메모가 검색에 안 나온다', check: '지운 메모의 제목으로 검색하면 결과가 0개다', covers: ['search-excludes'] },
    ],
    unchecked: [{ requirement: 'backup-before-migration', text: '저장 방식을 바꾸기 전 자동 백업' }],
    nonGoals: [
      '완전히 지운 메모는 되살리지 못한다. 30일이 지났거나 비우기를 한 경우다.',
      '휴지통 내용을 백업하거나 내보내지 않는다.',
      '휴지통 안에서 정렬이나 필터를 쓸 수 없다. 지운 날짜 순으로만 보인다.',
    ],
    approach: {
      chosen: { text: '지울 때 실제로 지우지 않고 "지움" 표시와 지운 날짜만 붙인다.', reason: '되살릴 때 표시만 떼면 되어서 내용, 첨부, 폴더 정보가 그대로 남는다.' },
      rejected: [
        { text: '휴지통용 저장소로 메모를 옮긴다.', reason: '옮기는 도중 앱이 꺼지면 메모가 양쪽 모두에 없을 수 있다.' },
        { text: '지운 직후 몇 초 동안만 "되돌리기" 버튼을 보여준다.', reason: '나중에 알아챈 실수는 못 살린다. 1번과 맞지 않는다.' },
      ],
    },
    effort: { level: 'medium', text: '화면 2개(휴지통, 메모 목록), 저장 방식 1곳, 검색 1곳을 고친다.' },
    risk: { level: 'medium', text: '기존 메모 전부에 "지움" 표시 칸을 추가해야 한다. 실패하면 기존 메모가 안 보일 수 있어서, 바꾸기 전 자동 백업을 요구사항에 넣었다.' },
    completeness: { score: 0.78 },
    example: '2번은 14일로 해줘',
  };
  return config;
}

test('the fixed sample page is reproduced exactly, and its undecided items block approval', () => {
  const page = render(noteTrash(), path.join(cwd, 'bias-workflow-runs', 'note-trash', 'config.json'));
  assert.equal(page.text, sample);
  assert.equal(page.ready, false);
  assert.deepEqual(page.open, [7, 8]);
});

test('an agreement with nothing undecided is ready and leaves the empty sections off the page', () => {
  const page = render(demo());
  assert.equal(page.ready, true);
  assert.deepEqual(page.open, []);
  assert.equal(page.text, [
    '# 합의서: 중복 제거를 더 빠르게',
    '### 의도',
    template.spec.core.intent,
    '### 요약',
    '- 자동 확인: 요구사항 2개 중 2개\n- 명세 완성도: 0.95 (기준 0.90)',
    '### 얻는 것과 확인 방법',
    '| # | 얻는 것 | 확인 방법 |\n|---|---|---|\n| 1 | 같은 결과를 더 적은 일로 얻는다 | 같은 입력에 같은 결과가 나오고, 읽는 횟수가 줄어든다 |',
    '자동 확인 1개가 요구사항 2개 중 2개를 확인한다.',
    '### 왜 이 방법',
    '- **고른 방법**: 이미 본 값을 따로 기억해 둔다.\n  - 이유: 값마다 처음부터 다시 훑지 않아도 된다.',
    '### 작업량과 위험',
    '- **작업량 작음**: 함수 하나를 고친다.\n- **위험 낮음**: 결과가 달라지면 자동 확인이 잡는다.',
    '### 승인하면',
    '- 후보 둘이 각자 구현한다. 1라운드, 각각 최대 15초이다.\n- 자동 확인 1개를 돌린 뒤 평가 모델이 판정한다.\n- 원본에는 적용하지 않는다. 결과 요약이 대화로 온다.\n- 모델 호출 비용이 든다.',
    '### 전체 명세',
    '`examples/local-demo/workflow.json` (요구사항 2개, 제약 2개, 확인된 사실 1개)',
    '### 답하는 법',
    '틀렸거나 빠진 항목 있어? 고칠 게 있으면 번호와 함께 말해줘. 없으면 `승인`.',
  ].join('\n\n'));
});

test('the banner and the generated example follow the undecided items', () => {
  const one = render(demo({ dropped: [dropped('하나')] }));
  assert.deepEqual([one.ready, one.open], [false, [1]]);
  assert.match(one.text, /^> ⚠ \*\*아직 승인할 수 없다\.\*\* 1번이 정해지지 않았다\.$/m);
  assert.match(one.text, /^- 요청했는데 빠진 것 1\n/m);
  assert.match(one.text, /깎인 이유: 1번 미정\.$/m);
  assert.ok(one.text.endsWith('없으면 `승인`.\n\n- 예: `1번은 포함`'));

  const three = render(demo({ dropped: [dropped('하나')], questions: [question('둘'), question('셋')], example: '3번은 B로 해줘' }));
  assert.deepEqual(three.open, [1, 2, 3]);
  assert.match(three.text, /1번, 2번과 3번이 정해지지 않았다\./);
  assert.match(three.text, /^3\. \*\*셋\*\* · \*\*미정\*\*$/m);
  assert.match(three.text, /^ {3}`A` \(추천, 해결 정도 8\/10\): 첫째로 한다\. {2}\n {3}`B` \(해결 정도 5\/10\): 둘째로 한다\.$/m);
  // The outcomes row is numbered after the three undecided items.
  assert.match(three.text, /^\| 4 \| 같은 결과를/m);
  assert.ok(three.text.endsWith('- 예: `3번은 B로 해줘`\n- 예: `2번은 A로`'));

  // A problem outside the plan is shown, and does not by itself block approval.
  const urgent = render(demo({ urgent: '지금도 빈 입력에서 멈춘다.' }));
  assert.equal(urgent.ready, true);
  assert.match(urgent.text, /^## 긴급: 계획 밖 문제\n\n지금도 빈 입력에서 멈춘다\. 이번 계획은 이것을 고치지 않는다\. 이번 계획에 넣으려면 `긴급 포함`\.$/m);
});

test('wording follows the counts: rejected methods, rounds, time limit, candidates, reasons', () => {
  const config = demo({ approach: { chosen: { text: '고른다.', reason: '낫다.' }, rejected: [{ text: '버린다.', reason: '못하다.' }] }, completeness: { score: 0.5, reasons: ['입력 크기를 모른다.', '측정이 한 종류뿐이다'] } });
  config.budget.rounds = 2; config.budget.jobTimeoutMs = 90000;
  config.candidates.push({ ...structuredClone(config.candidates[0]), id: 'third-candidate' });
  const { text } = render(config);
  assert.match(text, /^- \*\*버린 방법\*\*: 버린다\.\n {2}- 이유: 못하다\.$/m);
  assert.match(text, /^- 후보 셋이 각자 구현한다\. 최대 2라운드, 각각 최대 1분 30초이다\.$/m);
  assert.match(text, /^- 명세 완성도: 0\.50 \(기준 0\.90\) {2}\n {2}깎인 이유: 입력 크기를 모른다, 측정이 한 종류뿐이다\.$/m);
});

test('nested lines follow the width of the item number, and table cells keep their columns', () => {
  const decided = Array.from({ length: 10 }, (_, i) => ({ topic: `주제 ${i + 1}`, verdict: i === 9 ? 'defer' : 'include', said: i === 0 ? null : '그렇게 해줘', plan: '그렇게 한다.' }));
  const { text } = render(demo({ decided, defaults: [{ default: 'A|B 중 A', cost: '없다', mitigation: '없다' }] }));
  assert.match(text, /^- 네가 정한 것 10 \(그중 내 추측 1\) · 내가 채운 것 1$/m);
  assert.match(text, /^9\. \*\*주제 9\*\* · 포함\n {3}- 네 말: "그렇게 해줘"\n {3}- 계획: 그렇게 한다\.\n10\. \*\*주제 10\*\* · \*\*보류\*\*\n {4}- 네 말: "그렇게 해줘"\n {4}- 계획: 그렇게 한다\.$/m);
  assert.ok(text.includes('| 11 | A\\|B 중 A | 없다 | 없다 |'));
});

test('a config outside the working directory is shown by its absolute path', () => {
  const outside = path.resolve('/elsewhere/config.json');
  assert.ok(render(demo(), outside).text.includes(`\`${outside.replace(/\\/g, '/')}\` (요구사항 2개`));
});

test('an agreement is rejected when it misstates the spec or breaks the page', () => {
  assert.equal(agreementProblem(demo()), null);
  const cases = [
    [a => { a.extra = 1; }, /^agreement: unknown field extra$/],
    [a => { delete a.risk; }, /^agreement: missing risk$/],
    [a => { a.outcomes = []; }, /agreement\.outcomes: array with at least 1 item required/],
    [a => { a.outcomes[0].covers = ['unique-order']; }, /shown by no decided\/defaults\/outcomes row \(covers\): input-preserved$/],
    [a => { a.outcomes[0].covers.push('nope'); }, /outcomes\[0\]\.covers: must name requirement ids of this spec, each once/],
    [a => { a.outcomes[0].covers.push('unique-order'); }, /covers: must name requirement ids of this spec, each once/],
    [a => { a.unchecked = [{ requirement: 'unique-order', text: '순서' }]; }, /agreement\.unchecked: must name exactly the requirements no check covers \(none\)/],
    [(a, c) => { c.spec.details = [{ id: 'extra-detail', text: 'A detail without a check' }]; }, /agreement\.unchecked: must name exactly the requirements no check covers \(extra-detail\)/],
    [a => { a.questions = [question('하나')]; a.questions[0].options.pop(); }, /options: 2 to 26 options required/],
    [a => { a.questions = [question('하나')]; a.questions[0].options[1].recommended = true; }, /options: at most one recommended option/],
    [a => { a.questions = [question('하나')]; a.questions[0].options[0].score = 11; }, /score: integer 0\.\.10/],
    [a => { a.decided = [{ topic: '주제', verdict: 'yes', said: null, plan: '한다.' }]; }, /verdict: include or defer/],
    [a => { a.decided = [{ topic: '주제', verdict: 'include', plan: '한다.' }]; }, /agreement\.decided\[0\]: missing said/],
    [a => { a.dropped = [{ ...dropped('하나'), said: null }]; }, /dropped\[0\]\.said: one line of text required/],
    [a => { a.effort.text = '첫 줄\n둘째 줄'; }, /agreement\.effort\.text: one line of text required/],
    [a => { a.effort.level = 'huge'; }, /effort\.level: small, medium or large/],
    [a => { a.completeness.score = 1.2; }, /completeness\.score: number 0\.\.1/],
    [a => { a.example = '`2번`은 빼줘'; }, /agreement\.example: no backticks/],
  ];
  for (const [mutate, message] of cases) {
    const config = demo(); mutate(config.agreement, config);
    assert.throws(() => validateConfig(config), error => error.code === 'invalid_agreement' && message.test(error.message), `accepted or misreported: ${mutate}`);
  }
});

test('the shipped Pi example carries an agreement that is ready to approve', async () => {
  const file = new URL('../examples/pi-workflow.json', import.meta.url);
  const config = validateConfig(JSON.parse(await readFile(file, 'utf8')));
  assert.equal(agreementProblem(config), null);
  const page = renderAgreement({ configFile: path.join(cwd, 'examples', 'pi-workflow.json'), config, cwd });
  assert.equal(page.ready, true);
  assert.ok(page.text.startsWith(`# 합의서: ${config.agreement.title}\n\n### 의도\n\n`));
  assert.ok(page.text.includes('`examples/pi-workflow.json` (요구사항 '));
});
