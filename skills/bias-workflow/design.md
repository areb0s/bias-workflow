# Settle the design first

You design it yourself: sketch two shapes and pick one. Candidates compete only when the design is large or contested. A sketch is types, function signatures and module layout, with function bodies left empty.

## Fill in the facts first

Write in the facts file how the systems touched by the code to change work. File names alone are not enough. If the design changes ownership or layers, also find and write down why the current shape came to be.

## Sketch two shapes yourself

Sketch two different shapes in the session temp folder, following the design guidelines in the message below, and go to "Pick one". If the design is large or contested, run the design candidates instead of sketching alone.

## Run the design candidates

Write the evaluation criteria, create the work locations, and run the candidates and the judge as in [parallel.md](parallel.md). Only two things differ: name the folders `design-<n>` instead of `build-<n>`, and use this message.

```
Deliverable: a design sketch for implementing the request below in this repository. Write types, function signatures and module layout as code, and leave function bodies as not implemented.
User request for this repository:
<original request verbatim>
Intent:
<the one sentence the user approved in the intent confirmation, verbatim>
What the user chose:
- <line the user confirmed, verbatim>
Verified facts: <facts file path>
Work location: <this candidate's own folder>
Create the deliverable in the work location, and in <work location>/rationale.md write one page with: the problem, usage examples from the caller's side, the shape and why, the drawbacks accepted, other shapes considered and why they were rejected, open questions and risks, and the first step of the implementation.
Design guidelines:
- Caller's usage first. Write the README-style usage and two or three real call sites before the types, then derive the type sketch from them. The usage is the spec. The two must agree, so reconcile the sketch to the usage, not the reverse.
- Data structures first. Get the core types right and the code becomes obvious. Trace each dominant access pattern through the proposed structure. If the answer is "we'll add a map / index / cache later," the structure is wrong.
- Interface depth. Compare the capability hidden behind the public surface relative to the size of that surface. Prefer a simple interface that pulls complexity into the callee, even when the implementation becomes less simple. Do not put transport or wire types on the public API. Parse into domain types behind the interface.
- Shared state: if two actors might both write, ask "what happens?" If the answer isn't "nothing," default to per-actor state with a merge at the read boundary.
- Make boundaries visible. `not implemented` errors for bodies, `// TODO` pseudocode for tricky logic, doc comments stating intent and invariants. A reader should trace data from input to output by reading types and signatures alone.
- Encode invariants in types: hard-to-misuse types > runtime checks > prose comments.
- Validate at boundaries, trust types inside. Business logic as pure functions. The shell stays thin.
- Single source of truth per invariant. Derive instead of sync.
- Idempotent state transitions where applicable. Ask what happens if the operation runs twice or crashes halfway.
- Short call chains. If tracing the flow needs more than three files, flatten the hierarchy.
You are one of the parallel runners. Produce the best design your model can make. Don't hedge against the others. Differences between candidates are the signal used to pick a base and graft. Converging on a safe-looking middle defeats the exploration.
---
Environment:
- There is no one to ask. Decide yourself and design it to the end.
- Write only inside the work location.
- Do not commit; only stage with git add -A.
```

## Pick one

Before picking, there must be at least two sketches with different structures, even if the first one looks good enough. Small differences within one shape do not count as a different structure.

Fix or discard a design caught by any of these.

- The public interface is large but hides little complexity.
- Several modules have to know one internal decision.
- Modules are split by execution order, not by knowledge.
- A method only passes the same arguments through.
- Two or more write one state, or keep separate copies of it.
- There are two or more ways to do the same thing.
- Outsiders can reach into a module's internals.
- The same list, kept in sync by hand, exists in several places.

If candidates competed, compare them and graft strengths as in [parallel.md](parallel.md). Between usable sketches, pick the one that hides more complexity behind a smaller, simpler interface. Assume the next person to change it is an agent that sees only the files it opened, copies the nearest example, and takes the shortest path that compiles. Pick the design where a change that looks right from one file alone is also right for the whole repository.

Keep the settled design in the session temp folder, not in the project, with a rationale of what was picked, what was grafted if anything, and what was discarded and why. Stop to show it only if the user asked to see it before implementation; otherwise implement right away.

## Implement to the design

Go back to section 2 of [SKILL.md](SKILL.md) and decide between single and independent parallel. Either way, add the location of the settled design and "The implementation follows this design" to the facts file so they reach the implementing subagents.

The settled design is a contract the implementation must keep. If something has to differ from it, do not let it pass silently: work out whether the design is wrong, a requirement was missed, or the implementation overreaches, and state it in the final answer.

## When to discard the design

If problems the design cannot accommodate keep recurring, do not patch it; discard it. One or two exceptions are not a reason. It is when things like these recur:

- The same workaround appears in several unrelated places in the code.
- Each unrelated exception needs its own branch.
- It compiles only if types are forced loose.
- State that was supposed to be unshared comes to need a lock.
- Callers have to know internal rules to use it.
- The same deviation from the design shows up two or more times.

Reread what has been built so far and add it to the facts file, treat the newly learned constraints as if known from the start, subtract before adding, and design again from "Sketch two shapes yourself".
