# bias-workflow

A pi package with two parts.

- **The method** is a skill: `skills/bias-workflow/SKILL.md`. The user confirms the intent before the project changes, the model settles the design first when a change crosses function boundaries, writes the evaluation criteria before handing over the work, has one subagent implement it or compares independent parallel candidates, reviews the result itself, and only a result that was actually run counts as done.
- **The context policy** is the extension: `extensions/index.ts` with `src/context/`. It replaces Pi's accumulating compaction summary with a brief for the next unit of work. `/compact <text>` tells the brief what to leave out or add. The extension registers no tool and no command.

## Contents

| Path | What it is |
|---|---|
| `skills/bias-workflow/SKILL.md` | The method |
| `skills/bias-workflow/blueprint.md` | How to settle the design before implementing: the model sketches two shapes and picks one, and candidates compete only when the design is large or contested; read only when a change crosses function boundaries or moves ownership |
| `skills/bias-workflow/parallel.md` | How to hand the implementation to one subagent, or run and compare parallel candidates |
| `skills/bias-workflow/several.md` | How several features go on at the same time, each with an owner that takes it from building to merge; read only when another feature is unfinished or several are handed over together |
| `extensions/index.ts` | Wiring of the context policy into the session |
| `src/context/brief.ts` | The brief instruction, its section names, the harness note, the config defaults |
| `src/context/policy.ts` | Config lookup, budget and trigger state |
| `src/context/hook.ts` | Picks the conversation the brief continues and accepts or refuses the answer |
| `test/context-brief.test.mjs` | Tests of the context modules |
| `test/extension.test.mjs` | Tests of the extension's brief request, with Pi stubbed |
| `test/skill.test.mjs` | Tests of the skill: its fixed texts, its model settings and the script for parallel candidates |

## Install

Register the folder by path under `packages` in the pi settings (`~/.pi/agent/settings.json`), then `/reload`. pi-subagents has to be installed: the skill hands every implementation to subagents.

## Models

Which model does which work is set in one place, `bias.workflow` in `~/.pi/agent/settings.json`:

```json
{
  "bias": {
    "workflow": {
      "build": { "model": "provider/modelId", "fallback": ["provider/otherModelId"] },
      "candidates": [
        { "model": "provider/modelId", "fallback": ["provider/thirdModelId"] },
        { "model": "provider/otherModelId" }
      ],
      "judge": { "model": "provider/modelId", "fallback": ["provider/otherModelId", "provider/thirdModelId"] },
      "verify": { "model": "provider/modelId" }
    }
  }
}
```

| Key | Used for |
|---|---|
| `build` | Implementing with one subagent, and fixing what it built |
| `candidates` | Parallel candidates for an implementation or a design, one per entry, at least two |
| `judge` | Comparing the candidates |
| `verify` | Checking each feature when several are built at the same time |

If `model` fails to run, the same work goes to the models in `fallback`, in order, and you are told which one did it. `fallback` may be left out.

There are no defaults. If a key is missing or all its models fail, the work that needs it stops and you are told which key it is. The brief is not set here: the conversation model writes it.

## Context config

Looked up in this order: `<project>/.pi/bias-workflow.json`, then `~/.pi/agent/bias-workflow.json`, then the defaults. The settings sit under the key `context`.

| Key | Default | Meaning |
|---|---|---|
| `budgetTokens` | 24000 | How much the context may grow beyond the measured baseline before it is compacted |
| `modelOverrides` | `{}` | An object keyed by `provider/modelId`; each entry may set its own `budgetTokens` |

```json
{
  "context": {
    "budgetTokens": 24000,
    "modelOverrides": {
      "provider/modelId": { "budgetTokens": 48000 }
    }
  }
}
```

There is no `enabled` flag: turning the package on or off is the only switch. Config problems are shown as a warning when a session starts.

## Test

```
node --test --test-concurrency=1 test/*.test.mjs
```
