# Handing work to subagents

For independent parallel, several candidates get the same message and build without knowing of each other, and you compare them and pick one as the base. There are at least two candidates and one judge. For single, follow "Handing over just one" at the bottom.

## Write the evaluation criteria first

Before handing anything over, single or parallel, write criteria that fit this request, each specific enough to tell whether it is met. The final verification checks them too. Criteria written after seeing the outputs get pulled toward them. Do not put a requirement in the criteria that is not in the message below. When comparing candidates, write 3 to 6, with no common fixed gates and no elimination marks.

For single, send the criteria with the message. For parallel, hide them from the candidates. They can see neighboring folders too, so do not leave the criteria in a file; pass them only through `args` of the script below.

## Create a work location per candidate

Name each one `<work>/build-<n>` in the session temp folder. `<work>` says in a few lowercase hyphenated English words what is being done, as in `translate-skill-to-english/build-1`. The run list takes its names from these folders.

- In a clean git repository, create one per candidate with `git worktree add --detach <path>`. With `worktree: true` of pi-subagents the path is not known in advance, so the message cannot be filled in.
- Otherwise create a plain folder. If the work changes existing code, copy the target folder and commit the current state inside that copy, so that only what the candidate changed shows up.

Check that nothing the tests need is missing, such as dependencies git ignores.

## Fill in the message

Every candidate gets the same message; only the work location differs. Fill only the angle-bracket slots and add no new ones. Leave `<this candidate's own folder>` and `<work location>` as they are; the script below fills them per candidate. For the implementation guidelines, insert the block in [SKILL.md](SKILL.md) verbatim.

```
Deliverable: code changes that implement the request below in this repository, and tests of the new behavior.
User request for this repository:
<original request verbatim>
Intent:
<the one sentence the user approved in the intent confirmation, verbatim>
What the user chose:
- <line the user confirmed, verbatim>
Verified facts: <facts file path>
Work location: <this candidate's own folder>
Create the deliverable in the work location, and leave a short rationale with the alternatives considered and why they were rejected in <work location>/rationale.md.
Implementation guidelines:
Write a comment only for what the code cannot show, such as a limit that comes from outside.
<implementation guidelines verbatim>
---
Environment:
- There is no one to ask. Decide yourself and implement it to the end.
- Write only inside the work location.
- Do not commit; only stage with git add -A.
```

## Run the candidates and the judge

Use pi-subagents without modifying it. Do not create new execution code beyond the script below.

Save the script in the session temp folder, check it with `subagent_workflow({ file, args, validate: true })`, then launch it with `subagent_workflow({ file, args, async: true })`. If the tool is not directly visible, call it as `tools.subagent_workflow(...)` in codemode.

`args` is `{ message, intent, rubric, candidates: [{ dir, model }], judgeModel }`, up to 16 KiB in total. If it is larger, write `message` as a string inside the script. `intent` is the intent sentence followed by the lines of what the user chose, all verbatim, so that the judge sees the conditions too.

Default models:

- Candidates: `cpa-claude/claude-opus-5-6`, `opengateway/deepseek/deepseek-v4.1-flash-eco`
- Judge: `opengateway/deepseek/deepseek-v4.1-flash-eco`. If it is the same family as the main session, switch to another family.

If a default model is unavailable, switch to another model and say so. Even then, the judge is of a different family from the main session.

```js
const results = await runs.all(args.candidates.map(({ dir, model }) => ({
  key: dir.match(/[^\\/]+/g).at(-1),
  label: dir.match(/[^\\/]+/g).slice(-2).join(" ").replace(/-(\d+)$/, " $1"),
  agent: "worker",
  model,
  cwd: dir,
  task: args.message.replaceAll("<this candidate's own folder>", dir).replaceAll("<work location>", dir),
})));
const candidates = results.map(({ ok, state, error }, i) => ({ dir: args.candidates[i].dir, ok, state, error }));
const finished = candidates.filter((c) => c.ok);
if (finished.length === 0) return { candidates };

const judge = await runs.run("judge", {
  label: "Judge",
  agent: "reviewer",
  model: args.judgeModel,
  task: [
    "Each folder below holds a result made separately from the same intent. Only read; do not change anything.",
    "Score every candidate on each criterion. A candidate's own assessment of itself is not evidence.",
    "Do not give total scores, and say so where you could not verify something.",
    "At the end, recommend as the base the candidate a future maintainer can extend most easily without breaking existing invariants, and name the points worth taking from the others.",
    "Intent:", args.intent,
    "Evaluation criteria:", args.rubric,
    "Candidate locations:", ...finished.map((c) => c.dir),
  ].join("\n"),
});
return { candidates, judge: { ok: judge.ok, error: judge.error, output: judge.output } };
```

`ok` only means it finished, not that the result is right. Do not rerun a candidate that produced no result; leave it out and note that. If the judge could not be run, choose on your own and say so.

## Pick one and graft

1. Read every candidate yourself to the end and score each one on each criterion. Compare criterion by criterion, not by a total score or an overall impression.
2. Pick as the base the candidate a future maintainer can extend most easily without breaking existing invariants. If they are close, take the one with cleaner boundaries or the smaller API.
3. Compare your pick with the judge's. The same pick confirms it. A different pick means one of you is biased or a criterion was ambiguous: find out which before settling the base. The judge's recommendation is input, not the final word.
4. If the candidates converge on one shape, adopt that shape as is, without grafting. Otherwise graft one or two strengths from each losing candidate, by hand. Do not blend several candidates into an average.
5. Put the result into the project, without `rationale.md`.
6. Verify in the project as in section 3 of SKILL.md. A pass in the candidate folder does not replace this.
7. When done, delete the worktrees you created. If a permission blocks it, leave them and report where they are.

In the final answer, give the reason for the pick, what was grafted and from where, why the other candidates were rejected, candidates that dropped out, and the verification result.

## Running again

Run again only when the candidates diverge widely or verification finds a problem. If some candidate already had the answer to the problem verification found, do not run again; go back to the grafting step.

- May change: additions to the facts file, the evaluation criteria, the number and models of candidates
- Stays as is: the original request, the intent sentence, what the user chose, the slots of the message

If they diverged over a choice only the user can make, ask, and add the answer verbatim as a new line in what the user chose. Use new work locations when running again, continuing the numbers.

## Handing over just one

Do not use the judge or the script above.

1. Write the evaluation criteria, create one work location and fill in the message the same way as above. Fill in `<this candidate's own folder>` and `<work location>` yourself too. At the end of the message, add the line `Evaluation criteria:` and the criteria below it.
2. Launch it with `subagent({ agent: "worker", label: "<work> build 1", model, cwd: <work location>, task: <message> })`. The default model is `cpa-claude/claude-opus-5-6`; if it is unavailable, switch to another model and say so.
3. Read what changed yourself to the end and review it. The implementer's report is not evidence.
4. Put it into the project, verify and clean up as in steps 5 to 7 of "Pick one and graft".

If review or verification finds something to fix, do not fix it yourself; hand it to a new subagent. Keep the work location and the message as they are, and add to the facts file what is wrong and how, and that the earlier work is in that work location. For this reason, delete the work location only after verification passes.

If you cannot launch a subagent, still write the criteria first, then implement it yourself and say so. Also implement it yourself when you are running as a subagent.
