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
// Prompt v7 has the paper's items only, and states the reset cycle: the instruction tells the writer and
// the harness note on top of the brief tells the reader that the budget is how often the context is
// cleared, not a budget for the task. No section carries the user's sentences forward: the current
// request is quoted under "Task", and whatever else of the user's instructions the next work needs is
// the writer's selection, like the rest of the brief. Instruction files (AGENTS.md) are outside the
// conversation and are not touched by a compaction.
//
// New in v7, each answering what was seen in the test runs: verified facts are settled (work went into
// reopening files the brief already recorded as verified); the first step is one small piece that leaves
// something behind, and is cut smaller when a context left nothing (whole contexts went into preparing a
// large step, then the same Next was written again); the handoff instruction is not a request (it was
// recorded under "Task").
//
// The brief has no length limit of ours. A token cap assumed about 4 characters per token and no
// thinking; the session model ran at about 2 and thinks before it writes, so the cap cut briefs off
// mid-section (stopReason "length") and they were rejected. Selection is the prompt's job; the
// structural check is sections and order only.
//
// This module is pure: prompt construction and brief validation. Budget/trigger state lives in
// policy.ts.

export interface ContextConfig {
  budgetTokens: number;
  modelOverrides: Record<string, { budgetTokens?: number }>;
}

// The same settings as read from a config file, before normalizeConfig has checked the values.
export type RawContextConfig = { [K in keyof ContextConfig]?: unknown };

// What the conversation starts with: nothing, one of our briefs, or a summary someone else wrote.
export interface Handoff {
  kind: 'none' | 'brief' | 'summary';
  text: string | null;
}

export const DEFAULT_CONTEXT_CONFIG: Readonly<ContextConfig> = Object.freeze({
  budgetTokens: 24000,
  modelOverrides: {},
});

const isInt = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;

// Merge a user config over the defaults; invalid fields fall back and are reported.
export function normalizeConfig(raw: RawContextConfig = {}) {
  const problems: string[] = [];
  const out: ContextConfig = { ...DEFAULT_CONTEXT_CONFIG, modelOverrides: {} };
  // `briefMaxTokens` (a length cap on the brief) was removed; a config that still has it is not an error.
  for (const key of ['budgetTokens'] as const) {
    if (raw[key] === undefined) continue;
    if (isInt(raw[key]) && raw[key] > 0) out[key] = raw[key]; else problems.push(`${key} must be a positive safe integer`);
  }
  // `briefModel` (a separate writer) was removed: the author of the brief is the session model.
  if (raw.modelOverrides !== undefined) {
    if (raw.modelOverrides && typeof raw.modelOverrides === 'object' && !Array.isArray(raw.modelOverrides)) {
      for (const [model, o] of Object.entries(raw.modelOverrides as Record<string, RawContextConfig | null>)) {
        if (!o || typeof o !== 'object') { problems.push(`modelOverrides.${model} must be an object`); continue; }
        const entry: ContextConfig['modelOverrides'][string] = {};
        for (const key of ['budgetTokens'] as const) {
          if (o[key] === undefined) continue;
          if (isInt(o[key]) && o[key] > 0) entry[key] = o[key]; else problems.push(`modelOverrides.${model}.${key} must be a positive safe integer`);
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
  return { modelKey: modelKey ?? null, budgetTokens: o.budgetTokens ?? config.budgetTokens };
}

// Growth trigger. `tokens` is the provider-measured context size now; `baseline` the measured size
// right after the previous compaction (or session start / model switch). Both include the same fixed
// prefix, so the difference is new content only. Without a baseline nothing triggers.
export function shouldTrigger({ tokens, baseline = null, budgetTokens }: { tokens: number; baseline?: number | null; budgetTokens: number }) {
  if (!Number.isFinite(tokens)) return { trigger: false, reason: 'unknown-size' };
  if (baseline !== null) {
    const growth = tokens - baseline;
    if (growth > budgetTokens) return { trigger: true, reason: 'over-budget', growth };
  }
  return { trigger: false, reason: 'under-budget', growth: baseline === null ? null : tokens - baseline };
}

export const BRIEF_SECTIONS = ['Task', 'State', 'Plan and completion criteria', 'Open decisions', 'Pointers'];
export const BRIEF_PROMPT_VERSION = 7;

// The section headings must appear in order. A heading counts only at the start of a line, and each one
// is searched from the previous heading on, so a body that repeats a heading (in a sentence, or on a
// line of its own inside a quoted block) cannot put the real headings out of order.
function sectionProblems(text: string) {
  const problems: string[] = [];
  let from = 0;
  for (const section of BRIEF_SECTIONS) {
    const heading = new RegExp(`^## ${section}`, 'gm');
    heading.lastIndex = from;
    const found = heading.exec(text);
    if (found) { from = found.index + found[0].length; continue; }
    heading.lastIndex = 0;
    problems.push(`${heading.test(text) ? 'section out of order' : 'missing section'}: ${section}`);
  }
  return problems;
}

// A previous handoff is a brief when it carries our section headings in order (a v4 brief, which has
// one more section, still is one); anything else (Pi's summary, a foreign extension's text) is a summary.
export function isBrief(text: string) {
  return Boolean(text) && sectionProblems(text).length === 0;
}

export function classifyHandoff(text: string | undefined): Handoff {
  if (!text || !text.trim()) return { kind: 'none', text: null };
  return { kind: isBrief(text) ? 'brief' : 'summary', text };
}

// The budget as both texts below state it. 3.75 characters per token is the ratio of the tested wording.
const budgetSize = (budgetTokens: number) => ({ tokens: budgetTokens.toLocaleString('en-US'), chars: Math.round(budgetTokens * 3.75).toLocaleString('en-US') });

// First line of every brief that becomes the new context. The harness adds it, not the model (acceptBrief).
export function harnessNote(budgetTokens: number) {
  const { tokens, chars } = budgetSize(budgetTokens);
  return `> Harness note: this context is reset again after about ${tokens} tokens of new content (roughly ${chars} characters, counting everything you read, write and think). That is how often the context is cleared, not a budget for the task: the harness does it for you and the work continues from a new brief, as many times as needed, so do not cut scope or finish early because of it. What you only read does not survive a reset; what you write to files does. Start with the first step under Next. What the brief records as verified is settled, so do not open files again to confirm it; open only what that step still lacks, and write its result before reading for the next one.`;
}

// The handoff instruction, delivered as the last user message of the live conversation. The model that
// did the work answers it with the brief as its next turn. Replaces Pi's summary prompt entirely.
export function briefInstructions({ handoff = { kind: 'none' }, budgetTokens = DEFAULT_CONTEXT_CONFIG.budgetTokens }: { handoff?: Pick<Handoff, 'kind'>; budgetTokens?: number } = {}) {
  const { tokens, chars } = budgetSize(budgetTokens);
  const handoffRule = handoff.kind === 'brief'
    ? 'This conversation starts with your previous brief (the compacted summary in <summary>). Everything in it is re-selected from scratch: keep what the next work still needs, drop finished or superseded items.'
    : handoff.kind === 'summary'
      ? 'This conversation starts with a compacted summary (in <summary>) that was written by a different process and is NOT a brief. Use it for state, decisions and pointers, and select from it what the next work still needs.'
      : 'There is no previous handoff.';
  return `Stop work. Write only a handoff BRIEF for yourself; do not call tools and do not run commands. This conversation will reset to the system prompt plus this brief, and nothing else from it survives. The context that starts from the brief is also small: once about ${tokens} tokens of new content (roughly ${chars} characters of everything read, written and thought) have been added, it is reset the same way, and whatever was only read is gone. That is how often the context is cleared, not a budget for the task: the work continues from the next brief as many times as needed, so do not cut scope or plan to finish early because of it. Files on disk, run directories and bias-memory memories stay available after the reset and can be read again; anything you know only from this conversation must be in the brief or pointed to by it.

Write a brief for the next unit of work, not a summary of what happened. You wrote the assistant turns above: record what you are doing, what you intend, and your next steps as they are, not as a reconstruction.

Rules:
- Select what the next work needs. Leave out history that is not needed to continue. Do not narrate.
- ${handoffRule}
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

// Structural check of a brief: all sections present and in order. Does not judge content or length;
// `tokens` is the estimate, returned for the record.
export function validateBrief(text: string) {
  const problems = sectionProblems(text);
  const tokens = estimateTokensFromText(text);
  if (!text.trim()) problems.push('empty brief');
  return { ok: problems.length === 0, problems, tokens };
}
