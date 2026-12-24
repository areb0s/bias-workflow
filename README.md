# bias-workflow

A pi package with two parts.

- **The method** is a skill: `skills/bias-workflow/SKILL.md`. Every coding request goes through intent alignment, intent confirmation, a fork between a single implementation and independent parallel candidates, and verification. Candidates and their judge run through the pi-subagents `subagent_workflow` tool; this package ships no run code for them.
- **The context policy** is the extension: `extensions/index.ts` with `src/context/`. It replaces Pi's accumulating compaction summary with a brief for the next unit of work. The extension registers no tool and no command.

## Contents

| Path | What it is |
|---|---|
| `skills/bias-workflow/SKILL.md` | The method |
| `extensions/index.ts` | Wiring of the context policy into the session |
| `src/context/brief.mjs` | The brief prompt, its validation, the config defaults |
| `src/context/policy.mjs` | Config lookup, budget and trigger state |
| `src/context/hook.mjs` | Builds the brief request for a compaction and decides whether to accept the answer |
| `test/context-brief.test.mjs` | Tests of the context modules |

## Install

Register the folder by path under `packages` in the pi settings (`~/.pi/agent/settings.json`), then `/reload`. pi-subagents has to be installed for the parallel branch of the skill.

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
