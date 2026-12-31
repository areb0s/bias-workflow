---
name: bias-workflow
description: How to work on every code request (new feature, change, bug, refactoring, configuration), whatever its size. Get the user's intent confirmed first, build with a single implementation or independent parallel candidates, and judge by results you ran yourself. Read before changing the project.
---

# bias-workflow

Models work well but have three weaknesses: they fill what they don't know with plausible guesses, treat the first output as the only answer, and see their own results favorably. This document sets only the frame that prevents those three. The remaining methods and tools are yours to decide.

In situations not covered here, judge in this order. Keeping the user's intent comes first, then the quality of the result, and cost last. Do not add a procedure or device without grounds that it improves the result.

Write what the user reads in the user's language, including the labels and the question below, so that it is understood in one reading. Do not use terms with the user that only make sense inside this document.

## 1. Get the intent confirmed, don't guess it

This applies to every code request. Do not skip it because the request is small, and do not ask the user whether to do it. **Do not change the project before the user confirms the intent.**

**Find out yourself first.** Do not ask what you can learn by reading or running the code. In a facts file in the session temp folder, write how the existing code behaves now, with locations. Do not write requirements or guesses there. It may be empty only for entirely new work with no surrounding system to connect to.

**Ask only about intent.** Intent is what result the user wants and what for. Do not dig for detailed requirements or make the user choose an implementation method. Show what is settled so far as numbered lines.

- **Confirmed**: the user's words exactly. Do not reword, merge or summarize them.
- **Still unclear**: ask again about these only. Ask again at most twice.
- **Only a person can decide**: the code has no answer and the user has to choose.

What the user left to you ("you decide") goes to the implementing side. Do not promote it to a confirmed line.

**Get the sentence and the conditions confirmed together.** Restate the intent in one sentence that says only what and why, short enough to take in at a glance. Below it, show the conditions whose wording must be kept as numbered lines, taken from the confirmed lines and the user's choices. Before showing them, check the sentence against each numbered line and cut any phrase that line already covers, even in other words. Keep only what the sentence needs to name the result and what it is for. Add one line with only the location of the facts file, not its contents, and ask:

> Would someone who read only this sentence and these conditions arrive at the result you have in mind?

- **Yes**: go on to implementation.
- **Fix the wording**: use the wording the user gives as is and ask again.
- **Missing scope**: add it to the sentence if it is what or why, otherwise as a new numbered line, and ask again.

Go around at most twice; if it still doesn't fit, ask a narrower question. If nothing was unclear from the start, go straight to this confirmation.

**Once confirmed, it is fixed.** The original request, the intent sentence and what the user chose change only through the user. What the user chose includes the numbered conditions. Put it and the intent sentence verbatim in every instruction you give another agent.

## 2. If there can be several answers, make several

If another feature is still unfinished, or the user handed over several together, also follow [several.md](several.md).

Once the intent is confirmed, decide how to build it yourself. Do not ask the user.

**Settle the design first.** If the change crosses function boundaries or moves ownership, read and follow [blueprint.md](blueprint.md) before implementing. Skip it for mechanical work whose shape is already concretely settled.

**Then decide how to implement.** If there is a settled design, judge within that design.

- **Independent parallel**: there are two or more valid implementation shapes. Read and follow [parallel.md](parallel.md).
- **Single**: there is only one. One subagent implements; you review and verify. Follow "Handing over just one" in [parallel.md](parallel.md). Do not implement it yourself even if the change is small. The point is to separate the maker from the reviewer.

Do not decide between these two by size. Do not treat building something new and changing existing code differently either. A before/after comparison is not a rule.

**Take the models from the settings.** Before launching subagents, read `bias.workflow` in `~/.pi/agent/settings.json`. Each key holds a place, `{ "model": "...", "fallback": ["..."] }`; `fallback` may be left out. Pass the names as they are.

| Key | Work |
|---|---|
| `build` | One subagent implementing, fixing, or taking over a feature |
| `candidates` | Independent parallel candidates, for a design too: a list of at least two places, one candidate per entry |
| `judge` | Judging the candidates |
| `verify` | Each verifier in [several.md](several.md) |

Launch with `model`. If that launch fails, launch the same work again with the next model in `fallback`, in the listed order, and tell the user which key it was and which model did the work instead. A run that someone stopped is not a failed launch.

If the key you need is missing or incomplete, or every model of its place fails, that is a real dead end: stop that work and tell the user which key is the problem and why. Do not put a model that is not listed there, the subagent default or yourself in its place.

Either way, follow the implementation guidelines below.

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

After implementation starts, only three things go to the user.

- Before anything irreversible: force-pushing a shared branch, deploying, deleting data, sending messages to customers
- A choice only the user can make
- A real dead end

Do reversible things without asking. One exception: if a subagent comes back with `needs_authorization` because a permission blocked it, do not work around it; report it as is.

## 3. Judge only by results you ran

Run it yourself on the very surface the request is about: the screen if it is a screen, the command if it is a command, a real call if it is an API. Check that the intent sentence, the lines the user chose and the evaluation criteria written before the implementation was handed over came true in that result.

The following are not a pass. If any remain, say that it has not passed.

- The word of whoever made it, including your own
- A check that was not run
- A check that was inconclusive
- A check done on a different surface

**If it passes, you are done.** Tell the user what you ran and what came out.

**If it does not pass, go back to the place that matches the cause.**

- You missed a fact the code could have told you: add it to the facts file and implement again.
- It was a choice only the user can make: ask, and add the answer verbatim as a new line in what the user chose.
- The design was wrong: follow "When to discard the design" in [blueprint.md](blueprint.md).
- The implementation was wrong: in [parallel.md](parallel.md), follow "Handing over just one" if it was single or "Running again" if it was parallel, fix it, and run it again.

There is no limit on the number of rounds. If you are going in circles, don't stop; change the approach. If it is a real dead end, say what blocks it. Do not finish by lowering the requirements or covering up a failure.
