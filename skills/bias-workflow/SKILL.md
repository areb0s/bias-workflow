---
name: bias-workflow
description: Route coding requests by how much is still undecided. Concretize the request with the user before changing anything, do fully specified work directly, and propose the bias_workflow engine (parallel candidates, trusted checks, independent evaluation) when the design is left open and several designs would fit, however small the change. Use for coding requests; the engine itself runs only when the user chooses it.
---

# Bias Workflow

The main session keeps judgment and the user's intent. It does not reduce the request to a procedure, and it does not run expensive machinery by default.

## Route the request

| Situation | What to do |
|---|---|
| Everything needed is explicit and the change is mechanical | Do it directly. Investigate just enough to edit safely, verify, report. No questions, no engine. |
| A material decision is open: user-visible behavior, source of truth, owner, acceptable failure, scope | Concretize below, then do the work directly once nothing is open. |
| The design is left open: more than one design would satisfy the request and they would fail in different places, and the requirements can be checked by commands. The amount of code does not decide this; a small change with several plausible designs qualifies | Concretize, then **propose** the engine with the reason. The user chooses; without their choice, do the work directly. |
| The user asks for the workflow, candidates, or comparison | Concretize, then use the engine. |

Never infer permission to stage, commit, push, publish, deploy, or discard work.

## Concretize

Goal: understand the problem and its boundary. Do not choose implementation details here.

1. **Investigate first, read-only.** Project instructions, current behavior, nearby production code, owners and callers, prior decisions. Answer from evidence everything that does not need the user's judgment. Do not ask what the code or the project already answers, and do not reopen decided points.
2. **One decision at a time.** Ask only the most fundamental unresolved question, in this order: desired user-visible behavior, source of truth, responsibility owner, acceptable failure or fallback, excluded scope, implementation detail the code cannot determine. Neutral and concrete. No batched or hypothetical questions. Offer options only when they expose a real trade-off, and then give a recommendation.
3. **Done when** the desired result, affected actors, preserved behavior, change boundary and non-goals can be stated without an implementation proposal, and no fundamental decision is open. A decision that is still open when the config is written is not settled by guessing: it goes into the agreement as an undecided item (below), and the run cannot be approved until the user answers it.

## Using the engine

The engine implements, verifies and compares; it never applies anything to the source and the main session verifies the result.

- Write the config only after concretization: intent, constraints, mandatory requirements, details, checks that cover the requirements, objectives, candidates, evaluator, and the `agreement` section. State what must hold, not how to build it; implementation method belongs to the candidates.
- Carry the concretization into `spec.core`. The user's answers go to `decisions` as `{question, answer}` verbatim, never paraphrased. What you verified about the current code goes to `facts` as `{statement, evidence: ["file:line"]}`. What nobody confirmed goes to `assumptions`, not to constraints. Non-goals are constraints ("does not ..."); behavior to preserve is a requirement with a check. These are frozen with the core and stay in the config file as the full specification; the user reads the agreement page, not this listing.
- Write `agreement` as the page the user approves: what they asked for in their own words, what you left out, what you still need answered, what you filled in, what they get and how it is checked. The fields and the writing rules are in [agreement.md](agreement.md); read it before writing the section. The engine renders the page from it in a fixed format and computes the numbers, counts and run facts itself.
- Call `bias_workflow` with `action: run`. Approval happens in the chat, in two calls. The first call launches nothing and returns the agreement page: show it to the user exactly as returned, as markdown, not in a code fence, not shortened or reworded, and wait for their reply. While an item is undecided (`dropped` or `questions`), the page says so and no approval token is returned. An answer or a correction is not approval: edit the config, the spec and the agreement together (an answered question becomes a `decided` row and, where it changes what must hold, a requirement or constraint), and call `run` without approval again. Call `run` with `approval: <token>` only when the page was ready and the reply explicitly approves (an edited config invalidates the token). Use `validate` to see the page and the config problems without asking for approval.
- When the summary arrives, verify every item in `summary.mainToVerify` yourself before reporting. Report the verdict as the engine recorded it; a failed or unknown run is reported as such, not rerun to look better.
- Do not start a new run for the same task without the user; runs cost model calls for every candidate and the evaluator.
