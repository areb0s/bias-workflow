// Context policy for the main session: compaction as a brief for the next work, not a summary of the past.
//
// Grounding (see docs/research): NVIDIA "You don't need long context" (arXiv 2611.05306) found the most
// accuracy-preserving compactions are not narratives of the execution history but briefs for further
// execution: (1) the task verbatim, (2) current occupation, intentions and next steps, (3) the artifacts
// relevant to future work, including a decomposed plan and the completion requirements. Anthropic's
// compaction study (arXiv 2610.31778) found summaries silently drop constraints and how-to-work
// instructions far more often than what-to-build specs. Pi's default update prompt accumulates
// ("PRESERVE all existing information"), which grew one session's summaries from 11K to 308K chars.
//
// Measured (v2/experiments/context-brief/results.md): briefs stay at 2-4K tokens regardless of input,
// and user constraints quoted inside the brief regime survived 10 chained compactions verbatim (14/14),
// while Pi's accumulated summary kept 2 of 18 user sentences verbatim at 308K chars. Two defects drove
// prompt v3: (a) at the transition from a Pi summary the first brief had no user sentences to carry, so
// older constraints were lost; (b) the constraints section collected one-off go-aheads and questions.
//
// This module is pure: prompt construction and brief validation. Budget/trigger state lives in
// policy.mjs; user-message harvesting for the transition lives in harvest.mjs.

export const DEFAULT_CONTEXT_CONFIG = Object.freeze({
  budgetTokens: 48000,
  briefMaxTokens: 4000,
  minNewTokensBetweenCompactions: 8000,
  candidateMaxTokens: 6000,
  triggers: Object.freeze({ workflowRunCompleted: true, budget: true }),
  // Per trigger: carry Pi's recent messages (its `compaction.keepRecentTokens` cut) into the new
  // context (true), or keep nothing and let the brief alone carry the work (false). A run that
  // finished is a work boundary with its results on disk; a budget compaction happens mid-work.
  keepRecent: Object.freeze({ workflowRunCompleted: false, budget: true }),
  briefModel: null, // "provider/modelId" to write briefs with; null = the session model
  modelOverrides: {},
});

const isInt = (v) => Number.isSafeInteger(v) && v >= 0;

// Merge a user config over the defaults; invalid fields fall back and are reported.
export function normalizeConfig(raw = {}) {
  const problems = [];
  const out = { ...DEFAULT_CONTEXT_CONFIG, triggers: { ...DEFAULT_CONTEXT_CONFIG.triggers }, keepRecent: { ...DEFAULT_CONTEXT_CONFIG.keepRecent }, modelOverrides: {} };
  for (const key of ['budgetTokens', 'briefMaxTokens', 'minNewTokensBetweenCompactions', 'candidateMaxTokens']) {
    if (raw[key] === undefined) continue;
    if (isInt(raw[key]) && raw[key] > 0) out[key] = raw[key]; else problems.push(`${key} must be a positive safe integer`);
  }
  if (raw.briefModel !== undefined && raw.briefModel !== null) {
    if (typeof raw.briefModel === 'string' && /^[^/\s]+\/[^\s]+$/.test(raw.briefModel)) out.briefModel = raw.briefModel; else problems.push('briefModel must be "provider/modelId" or null');
  }
  if (raw.triggers !== undefined) {
    if (raw.triggers && typeof raw.triggers === 'object' && !Array.isArray(raw.triggers)) {
      for (const key of ['workflowRunCompleted', 'budget']) {
        if (raw.triggers[key] === undefined) continue;
        if (typeof raw.triggers[key] === 'boolean') out.triggers[key] = raw.triggers[key]; else problems.push(`triggers.${key} must be a boolean`);
      }
    } else problems.push('triggers must be an object');
  }
  if (raw.keepRecent !== undefined) {
    if (raw.keepRecent && typeof raw.keepRecent === 'object' && !Array.isArray(raw.keepRecent)) {
      for (const key of ['workflowRunCompleted', 'budget']) {
        if (raw.keepRecent[key] === undefined) continue;
        if (typeof raw.keepRecent[key] === 'boolean') out.keepRecent[key] = raw.keepRecent[key]; else problems.push(`keepRecent.${key} must be a boolean`);
      }
    } else problems.push('keepRecent must be an object');
  }
  if (raw.modelOverrides !== undefined) {
    if (raw.modelOverrides && typeof raw.modelOverrides === 'object' && !Array.isArray(raw.modelOverrides)) {
      for (const [model, o] of Object.entries(raw.modelOverrides)) {
        if (!o || typeof o !== 'object') { problems.push(`modelOverrides.${model} must be an object`); continue; }
        const entry = {};
        for (const key of ['budgetTokens', 'briefMaxTokens']) {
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
// provider-side wrapping) by construction, so it needs no estimate of that prefix. The budget is
// bounded by the window minus Pi's reserve.
export function resolveForModel(config, modelKey, contextWindow, reserveTokens = 16384) {
  const o = (modelKey && config.modelOverrides[modelKey]) || {};
  const budget = o.budgetTokens ?? config.budgetTokens;
  const ceiling = Number.isFinite(contextWindow) && contextWindow > 0 ? Math.max(1, contextWindow - reserveTokens) : Infinity;
  return {
    modelKey: modelKey ?? null,
    budgetTokens: Math.min(budget, ceiling),
    budgetLimitedByWindow: budget > ceiling,
    windowCeiling: ceiling,
    briefMaxTokens: o.briefMaxTokens ?? config.briefMaxTokens,
    minNewTokensBetweenCompactions: config.minNewTokensBetweenCompactions,
    candidateMaxTokens: config.candidateMaxTokens,
    triggers: { ...config.triggers },
    keepRecent: { ...config.keepRecent },
    briefModel: config.briefModel,
  };
}

// Growth trigger. `tokens` is the provider-measured context size now; `baseline` the measured size
// right after the previous compaction (or session start / model switch). Both include the same fixed
// prefix, so the difference is new content only. The window ceiling is the last resort when the
// baseline is unknown or the budget cannot fit.
export function shouldTrigger({ tokens, baseline = null, budgetTokens, windowCeiling = Infinity }) {
  if (!Number.isFinite(tokens)) return { trigger: false, reason: 'unknown-size' };
  if (baseline !== null) {
    const growth = tokens - baseline;
    if (growth > budgetTokens) return { trigger: true, reason: 'over-budget', growth };
  }
  if (tokens > windowCeiling) return { trigger: true, reason: 'window-ceiling' };
  return { trigger: false, reason: 'under-budget', growth: baseline === null ? null : tokens - baseline };
}

export const BRIEF_SECTIONS = ['Task', 'User constraints', 'State', 'Plan and completion criteria', 'Open decisions', 'Pointers'];
export const BRIEF_PROMPT_VERSION = 3;

// A previous handoff is a brief when it carries our section headings in order; anything else (Pi's
// summary, a foreign extension's text) is treated as a summary whose constraint wording is not the user's.
export function isBrief(text) {
  if (!text) return false;
  let last = -1;
  for (const section of BRIEF_SECTIONS) { const i = text.indexOf(`## ${section}`); if (i < 0 || i < last) return false; last = i; }
  return true;
}

export function classifyHandoff(text) {
  if (!text || !text.trim()) return { kind: 'none', text: null };
  return { kind: isBrief(text) ? 'brief' : 'summary', text };
}

// Quoted lines of a brief's "User constraints" section (for carry-forward checks and tests).
export function extractConstraints(briefText) {
  const m = /## User constraints\n([\s\S]*?)(?=\n## |$)/.exec(briefText ?? '');
  if (!m) return [];
  return m[1].split('\n').map((l) => /^- "(.*)"\s*$/.exec(l)).filter(Boolean).map((x) => x[1]);
}

// The brief format. Replaces Pi's summary prompt entirely (not appended).
export function briefInstructions({ briefMaxTokens, handoff = { kind: 'none' }, hasCandidates = false }) {
  const words = Math.round(briefMaxTokens * 0.7);
  const sources = ['every user message in the conversation'];
  if (hasCandidates) sources.push('the earlier user messages in <user-messages>');
  if (handoff.kind === 'brief') sources.push('the "User constraints" section of the previous brief');
  const handoffRule = handoff.kind === 'brief'
    ? 'A previous brief is provided in <previous-brief>. Every quote in its "User constraints" section stays, unchanged, unless a later user message explicitly withdraws it (then keep the withdrawing sentence instead). Everything else in the previous brief is re-selected from scratch: keep what the next work still needs, drop finished or superseded items.'
    : handoff.kind === 'summary'
      ? 'The previous handoff in <previous-summary> was written by a different process and is NOT a brief: its statements about user constraints are paraphrases, not the user\'s words. Use it for state, decisions and pointers only. Rebuild "User constraints" from user messages. When the summary states a constraint and no user sentence for it is available, add the line `- (summary) [the summary\'s wording]` so it is not lost; replace it with the user\'s sentence whenever one appears.'
      : 'There is no previous handoff.';
  return `The messages above are the conversation so far. Write a BRIEF for the next unit of work, not a summary of what happened. Another model will continue the work from this brief plus the files, run directories and memory it points to. It will not see the conversation.

Rules:
- Select what the next work needs. Leave out history that is not needed to continue. Do not narrate.
- User constraints are STANDING instructions the USER wrote (role: user) that keep governing the work after the current step: rules, prohibitions, priorities, preferences, style, scope limits, and decisions that settle a question. NOT constraints: a bare go-ahead or retry ("proceed", "again", "ok", a single letter), greetings, the user's questions (answered ones go under "Decided", open ones under "Waiting on user"), and the request that is the current task (it goes under "Task"). A sentence belongs under constraints only if it would still bind the work after the current task is finished.
- Sources for constraints: ${sources.join('; ')}. Copy each constraint sentence EXACTLY as the user wrote it, in the user's language, in quotation marks, one per line, oldest first. When a user message mixes a constraint with other text, quote only the constraint sentence(s) as a contiguous substring. Do not translate, shorten, merge or restate. A constraint that is only paraphrased counts as lost. Instruction files such as AGENTS.md are pointers, not user constraints.
- ${handoffRule}
- Preserve exact file paths, identifiers, hashes, numbers, commands and error messages.
- Hard limit: about ${words} words in total, but the "User constraints" section is never cut to meet it; shorten the other sections first.

Use this EXACT format:

## Task
- [the current request(s), quoted exactly]

## User constraints
- "[exact user sentence]"
- (one per line; "(none)" only if the user stated none)

## State
- Now: [what is being done at this moment]
- Next: [ordered immediate steps]

## Plan and completion criteria
- [decomposed plan for the remaining work]
- Done when: [what must be true to call the task complete]
- Verified so far: [evidence with ids/hashes/numbers; "(none)" if none]

## Open decisions
- Waiting on user: [questions, one per line; "(none)" if none]
- Decided: [decisions the user already made that must not be re-asked]

## Pointers
- [path | run id | memory id | session entry range] — [what is there]`;
}

function candidatesBlock(candidates) {
  if (!candidates?.length) return '';
  const lines = candidates.map((c) => `[${c.timestamp ?? '?'}] ${c.text}`);
  return `\n\n<user-messages note="earlier user messages no longer in the conversation, oldest first, each truncated">\n${lines.join('\n')}\n</user-messages>`;
}

// Build the model request: serialized conversation, optional previous handoff, optional harvested
// user messages (transition from a non-brief handoff), then the instructions.
// `previousBrief` is accepted for backward compatibility and classified automatically.
export function buildBriefPrompt({ conversationText, previousHandoff, previousBrief, candidates = [], briefMaxTokens }) {
  const handoff = previousHandoff ?? classifyHandoff(previousBrief);
  const tag = handoff.kind === 'brief' ? 'previous-brief' : handoff.kind === 'summary' ? 'previous-summary' : null;
  const prev = tag ? `\n\n<${tag}>\n${handoff.text}\n</${tag}>` : '';
  const cand = handoff.kind === 'brief' ? '' : candidatesBlock(candidates);
  return `<conversation>\n${conversationText}\n</conversation>${prev}${cand}\n\n${briefInstructions({ briefMaxTokens, handoff, hasCandidates: Boolean(cand) })}`;
}

// Rough token estimate consistent with Pi's heuristic (about 4 characters per token).
export const estimateTokensFromText = (text) => Math.ceil((text ?? '').length / 4);

// Structural check of a brief: all sections present, in order, within the cap. Does not judge content.
export function validateBrief(text, { briefMaxTokens }) {
  const problems = [];
  let last = -1;
  for (const section of BRIEF_SECTIONS) {
    const idx = text.indexOf(`## ${section}`);
    if (idx < 0) problems.push(`missing section: ${section}`);
    else if (idx < last) problems.push(`section out of order: ${section}`);
    else last = idx;
  }
  const tokens = estimateTokensFromText(text);
  if (tokens > briefMaxTokens * 1.25) problems.push(`brief is ${tokens} tokens, above the ${briefMaxTokens} cap`);
  if (!text.trim()) problems.push('empty brief');
  return { ok: problems.length === 0, problems, tokens };
}
