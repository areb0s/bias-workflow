# The `agreement` section

`agreement` is a top-level section of the workflow config, next to `spec`. The engine renders it as the page the user reads before a run ("합의서") and answers with `승인` or a correction. The full specification stays in the config file; the page is how the user judges whether the planned change matches what they meant.

The reader made the request but has not read the code. They cannot judge a statement about a function, a variable or a file they have never seen, so every sentence on the page says what changes for them and what they would notice if it were wrong. Identifiers, paths and requirement ids stay in `spec`.

The page is fixed Korean text, so write every field in Korean, in the same plain declarative style as the page ("…한다", "…하지 않는다"). Every text is one line: no line breaks, at most 2000 characters.

## What the engine does and what you write

The engine numbers the items across all sections, counts them, writes the not-ready banner, the run facts (candidates, rounds, time limit, checks) and the path of the config. You write only the sentences. Do not put item numbers of your own into the section headings or counts; inside a sentence you may refer to another item by its number ("1번과 맞지 않는다"), and you must recheck those numbers whenever you add or remove an item.

The section is part of the config file, so the approval token covers it: the user approves exactly the text they were shown.

## Fields

Unknown fields are rejected. Sections with no items are left off the page.

| Field | Shape | Page section |
|---|---|---|
| `title` | text, required | Title: `합의서: <title>` |
| `intent` | text; defaults to `spec.core.intent` | 의도. Set it when `spec.core.intent` is not written in the user's language or terms |
| `urgent` | text | 긴급: 계획 밖 문제. A problem you found that exists now and that this plan does not fix. State the problem only; the engine appends that the plan leaves it and how to include it |
| `decided[]` | `{topic, verdict, said, plan, covers?}` | 네가 정한 것. `verdict` is `"include"` or `"defer"`. `said` is required: the user's words, or `null` |
| `dropped[]` | `{topic, said, plan, ifInclude, ifDefer}` | 요청했는데 빠진 것. Something the user asked for that the plan leaves out. Undecided until the user answers `포함` or `보류` |
| `questions[]` | `{topic, situation, risk, options}` | 답이 필요한 것. `options` holds 2 or more of `{text, score, recommended?}`; `score` is an integer 0..10 for how fully the option solves the situation; at most one option is `recommended` |
| `defaults[]` | `{default, cost, mitigation, covers?}` | 내가 채운 것. A choice you made that the user did not speak to |
| `outcomes[]` | `{gain, check, covers?}`, at least one | 얻는 것과 확인 방법 |
| `unchecked[]` | `{requirement, text}` | Listed under the outcomes table. One entry per requirement that no check covers, and no others |
| `nonGoals[]` | text | 안 하는 것 |
| `approach` | `{chosen: {text, reason}, rejected: [{text, reason}]}`, required | 왜 이 방법. `rejected` may be empty |
| `effort` | `{level, text}`, required | 작업량. `level` is `small`, `medium` or `large` |
| `risk` | `{level, text}`, required | 위험. `level` is `low`, `medium` or `high` |
| `completeness` | `{score, reasons?}`, required | 명세 완성도. `score` is 0..1 |
| `example` | text without backticks | 답하는 법: one example correction in the user's voice, for this task |

## Rules the engine checks

- **Every mandatory requirement is shown.** Each id in `spec.core.requirements` must appear in the `covers` of at least one `decided`, `defaults` or `outcomes` row. The page replaces the full listing, so a requirement behind no row would be approved unseen. `covers` may also name detail ids; it never names an id the spec does not have.
- **`unchecked` matches the checks.** It names exactly the requirements that no check's `covers` includes.
- **Undecided items block approval.** While `dropped` or `questions` has an item, the page shows the banner and `run` returns no approval token. When the user answers, move the item: an included request or an answered question becomes a `decided` row (with the answer as `said`) and the spec changes with it; a deferred request becomes a `decided` row with `verdict: "defer"`.

## Writing rules

- **`said` is the user's words, verbatim.** Copy them from the conversation as typed, typos included, in the language they used. Do not translate, tidy or merge two messages. If the user never said it, `said` is `null` and the page marks the row as your guess. This row is how the user checks that you heard them, and a paraphrase hides the mishearing it is meant to expose.
- **A topic reads correctly with only the verdict next to it.** The page prints `**<topic>** · 포함` or `· 보류`. "지울 때 확인 창 없애기 · 포함" is clear; "확인 창 · 포함" could mean adding one. For a question, the topic is the question itself.
- **`plan` says what will be true afterwards**, in the user's terms, not how the code gets there.
- **`decided` is for what the user decided.** A choice of yours goes to `defaults` with what it costs and what softens that cost. If you are unsure whether the user decided it, it is yours.
- **`dropped`: `ifInclude` and `ifDefer` are whole sentences** saying what each answer leads to, including what it does to the amount of work.
- **`questions`: `situation` says when the problem arises, `risk` what the user would see after a wrong choice.** Each option's `text` gives the choice and then what it gains and what it costs. Ask only what the code and the conversation cannot answer.
- **`outcomes`: `gain` is something the user can do or see afterwards; `check` is an observation they could make themselves** ("지운 메모의 제목으로 검색하면 결과가 0개다"), not the name of a test.
- **`approach`** gives the method in one sentence a non-reader of the code can follow, and for each rejected method the reason it loses. List only methods you actually weighed.
- **`effort.text` and `risk.text`** say where the work lands and what could go wrong, concretely. If the risk is covered by a requirement, say so.
- **`completeness.score`** is your estimate of how fully the spec pins down the result. The engine already lists undecided items and unchecked requirements as reasons; `reasons` holds only what else lowers it. The score is shown next to a bar of 0.90 and gates nothing.

## Example

```json
"agreement": {
  "title": "지운 메모 되살리기 (휴지통)",
  "intent": "실수로 지운 메모를 30일 안에는 되살릴 수 있게 한다.",
  "decided": [
    { "topic": "되살리기", "verdict": "include", "said": "실수로 지운 거 되살릴 수 있으면 좋겠어", "plan": "지운 메모는 휴지통에 들어가고, 거기서 되살린다.", "covers": ["restore"] },
    { "topic": "기기 간 동기화", "verdict": "defer", "said": "휴대폰 동기화는 나중에 하자", "plan": "이번에 하지 않는다." },
    { "topic": "지울 때 확인 창 없애기", "verdict": "include", "said": null, "plan": "지울 때 묻는 창을 없앤다. 휴지통이 있으니 매번 묻지 않는다.", "covers": ["no-confirm"] }
  ],
  "dropped": [
    { "topic": "폴더째 되살리기", "said": "폴더째 지운 것도 한번에 되살리고 싶어", "plan": "메모를 하나씩만 되살린다.", "ifInclude": "이번에 같이 한다. 작업량이 중간에서 큼으로 늘어난다.", "ifDefer": "이번엔 하지 않는다." }
  ],
  "questions": [
    { "topic": "원래 폴더가 사라진 메모를 되살리면 어디에 두나", "situation": "메모를 지운 뒤 그 폴더까지 지웠다면, 되살린 메모가 돌아갈 곳이 없다.", "risk": "되살린 메모를 못 찾아서 없어진 줄 안다.", "options": [
      { "text": "같은 이름의 폴더를 다시 만든다. 메모가 원래 자리로 돌아가지만, 지웠던 폴더가 다시 생긴다.", "score": 9, "recommended": true },
      { "text": "\"되살린 메모\" 폴더에 모은다. 폴더가 멋대로 생기지 않지만, 직접 다시 정리해야 한다.", "score": 7 }
    ] }
  ],
  "defaults": [
    { "default": "휴지통 안의 메모는 읽기만 된다", "cost": "고치려면 먼저 되살려야 한다", "mitigation": "메모 화면에 되살리기 버튼을 둔다", "covers": ["trash-read-only"] }
  ],
  "outcomes": [
    { "gain": "지운 메모를 휴지통에서 보고 되살린다", "check": "메모를 지우면 휴지통에 보이고, 되살리면 원래 폴더에 다시 보인다", "covers": ["restore"] }
  ],
  "unchecked": [
    { "requirement": "backup-before-migration", "text": "저장 방식을 바꾸기 전 자동 백업" }
  ],
  "nonGoals": ["완전히 지운 메모는 되살리지 못한다. 30일이 지났거나 비우기를 한 경우다."],
  "approach": {
    "chosen": { "text": "지울 때 실제로 지우지 않고 \"지움\" 표시와 지운 날짜만 붙인다.", "reason": "되살릴 때 표시만 떼면 되어서 내용, 첨부, 폴더 정보가 그대로 남는다." },
    "rejected": [
      { "text": "휴지통용 저장소로 메모를 옮긴다.", "reason": "옮기는 도중 앱이 꺼지면 메모가 양쪽 모두에 없을 수 있다." }
    ]
  },
  "effort": { "level": "medium", "text": "화면 2개(휴지통, 메모 목록), 저장 방식 1곳, 검색 1곳을 고친다." },
  "risk": { "level": "medium", "text": "기존 메모 전부에 \"지움\" 표시 칸을 추가해야 한다. 실패하면 기존 메모가 안 보일 수 있어서, 바꾸기 전 자동 백업을 요구사항에 넣었다." },
  "completeness": { "score": 0.78 },
  "example": "2번은 14일로 해줘"
}
```
