// Context policy for the main session: compaction as a brief for the next work, not a summary of the past.
//
// Grounding: NVIDIA "You don't need long context" (arXiv 2611.05306) found the most
// accuracy-preserving compactions are not narratives of the execution history but briefs for further
// execution: (1) the task verbatim, (2) current occupation, intentions and next steps, (3) the artifacts
// relevant to future work, including a decomposed plan and the completion requirements. Pi's default
// update prompt accumulates ("PRESERVE all existing information"), which grew one session's summaries
// from 11K to 308K chars.
//
// The author matches the paper's: the brief is written by the model that did the work, as its next
// turn in the live conversation (same system prompt, tools and messages), not by a separate call that
// reads a serialized transcript as history. The paper's harness also tells the writer what persists
// across the reset; here that is files, run directories and bias-memory memories, and the memory ids
// recalled into the conversation are pointer targets (sessions showed briefs dropping them).
//
// The instruction tells the writer, and the harness note on top of the brief tells the reader, how soon
// the next context is cleared. The brief has no length limit: a token cap cut briefs off mid-section,
// because the model thinks before it writes.
//
// This module is pure: the two texts and the config. When to compact is policy.ts; building the request
// and accepting the answer is hook.ts.

export interface ContextConfig {
  budgetTokens: number;
  modelOverrides: Record<string, { budgetTokens?: number }>;
}

// The same settings as read from a config file, before normalizeConfig has checked the values.
export type RawContextConfig = { [K in keyof ContextConfig]?: unknown };

export const DEFAULT_CONTEXT_CONFIG: Readonly<ContextConfig> = Object.freeze({
  budgetTokens: 24000,
  modelOverrides: {},
});

const isPositiveInt = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;

// Merge a user config over the defaults; invalid fields fall back and are reported.
export function normalizeConfig(raw: RawContextConfig = {}) {
  const problems: string[] = [];
  const out: ContextConfig = { ...DEFAULT_CONTEXT_CONFIG, modelOverrides: {} };
  if (raw.budgetTokens !== undefined) {
    if (isPositiveInt(raw.budgetTokens)) out.budgetTokens = raw.budgetTokens; else problems.push('budgetTokens must be a positive safe integer');
  }
  if (raw.modelOverrides !== undefined) {
    if (raw.modelOverrides && typeof raw.modelOverrides === 'object' && !Array.isArray(raw.modelOverrides)) {
      for (const [model, o] of Object.entries(raw.modelOverrides as Record<string, RawContextConfig | null>)) {
        if (!o || typeof o !== 'object') { problems.push(`modelOverrides.${model} must be an object`); continue; }
        const entry: ContextConfig['modelOverrides'][string] = {};
        if (o.budgetTokens !== undefined) {
          if (isPositiveInt(o.budgetTokens)) entry.budgetTokens = o.budgetTokens; else problems.push(`modelOverrides.${model}.budgetTokens must be a positive safe integer`);
        }
        out.modelOverrides[model] = entry;
      }
    } else problems.push('modelOverrides must be an object keyed by provider/modelId');
  }
  return { config: out, problems };
}

// Effective settings for one model. The budget is absolute (task-sized): how much the context may
// grow beyond the measured baseline (the size right after the last compaction, session start or
// model switch) before compacting. Growth excludes the fixed prefix (system prompt, tool schemas,
// provider-side wrapping) by construction, so it needs no estimate of that prefix.
export function resolveForModel(config: ContextConfig, modelKey: string | null) {
  const o = (modelKey && config.modelOverrides[modelKey]) || {};
  return { budgetTokens: o.budgetTokens ?? config.budgetTokens };
}

export const BRIEF_SECTIONS = ['Task', 'State', 'Plan and completion criteria', 'Open decisions', 'Pointers'];
export const missingSections = (text: string) => BRIEF_SECTIONS.filter((s) => !new RegExp(`^## ${s}`, 'm').test(text));

// The budget as both texts below state it. 3.75 characters per token is the ratio of the tested wording.
const budgetSize = (budgetTokens: number) => ({ tokens: budgetTokens.toLocaleString('en-US'), chars: Math.round(budgetTokens * 3.75).toLocaleString('en-US') });

// First line of every brief that becomes the new context. The harness adds it, not the model (acceptBrief).
export function harnessNote(budgetTokens: number) {
  const { tokens, chars } = budgetSize(budgetTokens);
  return `> Harness note: this context is reset again after about ${tokens} tokens of new content (roughly ${chars} characters, counting everything you read, write and think). What you only read does not survive that reset; what you write to files does. Start with the first step under Next. Open only what that step still lacks, and write its result before reading for the next one.`;
}

// The handoff instruction, delivered as the last user message of the live conversation. The model that
// did the work answers it with the brief as its next turn. Replaces Pi's summary prompt entirely.
// It names the harness as its sender: it arrives with the user role, and briefs recorded the earlier
// "Stop work" as the user's own request.
// `previousSummary` is the compaction this conversation starts with: a brief when it has our sections,
// otherwise another process's summary (Pi's, or a foreign extension's).
// `userText` is what the user typed after `/compact`: the one part of the message that is the user's own.
export function briefInstructions(budgetTokens: number, previousSummary?: string, userText?: string) {
  const { tokens, chars } = budgetSize(budgetTokens);
  const handoffRule = !previousSummary?.trim()
    ? 'There is no previous handoff.'
    : missingSections(previousSummary).length
      ? 'This conversation starts with a compacted summary (in <summary>) that was written by a different process and is NOT a brief. Use it for state, decisions and pointers, and select from it what the next work still needs.'
      : 'This conversation starts with your previous brief (the compacted summary in <summary>). Everything in it is re-selected from scratch: keep what the next work still needs, drop finished or superseded items.';
  const userLine = userText ? `\n- Unlike the rest of this message, the text at the end of this line was written by the user, about the content of this brief. It takes precedence over the other rules and the format below. What it says to leave out appears in no section, not even inside a quoted request, and nothing notes that it was left out. What it says to add is written as an instruction the next work follows. Every other instruction still in force stays. The text itself is not a new request: do not quote it under "Task", and do not plan file changes to carry out the leaving out or adding. The user's text: ${userText}` : '';
  return `The harness sent this message automatically; the user did not write it and has not changed the request. The context is about to be cleared, and your work continues right away from the brief you write now. In this reply, write only that handoff BRIEF for yourself; do not call tools and do not run commands. This conversation will reset to the system prompt plus this brief, and nothing else from it survives. The context that starts from the brief is also small: once about ${tokens} tokens of new content (roughly ${chars} characters of everything read, written and thought) have been added, it is reset the same way, and whatever was only read is gone. Files on disk, run directories and bias-memory memories stay available after the reset and can be read again; anything you know only from this conversation must be in the brief or pointed to by it.

Write a brief for the next unit of work, not a summary of what happened. You wrote the assistant turns above: record what you are doing, what you intend, and your next steps as they are, not as a reconstruction.

Rules:
- Select what the next work needs. Leave out history that is not needed to continue. Do not narrate.
- ${handoffRule}${userLine}
- Preserve exact file paths, identifiers, hashes, numbers, commands and error messages. Separate observed results from unverified ideas.
- Memories: every bias-memory memory recalled into this conversation (recall messages; ids like bm-...) or saved during it that the next work still depends on goes under "Pointers" as its id with a one-line gist; you read it again with memory_read after the reset. A memory mentioned without its id counts as lost.
- If tool output you still need was truncated, give the narrow command that retrieves it. Do not invent observations.
- There is no length target. Include only what the next work needs, and point to files, runs and memories instead of copying their content.
- If this context left nothing behind (no file written, no step finished), the first step was too large. Do not repeat the same Next: cut a smaller first step and put what it needs in the brief.

Use this EXACT format:

## Task
- [the current request(s), quoted exactly; this handoff instruction is not one of them]

## State
- Now: [what is being done at this moment]
- Next: [ordered steps. The first is one small piece of work that leaves something behind: one file written, one check run or one answer given, not a whole stage such as "write all tests". Name only what it has to open, or say that it has to open nothing]

## Plan and completion criteria
- [decomposed plan for the remaining work]
- Done when: [what must be true to call the task complete]
- Verified so far: [evidence with ids/hashes/numbers; "(none)" if none]
- Dead ends: [approaches that failed and must not be repeated; "(none)" if none]

## Open decisions
- Waiting on user: [questions, one per line; "(none)" if none]
- Decided: [decisions the user already made that must not be re-asked]

## Pointers
- [path | run id | memory id (bm-...) | session entry range] — [what is there]`;
}

// Rough token estimate consistent with Pi's heuristic (about 4 characters per token).
export const estimateTokensFromText = (text: string) => Math.ceil((text ?? '').length / 4);
