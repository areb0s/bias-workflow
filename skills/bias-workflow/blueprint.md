# Settle the design first

You design it yourself: sketch two shapes and pick one. Candidates compete only when the design is large or contested. A sketch is types, function signatures and module layout, with function bodies left empty.

## Fill in the facts first

Trace every system the change touches and write in the facts file how they work. File names alone are not enough. If the design changes ownership or layers, also find and write down why the current shape came to be.

## Sketch two shapes yourself

Sketch two different shapes in the session temp folder, even if the first one looks good enough, and go to "Pick one". Small differences within one shape do not count as a different shape. If the design is large or contested, run the design candidates instead of sketching alone.

## Run the design candidates

Write the evaluation criteria, create the work locations, and run the candidates and the judge as in [parallel.md](parallel.md). Only three things differ: name the folders `blueprint-<n>` instead of `build-<n>`, make the standard in "Pick one" one of the evaluation criteria, and use this message.

```
Deliverable: a design sketch for implementing the request below in this repository. Write types, function signatures and module layout as code, and leave function bodies as not implemented. In the design, each piece of state has one owner, each task has one way to do it, and callers need to know least.
User request for this repository:
<original request verbatim>
Intent:
<the one sentence the user approved in the intent confirmation, verbatim>
What the user chose:
- <line the user confirmed, verbatim>
Verified facts: <facts file path>
Work location: <this candidate's own folder>
Create the deliverable in the work location, and in <work location>/rationale.md write a short rationale with the alternatives considered and why they were rejected.
---
Environment:
- There is no one to ask. Decide yourself and design it to the end.
- Write only inside the work location.
- Do not commit; only stage with git add -A.
```

## Pick one

Pick the sketch where each piece of state has one owner, each task has one way to do it, and callers need to know least. If candidates competed, follow steps 1 to 4 of "Pick one and graft" in [parallel.md](parallel.md) instead.

Keep the settled design in the session temp folder, not in the project, with a short rationale for the pick. Stop to show it only if the user asked to see it before implementation; otherwise implement right away.

## Implement to the design

Go back to section 2 of [SKILL.md](SKILL.md) and decide between single and independent parallel. Either way, add the location of the settled design and "The implementation follows this design" to the facts file so they reach the implementing subagents.

The settled design is a contract the implementation must keep. If something has to differ from it, do not let it pass silently: work out whether the design is wrong, a requirement was missed, or the implementation overreaches, and state it in the final answer.

## When to discard the design

If workarounds repeat, redesign instead of patching.

Reread what has been built so far and add it to the facts file, treat the newly learned constraints as if known from the start, subtract before adding, and design again from "Sketch two shapes yourself".
