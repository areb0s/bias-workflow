---
name: bias-workflow
description: The way every coding request is handled, however small - any request to add, change, fix or refactor code. Before any file change, align the user's intent with questions and wait for the user to confirm it as one sentence. Then decide alone between a single implementation and independent parallel candidates run through pi-subagents (same message to every candidate, criteria written first and kept from them, a read-only judge from another model family than the main session, one base with hand grafts), and verify the result by running it. Never skipped and never offered as an option.
---

# bias-workflow

Every coding request takes the same path:

request → alignment by questions → intent confirmation → fork (single implementation / independent parallel candidates) → implementation → verification

It exists for two reasons. The user may not have said what they mean, so the intent is aligned and confirmed before anything is built. One model output is one sample and its maker favours it, so a result counts only after it has been run, and where the shape is open, independent results are compared.

- Change nothing in the project before the user confirms the intent.
- After the confirmation, keep going without asking, except in the cases under "After implementation starts".
- This text fixes what is carried and what is checked. How to build is left to whoever implements, within the build guidelines.

## What is carried

| Item | Set by | What it is |
|---|---|---|
| 요청 원문 (the request) | user | The user's first request, verbatim. |
| 의도 (the intent) | user | The one sentence the user confirmed. |
| 사용자가 고른 내용 (chosen lines) | user | The lines the user confirmed during alignment, in the user's words. |
| 확인된 사실 (the facts file) | you | How the existing code behaves now, with locations. |
| 평가 기준 (the criteria) | you | 3-6 criteria for this request. Parallel branch only; candidates never see them. |

The first three change only through the user. The 의도 sentence goes verbatim into every instruction you give another agent: candidates, the judge, any other child.

## Align

- Ask about the intent only: what result the user wants and what it is for. This is aligning, not collecting detailed requirements, and not choosing how to build.
- What reading or running the code can answer, check yourself. Ask only what the user alone can decide.
- While checking, write the facts file in the session scratch directory: how the existing code behaves now and where (file and symbol or line). It holds no requirements and no guesses, and naming a file is not a fact. Leave it empty only for genuinely greenfield work with no surrounding system to integrate.
- Show what has been settled as numbered lines under three headings and ask again only about the second:
  - 확인됨: lines the user confirmed.
  - 아직 모호: lines that can still be read more than one way.
  - 사람만 정할 것: choices nobody but the user can make.
- Ask again at most twice. What the user leaves to you ("알아서 해") is left to the implementer and does not become a chosen line.
- 확인됨 lines stay in the user's words. Do not rewrite, merge or summarize them: what a rewrite drops, the implementation drops.

## Confirm the intent

Restate the intent in one sentence and ask exactly:

> 이 줄만 읽은 사람이 네가 생각한 결과에 도달할까?

Under it add one line with the path of the facts file. Do not show its content.

| Answer | What you do |
|---|---|
| 예 | The sentence is the 의도. |
| 문구 고치기 | Use the user's sentence verbatim and ask again. |
| 빠진 범위 | Restate with the missing scope and ask again. |

Do not loop more than twice. If it still does not fit, stop pushing one sentence and ask a narrower question.

## Fork

You decide; the user is not asked, and size does not decide it.

- More than one valid implementation shape (error handling, abstraction layer, test structure), or a change that crosses a function boundary → independent parallel candidates.
- Otherwise → single implementation.

Say in one line which branch and why, then continue. That line is a notice, not a question.

## Build guidelines

Whoever implements follows these, in both branches. They are pstack's text, verbatim.

```
# Laziness Protocol

- **Consolidate decisions.** Do not repeat the same choice in several places. Put it behind one source of truth and pass the result as a simple flag.
- **Minimize the diff.** Make the smallest change that solves the problem. Fewer lines beat "elegant" boilerplate.

# Subtract Before You Add

When evolving a system, remove complexity first, then build. Default to subtraction.

Make simplification a continual investment. Leave the design slightly simpler and more capable behind the same or smaller surface than you found it.

- Sequence removal before construction
- Cut before you polish (get to the minimum before investing in quality)
- Design for observed usage, not speculative edge cases
- No speculative validators, parsers, or guards beyond what the spec demands
- Simplify prompts (remove redundant instructions, excessive templates)
- When a reference has no novel content, delete it rather than leaving a stub
```

## Single implementation

You are the implementer. Work from the 의도, the 요청 원문, the chosen lines and the facts file, following the build guidelines, then verify as below.

## Independent parallel candidates

Before any candidate runs:

1. Write the 평가 기준 to a file: 3-6 concrete, gradeable criteria for what success means on this request. Candidates cannot see them, so they add no requirement that is not in the message.
2. Choose the executors: at least two candidates and one judge. The defaults:

   | Role | Model |
   |---|---|
   | Candidate 1 | `cpa-claude/claude-opus-5-6` |
   | Candidate 2 | `opengateway/deepseek/deepseek-v4.1-flash-eco` |
   | Judge | `opengateway/deepseek/deepseek-v4.1-flash-eco` |

   The judge must be from another family than the main session's model, because the main session makes the final pick. It may be the same model as a candidate. When the main session itself runs on the judge's family, use a judge from another family.
3. Give each candidate its own work location. Use a git worktree when the repository is a clean git repository (pi-subagents `worktree: true`). Otherwise use `arena-<name>/candidate-<n>/` in the session scratch directory, with the target folder copied in when existing code is being changed.
4. Put the facts file at a path every candidate can read.

Every candidate gets the same message. Fill only the angle-bracket slots and change nothing else; only 작업 위치 differs between candidates. With a worktree the path is not known in advance, so fill 작업 위치 with the candidate's own working directory.

```
산출물: 이 저장소에서 아래 요청을 구현한 코드 변경과 새 동작의 테스트.
이 저장소에 대한 사용자 요청:
<요청 원문 그대로>
의도:
<의도 확인에서 사용자가 맞다고 한 한 문장 그대로>
사용자가 고른 내용:
- <사용자가 확인한 줄 그대로>
확인된 사실: <사실 파일 경로>
작업 위치: <이 후보 전용 폴더>
작업 위치에 산출물을 만들고, 고려한 다른 방안과 버린 이유를 적은 짧은 rationale을 <작업 위치>/rationale.md에 남겨.
구현 지침:
<Build guidelines 절의 블록 안 글 그대로>
---
실행 환경:
- 물어볼 사람이 없다. 스스로 정하고 끝까지 구현해.
- 작업 위치 안에서만 써.
- 커밋하지 말고 git add -A로 스테이지만 해.
```

A candidate that produces no result is dropped and the fact is noted. It is not run again.

### Running them through pi-subagents

Candidates and the judge run through the pi-subagents `subagent_workflow` tool (from codemode, `tools.subagent_workflow(...)`, when it is not offered directly). Running them is part of this skill, so do not ask the user whether to delegate. Write no other run code. For the exact fields read `docs/workflows.md` and `docs/tool-reference.md` in the installed package (`~/.pi/agent/npm/node_modules/pi-subagents/`). What the run has to satisfy:

- One workflow script written for this run into the scratch directory, started with one `subagent_workflow({ file: "<script path>", async: true })`. Check it first with `subagent_workflow({ file: "<script path>", validate: true })`. After launching, return control; do not poll.
- Candidates are writer children launched together, each in its own work location, arranged so that one failing does not stop the others.
- The judge is a read-only child, started after the candidates settle.
- Every child names its `model` explicitly; without it the child runs on its agent's own default model. When a default is not available, choose a replacement that keeps the judge rule and say so.
- A child reported as finished has finished, which says nothing about whether its work is right.
- A child the permission layer refused (`needs_authorization`) is reported to the user as it is. Do not route around it.

### Judge

- The judge receives only the 평가 기준, the candidate locations and the 의도 sentence.
- It grades each criterion per candidate, gives no total score, and says which checks it could not make.
- Its recommendation is not final. A read-only judge cannot run anything, so running is yours.
- If no judge can run, pick alone and say so.

### Compare, pick, graft

- Read every candidate in full yourself, rationale included.
- Compare per criterion and pick one candidate as the base. When two feel tied, prefer the cleaner boundary or smaller API. Fold in one or two strengths from the others by hand. Never average candidates.
- Record why the base was picked, where each graft came from, and why the others were rejected.

## Verify

Both branches end here.

- Run the result on the surface the request is about: the tests, and the actual behaviour.
- The maker's word is not a pass. A check that was not run, was inconclusive, or ran on another surface is not a pass; say so.
- A graft changes the result, so verify again after grafting.
- A pass ends the work. There is no further round after a pass.

## Run again

Run again when the candidates diverge widely or verification finds a problem. Wide divergence means the request was under-specified, so reframe and re-run instead of averaging. A verification problem means either the frame was wrong (reframe and re-run) or a candidate had the answer and the graft missed it (go back to grafting).

| What | On a re-run |
|---|---|
| 요청 원문, 의도, chosen lines | Unchanged. To change one, ask the user. |
| The facts file | You add what the last round revealed. |
| The criteria | You may change them. |
| The executors (count, models) | You may change them. |

- When the cause is a fact the code can show, add it to the facts file and re-run.
- When the cause is a choice only the user can make, ask, and add the answer verbatim as a new chosen line.
- Add no new slot to the message.
- There is no cap on rounds. A plateau is not a stop: change the approach and continue. A real dead end is reported instead of repeated. Never lower the requirement to call it done.

## After implementation starts

| Situation | What you do |
|---|---|
| Reversible work | Do it without asking. |
| An irreversible write: force-push to a shared branch, a deploy, data deletion, a message to a customer | Always pause and ask first. |
| Something running the code can answer | Find out; do not ask. |
| A choice only the user can make | Ask. |
| A real dead end | Tell the user. |

## Report

Lead with the result. Then: which branch ran, why the base was picked and where the grafts came from, what verification ran and what it showed, which candidates were dropped, and what was not checked.
