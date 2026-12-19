/**
 * bias-workflow extension entry (v2).
 *
 * 1. Context policy: replaces Pi's accumulating compaction summary with a brief for the next unit
 *    of work (src/context/brief.mjs, prompt v5), triggered by an absolute token budget on growth since
 *    the measured baseline (default 24K, per-model overrides). The budget is checked after every
 *    turn: in the middle of a request (tool results in, next model call ahead) the brief is written
 *    at the turn boundary and the run continues from it; at the end of a request Pi's compaction is
 *    started and this extension supplies the brief. The brief is written by the session
 *    model as its next turn in the live conversation (the session's own request, plus the handoff
 *    instruction as the last user message), the way the grounding paper's harness does; not by a
 *    separate call reading a serialized transcript. The new context is the brief alone: the
 *    messages Pi would have kept verbatim are part of the writer's conversation instead. A finished run
 *    does not compact: the main session judges its result with the conversation that produced the
 *    spec still in context. When no brief is produced the compaction is cancelled and stays failed,
 *    whatever triggered it: Pi's default summary is never used. The budget check tries again after
 *    the next turn.
 *    Pi redraws the chat from the model's context after a compaction, so a brief-only compaction
 *    leaves the screen empty; a display-only custom entry (never sent to the model, never read by
 *    a later brief) redraws the last turns there with Pi's own chat components, closed by a
 *    `compact` rule.
 * 2. Workflow launch: `/bias-workflow run <config.json> [--output <dir>]` (user) or the `bias_workflow`
 *    tool (model) validates the config and shows the agreement: a short page in a fixed format,
 *    rendered from the config's `agreement` section (src/agreement.mjs). The full spec stays in the
 *    config file; a config without the section gets the whole spec listed instead. Approval happens
 *    in the chat, not in a dialog. The tool's first `run` call only returns the page and an approval
 *    token bound to the config bytes and output directory (src/approval.mjs); the model presents the
 *    page in the chat as returned. While an item of the page is undecided no token is issued. A second
 *    `run` call with the token launches only when a user message followed the agreement, the config
 *    is unchanged and the token is unused; the launch result quotes that reply. The user command
 *    launches with `--yes` (refused while an item is undecided) and otherwise posts the page into the
 *    chat. The engine runs detached; completion posts the bounded summary (with `mainToVerify`) into
 *    the session.
 *
 * Package on/off is the only switch: there is no `enabled` flag. Config: <project>/.pi/bias-workflow.json
 * then ~/.pi/agent/bias-workflow.json, key `context` (see src/context/policy.mjs).
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { uuidv7 } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { AssistantMessageComponent, convertToLlm, getMarkdownTheme, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { type Component, Container, Spacer } from "@earendil-works/pi-tui";
// Engine modules are plain ESM .mjs (tested without Pi); the extension is glue only.
import { loadContextConfig, createContextPolicy } from "../src/context/policy.mjs";
import { prepareBriefRequest, acceptBrief, lastCompactionSummary, livePrefixOf, modelKeyOf, outputLimitFor, promptTokensOf, recentTurns, replayAssistantTexts, userMessageText, withLivePrefix } from "../src/context/hook.mjs";
import { estimateTokensFromText } from "../src/context/brief.mjs";
import { validateConfig } from "../src/contracts.mjs";
import { renderAgreement } from "../src/agreement.mjs";
import { approvalToken, checkApproval, LAUNCHED, SHOWN } from "../src/approval.mjs";
import { progressLines, readRunProgress } from "../src/progress-view.mjs";
import { answerFor, askClosed, pendingAsks, writeAnswer } from "../src/asks.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(HERE, "..", "src", "cli.mjs");
const ENTRY = "bias-workflow-context";
const RESULT = "bias-workflow-result";
const EARLIER = "bias-workflow-earlier";
const PROGRESS = "bias-workflow";
const PROGRESS_POLL_MS = 2000;

type Policy = ReturnType<typeof createContextPolicy>;
// Shape of a validated workflow config as far as the agreement needs it (contracts.mjs is JS).
type WorkflowConfig = {
  spec: {
    core: {
      intent: string; constraints: string[]; requirements: { id: string; text: string }[];
      decisions?: { question: string; answer: string }[]; facts?: { statement: string; evidence: string[] }[]; assumptions?: string[];
    };
    details: { id: string; text: string }[];
  };
  checks: { id: string; covers: string[] }[];
  objectives: { metric: string; direction: string; minImprovement: number; maxRegression: number }[];
  candidates: { id: string; driver: { command: string[] } }[];
  evaluator: { command: string[] };
  budget: { rounds: number; concurrency: number; jobTimeoutMs: number; jobIdleTimeoutMs?: number; measurementRepeats: number };
  verification?: Record<string, unknown>;
  agreement?: unknown; // validated and rendered by src/agreement.mjs
};
type Launch = { id: string; configFile: string; output: string; pid: number | null; startedAt: string; status: "running" | "completed" | "failed"; exitCode: number | null; restored?: boolean };
// A permission ask relayed from a candidate's Pi (src/asks.mjs, written by src/pi-driver.mjs).
type AskEntry = {
  askFile: string; answerFile: string; jobDir: string; key: string;
  ask: { method?: string; title?: string; options?: string[] | null; message?: string; placeholder?: string | null; prefill?: string | null; role?: string; candidate?: string; job?: string };
};

// True while the process exists (EPERM: it exists but belongs to someone else).
function pidAlive(pid: number | null | undefined): boolean {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

// A full-width rule, optionally with a centred ASCII label: `──────── compact ────────`.
function labelledRule(label: string, color: (text: string) => string): Component {
  return {
    render(width) {
      const room = Math.max(0, width - 2);
      const middle = label && room >= label.length + 4 ? ` ${label} ` : "";
      const left = Math.floor((room - middle.length) / 2);
      return [` ${color("─".repeat(left) + middle + "─".repeat(room - middle.length - left))}`];
    },
    invalidate() {},
  };
}

export default function biasWorkflow(pi: ExtensionAPI): void {
  let policy: Policy | null = null;
  let configProblems: string[] = [];
  const launches = new Map<string, Launch>();

  // Live progress of launched runs: while one is running, every 2 s the journal and the jobs'
  // progress.json files are read (polling, no fs.watch) and shown in a widget below the editor
  // and in the footer status. Display only: nothing here goes to the model or the session.
  let progressTimer: ReturnType<typeof setInterval> | null = null;
  let progressCtx: ExtensionContext | null = null;
  function refreshProgress(): void {
    // Runs restored from an earlier session have no exit handler: they end when summary.json
    // appears or their engine process is gone.
    for (const l of [...launches.values()]) {
      if (!l.restored || l.status !== "running") continue;
      let parsed = false;
      try { JSON.parse(readFileSync(path.join(l.output, "summary.json"), "utf8")); parsed = true; } catch { /* not written yet */ }
      if (parsed || !pidAlive(l.pid)) finishLaunch(l, parsed ? 0 : null);
    }
    const active = [...launches.values()].filter((l) => l.status === "running");
    const ctx = progressCtx;
    if (!active.length) {
      if (progressTimer) { clearInterval(progressTimer); progressTimer = null; }
      try { if (ctx?.hasUI) { ctx.ui.setWidget(PROGRESS, undefined); ctx.ui.setStatus(PROGRESS, undefined); } } catch { /* display only */ }
      return;
    }
    if (!ctx?.hasUI) return;
    // Permission asks of candidates' Pi sessions: each is shown once in this session's UI and the
    // user's answer is written back for the driver. An ask left unanswered keeps the job paused.
    let waiting = 0;
    for (const l of active) {
      let asks: AskEntry[] = [];
      try { asks = pendingAsks(l.output) as AskEntry[]; } catch { /* next tick */ }
      waiting += asks.length;
      for (const entry of asks) {
        if (handled.has(entry.answerFile)) continue;
        handled.add(entry.answerFile);
        askQueue.push(entry);
      }
    }
    if (askQueue.length) void drainAsks();
    try {
      const { lines, running } = progressLines(active.map((l) => ({ id: l.id, view: readRunProgress(l.output) })));
      ctx.ui.setWidget(PROGRESS, lines, { placement: "belowEditor" });
      ctx.ui.setStatus(PROGRESS, `bias-workflow: ${running} running${waiting ? `, 승인 대기 ${waiting}` : ""}`);
    } catch { /* display only; the next tick tries again */ }
  }

  // One dialog at a time, in arrival order.
  const askQueue: AskEntry[] = [];
  const handled = new Set<string>();
  let asking = false;
  async function drainAsks(): Promise<void> {
    if (asking) return;
    asking = true;
    try {
      while (askQueue.length) {
        const entry = askQueue.shift() as AskEntry;
        const ctx = progressCtx;
        if (!ctx?.hasUI) { handled.delete(entry.answerFile); continue; }
        if (askClosed(entry)) continue;
        await askUser(ctx, entry);
      }
    } finally { asking = false; }
  }
  async function askUser(ctx: ExtensionContext, entry: AskEntry): Promise<void> {
    const { ask } = entry;
    const where = [ask.role, ask.candidate, ask.job].filter((part) => typeof part === "string" && part).join("/");
    const title = `bias-workflow 승인 대기${where ? ` [${where}]` : ""}\n${ask.title ?? ""}`;
    const controller = new AbortController();
    const signal = controller.signal;
    // The dialog closes by itself when the ask is answered elsewhere or its job ends.
    const watcher = setInterval(() => { if (askClosed(entry)) controller.abort(); }, 1000);
    watcher.unref?.();
    try {
      const method = ask.method ?? "";
      let result: unknown;
      if (method === "select") result = await ctx.ui.select(title + (ask.message ? `\n${ask.message}` : ""), ask.options ?? [], { signal, blockedKind: "permission" });
      else if (method === "confirm") result = await ctx.ui.confirm(title, ask.message ?? "", { signal });
      else if (method === "input") result = await ctx.ui.input(title, ask.placeholder ?? undefined, { signal });
      else if (method === "editor") result = await ctx.ui.editor(title, ask.prefill ?? undefined);
      else { writeAnswer(entry.answerFile, { cancelled: true }); return; }
      if (signal.aborted || askClosed(entry)) return;
      writeAnswer(entry.answerFile, answerFor(method, result));
    } catch {
      // Not answered: ask again on the next tick unless the ask closed meanwhile.
      if (!signal.aborted) handled.delete(entry.answerFile);
    } finally { clearInterval(watcher); }
  }

  // Ends a launched run: status, progress display, and the bounded summary posted into the session.
  function finishLaunch(record: Launch, code: number | null): void {
    if (record.status !== "running") return;
    const { id, output } = record;
    record.status = code === 0 ? "completed" : "failed"; record.exitCode = code;
    refreshProgress();
    let summary: unknown = null;
    try { summary = JSON.parse(readFileSync(path.join(output, "summary.json"), "utf8")); } catch { /* engine blocked before writing a summary */ }
    const text = summary ? `bias-workflow run ${id} finished (exit ${code}). Summary (bounded; evidence in ${output}/result.json):\n${JSON.stringify(summary, null, 2)}` : `bias-workflow run ${id} ended with exit ${code} and no summary.json; inspect ${output}/events.jsonl.`;
    pi.sendMessage({ customType: RESULT, content: text, display: true, details: { id, output, exitCode: code, summary } }, { deliverAs: "followUp", triggerTurn: true });
  }
  function watchProgress(ctx: ExtensionContext): void {
    progressCtx = ctx;
    if (!progressTimer) { progressTimer = setInterval(refreshProgress, PROGRESS_POLL_MS); progressTimer.unref?.(); }
    refreshProgress();
  }

  function ensurePolicy(ctx: ExtensionContext): Policy {
    const loaded = loadContextConfig({ projectDir: ctx.cwd, homeDir: os.homedir() });
    configProblems = loaded.problems;
    const modelKey = modelKeyOf(ctx.model);
    if (!policy) policy = createContextPolicy(loaded.config, { modelKey });
    else policy.setModel(modelKey);
    return policy;
  }

  // Tool declarations and system prompt of the session's last request, as the provider received them.
  let livePrefix: ReturnType<typeof livePrefixOf> = null;
  pi.on("before_provider_request", (event) => { livePrefix = livePrefixOf(event.payload); });

  pi.on("session_start", (_event, ctx) => {
    progressCtx = ctx;
    // Runs launched by an earlier process of this session that are still running: watch them again
    // so their progress shows and their pending asks reach this UI.
    let restored = 0;
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type !== "custom" || entry.customType !== RESULT) continue;
      const data = entry.data as { kind?: string; id?: string; configFile?: string; output?: string; pid?: number | null; startedAt?: string } | undefined;
      if (data?.kind !== LAUNCHED || !data.id || !data.output || launches.has(data.id)) continue;
      if (existsSync(path.join(data.output, "summary.json")) || !pidAlive(data.pid)) continue;
      launches.set(data.id, { id: data.id, configFile: data.configFile ?? "", output: data.output, pid: data.pid ?? null, startedAt: data.startedAt ?? "", status: "running", exitCode: null, restored: true });
      restored++;
    }
    if (restored) watchProgress(ctx);
    policy = null;
    lastUserText = "";
    livePrefix = null;
    const p = ensurePolicy(ctx);
    // Restore the reference point from this session's records: the last compaction, the last
    // measured baseline after it, and the last measured size so growth since then is carried.
    let lastTokens: number | null = null;
    let restoredBaseline: number | null = null;
    for (const entry of ctx.sessionManager.getEntries()) {
      if (entry.type === "compaction") { p.recordCompaction({ reason: "restored" }); restoredBaseline = null; lastTokens = null; }
      else if (entry.type === "custom" && entry.customType === ENTRY) {
        const data = entry.data as { kind?: string; tokens?: number } | undefined;
        if (data?.kind === "baseline" && Number.isFinite(data.tokens)) { restoredBaseline = data.tokens as number; lastTokens = null; }
      } else if (entry.type === "message" && entry.message.role === "assistant") {
        const u = (entry.message as { usage?: { input: number; output: number; cacheRead: number; cacheWrite: number } }).usage;
        if (u) lastTokens = u.input + u.output + u.cacheRead + u.cacheWrite;
      }
    }
    if (restoredBaseline !== null) p.restore({ baseline: restoredBaseline, lastTokens });
    if (configProblems.length && ctx.hasUI) ctx.ui.notify(`bias-workflow context config: ${configProblems.join("; ")}`, "warning");
  });

  // Baseline measurement: the first assistant response after a compaction (or start / model switch)
  // reports the prompt size the provider counted; minus the user message that is prefix + brief +
  // kept messages. Measured here rather than at turn end so the first turn's work counts as growth.
  let lastUserText = "";
  pi.on("message_end", (event, ctx) => {
    const m = event.message as { role: string; content: unknown; usage?: { input: number; output: number; cacheRead: number; cacheWrite: number }; stopReason?: string };
    if (m.role === "user") { lastUserText = userMessageText(m); return; }
    if (m.role !== "assistant" || !m.usage || m.stopReason === "error" || m.stopReason === "aborted") return;
    const p = ensurePolicy(ctx);
    if (!p.state.baselineProvisional) return;
    const promptTokens = promptTokensOf(m.usage);
    if (promptTokens === null) return;
    const userMessageTokens = estimateTokensFromText(lastUserText);
    const carried = p.state.carriedGrowth;
    const baseline = p.onFirstResponse({ promptTokens, userMessageTokens });
    if (baseline === null) return;
    try { pi.appendEntry(ENTRY, { kind: "baseline", tokens: baseline, promptTokens, userMessageTokens, carriedGrowth: carried, source: "first-response", model: modelKeyOf(ctx.model) }); } catch { /* best effort */ }
  });

  // The brief call, the same for both compaction paths. Returns null when no brief was produced;
  // why is recorded in the session and shown as a warning, followed by `next` (what happens instead).
  async function writeBrief(ctx: ExtensionContext, o: { previousSummary: string | undefined; tokensBefore: number; signal: AbortSignal | undefined; reason: string; next: string }) {
    // The author of the brief is the model that did the work: the session model, continuing its own
    // conversation. A separate writer model is not an option.
    const model = ctx.model;
    // Diagnostics go into the session as custom entries (headless runs have no UI).
    const diag = (data: Record<string, unknown>) => { try { pi.appendEntry(ENTRY, { kind: "brief-diagnostic", reason: o.reason, ...data }); } catch { /* best effort */ } };
    const warn = (text: string) => { if (!o.signal?.aborted && ctx.hasUI) ctx.ui.notify(`bias-workflow: ${text}; ${o.next}`, "warning"); };
    if (!model) { diag({ problem: "no model for the brief" }); warn("no model for the brief"); return null; }
    try {
      // The session's own request plus the instruction: Pi's projection is the list the session's
      // requests are built from, and the fixed prefix is the one its last request was sent with.
      const request = prepareBriefRequest({ preparation: { previousSummary: o.previousSummary }, conversation: ctx.sessionManager.buildSessionProjection().messages });
      const messages = [...convertToLlm(request.messages), { role: "user" as const, content: [{ type: "text" as const, text: request.instruction }], timestamp: Date.now() }];
      diag({ stage: "request", handoff: request.handoff.kind, messages: messages.length, livePrefix: livePrefix !== null, instructionChars: request.instruction.length, model: modelKeyOf(model) });
      // No output cap of ours: the model's own limit applies, lowered only when the window has less room.
      const maxTokens = outputLimitFor({ modelMaxTokens: model.maxTokens, contextWindow: model.contextWindow, inputTokens: o.tokensBefore + estimateTokensFromText(request.instruction) });
      const response = await ctx.modelRegistry.complete(model, { messages }, { ...(maxTokens === undefined ? {} : { maxTokens }), signal: o.signal, sessionId: ctx.sessionManager.getSessionId(), onPayload: (payload: unknown) => withLivePrefix(payload, livePrefix) });
      const text = response.content.filter((c): c is { type: "text"; text: string } => c.type === "text").map((c) => c.text).join("\n");
      const accepted = acceptBrief(text);
      if (!accepted.ok) { diag({ problem: "brief rejected", problems: accepted.problems, stopReason: response.stopReason, toolCalls: response.content.filter((c) => c.type === "toolCall").length, textChars: text.length, head: text.slice(0, 300), usage: response.usage ?? null, maxTokens: maxTokens ?? null }); warn(`brief rejected (${accepted.problems.join("; ")})`); return null; }
      pi.appendEntry(ENTRY, { kind: "brief", handoff: request.handoff.kind, briefTokens: accepted.tokens, tokensBefore: o.tokensBefore, reason: o.reason, model: modelKeyOf(model) });
      // Null makes a compaction that keeps no preceding entries.
      return { summary: accepted.brief!, firstKeptEntryId: request.firstKeptEntryId, usage: response.usage };
    } catch (error) {
      diag({ problem: "brief failed", error: error instanceof Error ? `${error.message}\n${error.stack ?? ""}`.slice(0, 1200) : String(error), aborted: o.signal?.aborted ?? false });
      warn(`brief failed (${error instanceof Error ? error.message : String(error)})`);
      return null;
    }
  }

  // Brief-style compaction. Without a brief the compaction is cancelled for every reason, an
  // overflowed context included: the session stays as it was and Pi's default summary never runs.
  pi.on("session_before_compact", async (event, ctx) => {
    const { preparation, signal } = event;
    const brief = await writeBrief(ctx, { previousSummary: preparation.previousSummary, tokensBefore: preparation.tokensBefore, signal, reason: event.reason, next: "compaction cancelled" });
    if (!brief) return { cancel: true };
    // Pi records the id as given (typed as string, documented as nullable).
    return { compaction: { summary: brief.summary, firstKeptEntryId: brief.firstKeptEntryId as unknown as string, tokensBefore: preparation.tokensBefore, usage: brief.usage } };
  });

  pi.on("session_compact", (event, ctx) => {
    const p = ensurePolicy(ctx);
    const reason = event.reason === "manual" ? "manual" : "over-budget";
    p.recordCompaction({ reason });
    lastUserText = ""; // if the run goes on, the next request has no user message to leave out of the baseline
    if (!event.fromExtension) pi.appendEntry(ENTRY, { kind: "default-summary", reason });
    // The entry holds copies of the text: the renderer gets the entry alone, not the session.
    // Only after a brief: Pi's default compaction keeps its own tail on screen, above the summary.
    if (!event.fromExtension) return;
    try {
      const turns = recentTurns(ctx.sessionManager.getBranch(), event.compactionEntry.firstKeptEntryId);
      if (turns.length) pi.appendEntry(EARLIER, { turns });
    } catch { /* display only */ }
  });

  // The conversation the compaction took off the screen, drawn with Pi's live chat components,
  // with rules between consecutive replies and at the compaction boundary. Always in full:
  // it stands in for the chat, so there is no collapsed form.
  pi.registerEntryRenderer<{ turns: { user: string; assistants?: string[]; assistant?: string }[] }>(EARLIER, (entry, _options, theme) => {
    const turns = entry.data?.turns ?? [];
    if (!turns.length) return undefined;
    const chat = new Container();
    for (const turn of turns) {
      if (turn.user) {
        // Pi puts a blank line before a user message unless the chat is empty; the host already adds one before the entry.
        if (chat.children.length) chat.addChild(new Spacer(1));
        chat.addChild(new UserMessageComponent(turn.user, getMarkdownTheme()));
      }
      // Keep message boundaries, including progress and background-triggered follow-ups.
      // Older persisted entries contain a single `assistant` string instead of `assistants`.
      for (const [index, text] of replayAssistantTexts(turn).entries()) {
        if (index > 0) {
          chat.addChild(new Spacer(1));
          chat.addChild(labelledRule("", (text) => theme.fg("dim", text)));
        }
        chat.addChild(new AssistantMessageComponent({ role: "assistant", content: [{ type: "text", text }], stopReason: "stop" } as ConstructorParameters<typeof AssistantMessageComponent>[0], false, getMarkdownTheme()));
      }
    }
    chat.addChild(new Spacer(1));
    chat.addChild(labelledRule("compact", (text) => theme.fg("dim", text)));
    return chat;
  });

  // A compaction that failed, was cancelled for want of a brief, or had nothing to compact is recorded
  // as evidence. Nothing retries it here: the budget check runs again after the next turn.
  pi.on("session_compact_failed", (event) => {
    try { pi.appendEntry(ENTRY, { kind: "compaction-failed", reason: event.reason, errorMessage: event.errorMessage ?? null, aborted: event.aborted, fromExtension: event.fromExtension }); } catch { /* best effort */ }
  });

  // The budget check, the same at both points below: the context size when growth since the
  // baseline is over the budget, otherwise null.
  function overBudget(ctx: ExtensionContext): number | null {
    const p = ensurePolicy(ctx);
    const tokens = ctx.getContextUsage()?.tokens ?? null;
    if (tokens === null) return null;
    const decision = p.onTokens({ tokens });
    if (decision.reason === "baseline-calibrated") { try { pi.appendEntry(ENTRY, { kind: "baseline", tokens: p.state.baseline, source: "turn-end", model: modelKeyOf(ctx.model) }); } catch { /* best effort */ } }
    return decision.trigger ? tokens : null;
  }

  // In the middle of a request: tool results are in and the next model call is ahead. `ctx.compact()`
  // would abort the run, so the brief is written here and returned as a compaction draft; Pi appends
  // it and builds the next request from it, and the run continues. This path fires none of the
  // compaction events, so what `session_compact` does is done here. Without a brief nothing is
  // returned: the run continues as it was and the next turn checks again.
  pi.on("turn_end", async (event, ctx) => {
    if (event.outcome !== "completed" || event.toolResults.length === 0) return;
    const tokens = overBudget(ctx);
    if (tokens === null) return;
    const branch = ctx.sessionManager.getBranch();
    const brief = await writeBrief(ctx, { previousSummary: lastCompactionSummary(branch), tokensBefore: tokens, signal: ctx.signal, reason: "turn-end", next: "work continues without a compaction" });
    if (!brief) return;
    ensurePolicy(ctx).recordCompaction({ reason: "over-budget" });
    lastUserText = ""; // the next request has no user message to leave out of the baseline
    let turns: ReturnType<typeof recentTurns> = [];
    try { turns = recentTurns(branch, null); } catch { /* display only */ }
    return { entries: [...event.entries, { type: "compaction" as const, summary: brief.summary, firstKeptEntryId: brief.firstKeptEntryId, usage: brief.usage }, ...(turns.length ? [{ type: "custom" as const, customType: EARLIER, data: { turns } }] : [])] };
  });

  // At the end of a request (the last turn has no tool results): Pi's own compaction, which asks
  // `session_before_compact` above for the brief.
  pi.on("agent_settled", (_event, ctx) => {
    if (!ctx.isIdle()) return;
    if (overBudget(ctx) !== null) ctx.compact();
  });

  // The page the user approves. `ready` is false while an item on it is undecided (`open` holds the
  // item numbers): nothing may be launched then. `written` is false for a config without an
  // `agreement` section, which gets the whole spec listed instead of the page.
  type Page = { text: string; ready: boolean; open: number[]; written: boolean };
  function agreementPage(configFile: string, config: WorkflowConfig, output: string, cwd: string): Page {
    if (config.agreement !== undefined) {
      const page = renderAgreement({ configFile, config, cwd }) as { text: string; ready: boolean; open: number[] };
      return { ...page, written: true };
    }
    const spec = config.spec;
    const models = [...config.candidates.map((c) => `${c.id}: ${c.driver.command.join(" ")}`), `evaluator: ${config.evaluator.command.join(" ")}`];
    const v = config.verification ?? {};
    // Without the page the user approves the specification itself, so every requirement, constraint
    // and detail is shown in full: an id list would make them approve text they have not read.
    const list = (items: readonly { id: string; text: string }[]) => (items.length ? items.map((r) => `  - ${r.id}: ${r.text}`) : ["  (none)"]);
    const lines = (items: readonly string[]) => (items.length ? items.map((c) => `  - ${c}`) : ["  (none)"]);
    const decisions = spec.core.decisions ?? [], facts = spec.core.facts ?? [], assumptions = spec.core.assumptions ?? [];
    const text = [
      "이 설정에는 합의서(`agreement`)가 없어 명세 전체를 그대로 보여준다.", "",
      `Config: ${configFile}`, `Output: ${output}`, "",
      `Intent: ${spec.core.intent}`,
      `Constraints (${spec.core.constraints.length}):`, ...lines(spec.core.constraints),
      `Requirements (${spec.core.requirements.length}):`, ...list(spec.core.requirements),
      `Details (${spec.details.length}):`, ...list(spec.details),
      `Decisions, your answers verbatim (${decisions.length}):`, ...lines(decisions.map((d) => `Q: ${d.question}\n    A: ${d.answer}`)),
      `Facts, checked current behavior (${facts.length}):`, ...lines(facts.map((f) => `${f.statement} [${f.evidence.join(", ")}]`)),
      `Assumptions, non-binding (${assumptions.length}):`, ...lines(assumptions),
      `Checks: ${config.checks.map((c) => `${c.id} covers ${c.covers.join("+")}`).join("; ")}`,
      `Objectives: ${config.objectives.map((o) => `${o.metric} ${o.direction} (min +${o.minImprovement}, max regression ${o.maxRegression})`).join("; ")}`,
      `Budget: rounds ${config.budget.rounds}, concurrency ${config.budget.concurrency}, job timeout ${config.budget.jobTimeoutMs} ms, idle timeout ${config.budget.jobIdleTimeoutMs ?? 600000} ms${config.budget.jobIdleTimeoutMs === undefined ? " (default)" : ""}, repeats ${config.budget.measurementRepeats}`,
      `Verification: ${Object.entries(v).map(([k, val]) => `${k}=${JSON.stringify(val)}`).join(", ") || "defaults"}`,
      `Roles: ${models.join("; ")}`, "",
      "Completion: the run ends with artifactVerdict pass/fail/unknown; nothing is applied to the source. The main session verifies summary.mainToVerify itself.",
    ].join("\n");
    return { text, ready: true, open: [], written: false };
  }
  const undecided = (open: readonly number[]) => `agreement item${open.length === 1 ? "" : "s"} ${open.join(", ")} ${open.length === 1 ? "is" : "are"} undecided`;

  type Prepared = { configFile: string; bytes: Buffer; output: string; agreement: string; ready: boolean; open: number[]; written: boolean };
  // Reads and validates the config; returns an error message instead when it cannot be launched.
  function prepare(configArg: string, outputArg: string | undefined, ctx: ExtensionContext): Prepared | string {
    const configFile = path.resolve(ctx.cwd, configArg);
    if (!existsSync(configFile)) return `bias-workflow: config not found: ${configFile}`;
    const bytes = readFileSync(configFile);
    let config: WorkflowConfig;
    try { config = validateConfig(JSON.parse(bytes.toString("utf8"))) as WorkflowConfig; } catch (error) { return `bias-workflow: invalid config: ${error instanceof Error ? error.message : String(error)}`; }
    const output = path.resolve(ctx.cwd, outputArg ?? path.join(os.tmpdir(), `bias-workflow-${uuidv7()}`));
    const page = agreementPage(configFile, config, output, ctx.cwd);
    return { configFile, bytes, output, agreement: page.text, ready: page.ready, open: page.open, written: page.written };
  }

  // Spawns the engine on an approved agreement. `approval` records how it was approved: the token and
  // the user's reply quoted from the chat, or the user command's `--yes`.
  function launch(p: Prepared, ctx: ExtensionContext, approval: { token: string | null; reply: string }): string {
    const { configFile, output, agreement } = p;
    const id = uuidv7();
    const child = spawn(process.execPath, [CLI, "run", "--config", configFile, "--output", output], { cwd: ctx.cwd, detached: process.platform !== "win32", stdio: "ignore", windowsHide: true });
    const record: Launch = { id, configFile, output, pid: child.pid ?? null, startedAt: new Date().toISOString(), status: "running", exitCode: null };
    launches.set(id, record);
    pi.appendEntry(RESULT, { kind: LAUNCHED, ...record, approval: approval.token, approvalReply: approval.reply, agreement });
    child.on("exit", (code) => finishLaunch(record, code));
    child.unref();
    watchProgress(ctx);
    return `bias-workflow: run ${id} started (pid ${record.pid ?? "?"}); output ${output}\nApproved by: ${JSON.stringify(approval.reply)}`;
  }

  const quote = (text: string) => (text.length > 300 ? `${text.slice(0, 300)}…` : text);

  // Model-callable entry. The main session writes the config (spec, checks, candidates, evaluator
  // and the `agreement` page) with its ordinary file tools, then calls `run` twice: the first call
  // returns the page and a token, the model shows the page in the chat as returned, and the second
  // call carries the token after the user has replied (see src/approval.mjs). A page with an
  // undecided item comes back without a token: the user's answers go into the config first.
  const SHOW = "exactly as returned: as markdown, not in a code fence, not shortened or reworded";
  pi.registerTool({
    name: "bias_workflow",
    label: "bias-workflow",
    description: "Run the bias-workflow engine on a workflow config (action run), list runs and the context policy state (status), or validate a config without running it (validate). `run` without `approval` launches nothing: it returns the agreement, a short page rendered from the config's `agreement` section, and an approval token when no item on the page is undecided. Show the page to the user in the chat exactly as returned and wait; only after the user explicitly approves in a reply, call `run` again with the same configFile and `approval: <token>`. The engine then runs detached and its bounded summary with `mainToVerify` arrives as a later message. Nothing is applied to the source by the engine.",
    promptSnippet: "Launch, validate or inspect bias-workflow runs from a config file",
    promptGuidelines: [
      "Use bias_workflow when the user wants a task implemented and verified through the workflow (parallel candidates, trusted checks, transcript replay, cross-family review).",
      "Before writing the config, concretize the request with the user as the bias-workflow skill describes: investigate read-only first, then resolve the fundamental decisions one at a time. Write the config together with its `agreement` section, the short page the user approves (fields and writing rules are in the skill); what is still undecided goes into that section as an open item, not into a choice of your own. Then call action run. It launches nothing and returns the page: show it to the user in the chat exactly as returned (as markdown, not in a code fence, not shortened or reworded) and wait. While an item is undecided no approval token is issued. Call run with `approval: <token>` only when the user's reply explicitly approves; an answer, a question or a requested change is not approval (edit the config, spec and agreement together, and call run without approval again).",
      "When the run's summary arrives, verify every item in summary.mainToVerify yourself before reporting.",
    ],
    parameters: Type.Object({
      action: Type.Union([Type.Literal("run"), Type.Literal("status"), Type.Literal("validate")]),
      configFile: Type.Optional(Type.String({ description: "Workflow config JSON, relative to the session cwd (run, validate)" })),
      output: Type.Optional(Type.String({ description: "Output directory (run); default: a fresh temp directory" })),
      approval: Type.Optional(Type.String({ description: "Token from the previous run call (run); pass it only after the user approved the agreement in the chat" })),
    }),
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      if (params.action === "status") {
        const p = ensurePolicy(ctx);
        const runs = [...launches.values()].map((l) => ({ id: l.id, status: l.status, exitCode: l.exitCode, output: l.output, configFile: l.configFile, startedAt: l.startedAt }));
        const usage = ctx.getContextUsage()?.tokens ?? null;
        const base = p.state.baseline;
        const text = [`context: budget ${p.resolved.budgetTokens} tokens of growth since the baseline; now ${usage ?? "unknown"}; baseline ${base ?? "none"}${p.state.baselineProvisional ? " (provisional)" : ` (${p.state.baselineSource})`}${p.state.carriedGrowth ? `, carried growth ${p.state.carriedGrowth}` : ""}${usage !== null && base !== null ? `, growth ${usage - base}` : ""}; compactions ${p.state.compactions}, last ${p.state.lastReason ?? "none"}`, ...runs.map((r) => `run ${r.id}: ${r.status}${r.exitCode === null ? "" : ` (exit ${r.exitCode})`} → ${r.output}`), ...(configProblems.length ? [`config problems: ${configProblems.join("; ")}`] : [])].join("\n");
        return { content: [{ type: "text", text }], details: { runs, context: p.resolved, state: p.state } };
      }
      if (!params.configFile) return { content: [{ type: "text", text: `bias_workflow ${params.action}: configFile is required` }], details: {}, isError: true };
      if (params.action === "validate") {
        const configFile = path.resolve(ctx.cwd, params.configFile);
        if (!existsSync(configFile)) return { content: [{ type: "text", text: `config not found: ${configFile}` }], details: {}, isError: true };
        try { const config = validateConfig(JSON.parse(readFileSync(configFile, "utf8"))) as WorkflowConfig; const page = agreementPage(configFile, config, "(not run)", ctx.cwd); const state = !page.written ? "no agreement section" : page.ready ? "agreement ready" : `agreement not ready: ${undecided(page.open)}`; return { content: [{ type: "text", text: `valid (${state})\n\n${page.text}` }], details: { valid: true, ready: page.ready, open: page.open } }; }
        catch (error) { return { content: [{ type: "text", text: `invalid config: ${error instanceof Error ? error.message : String(error)}` }], details: { valid: false }, isError: true }; }
      }
      const fail = (text: string) => ({ content: [{ type: "text" as const, text }], details: { started: false }, isError: true });
      if (!params.approval) {
        const p = prepare(params.configFile, params.output, ctx);
        if (typeof p === "string") return fail(p);
        // No token while an item is undecided: there is nothing the user could approve yet.
        if (!p.ready) {
          const text = `bias-workflow: not launched, and no approval token: ${undecided(p.open)}. Show the user the page below ${SHOW}. Then wait for their answers, write them into the config (spec and agreement together) and call bias_workflow run without approval again.\n\n${p.agreement}`;
          return { content: [{ type: "text", text }], details: { started: false, ready: false, open: p.open, output: p.output } };
        }
        const token = approvalToken(p.bytes, p.output);
        pi.appendEntry(RESULT, { kind: SHOWN, token, configFile: p.configFile, output: p.output, timestamp: new Date().toISOString() });
        const show = p.written
          ? `Show the user the page below ${SHOW}. Then wait.`
          : "This config has no `agreement` section, so the whole spec is listed instead of the approval page; add the section (see the bias-workflow skill) and call run again to get the page. Otherwise show the listing below to the user in full, ask whether to launch, and wait.";
        const text = `bias-workflow: not launched yet. ${show} Only after the user's reply explicitly approves, call bias_workflow run with configFile ${JSON.stringify(params.configFile)} and approval "${token}". An answer, a question or a correction is not approval: edit the config (spec and agreement together) and call run without approval again; editing the config invalidates the token. Output: ${p.output}\n\n${p.agreement}`;
        return { content: [{ type: "text", text }], details: { started: false, ready: true, approvalToken: token, output: p.output } };
      }
      const configFile = path.resolve(ctx.cwd, params.configFile);
      if (!existsSync(configFile)) return fail(`bias-workflow: config not found: ${configFile}`);
      const check = checkApproval(ctx.sessionManager.getBranch(), RESULT, params.approval, readFileSync(configFile)) as { ok: true; shown: { configFile: string; output: string }; reply: string } | { ok: false; reason: string };
      if (!check.ok) return fail(`bias-workflow: not launched: ${check.reason}`);
      if (check.shown.configFile !== configFile) return fail(`bias-workflow: not launched: the token was issued for ${check.shown.configFile}, not ${configFile}`);
      if (params.output && path.resolve(ctx.cwd, params.output) !== check.shown.output) return fail(`bias-workflow: not launched: the token was issued for output ${check.shown.output}`);
      const p = prepare(params.configFile, check.shown.output, ctx);
      if (typeof p === "string") return fail(p);
      if (!p.ready) return fail(`bias-workflow: not launched: ${undecided(p.open)}`);
      const msg = launch(p, ctx, { token: params.approval, reply: quote(check.reply) });
      return { content: [{ type: "text", text: `${msg}\nThe summary arrives as a bias-workflow-result message when the run ends; verify its mainToVerify items yourself.` }], details: { started: true } };
    },
  });

  pi.registerCommand("bias-workflow", {
    description: "run <config.json> [--output <dir>] [--yes] | status",
    handler: async (args, ctx) => {
      const argv = (args ?? "").trim().split(/\s+/).filter(Boolean);
      const sub = argv[0];
      const opt = (name: string) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
      if (sub === "run" && argv[1]) {
        const p = prepare(argv[1], opt("--output"), ctx);
        if (typeof p === "string") { ctx.ui.notify(p, "warning"); return; }
        if (!argv.includes("--yes")) {
          // The agreement goes into the chat, where it can be read at length; no dialog.
          const next = p.ready ? `To launch, run /bias-workflow run ${argv.slice(1).join(" ")} --yes` : `It cannot be launched yet: ${undecided(p.open)}. Answer them in the config first.`;
          pi.sendMessage({ customType: RESULT, content: `bias-workflow agreement (not launched). ${next}\n\n${p.agreement}`, display: true, details: { kind: "agreement", configFile: p.configFile, ready: p.ready, open: p.open } });
          return;
        }
        if (!p.ready) { ctx.ui.notify(`bias-workflow: not launched: ${undecided(p.open)}`, "warning"); return; }
        ctx.ui.notify(launch(p, ctx, { token: null, reply: "/bias-workflow run --yes" }), "info");
        return;
      }
      if (sub === "status") {
        const p = ensurePolicy(ctx);
        const lines = [`context: budget ${p.resolved.budgetTokens}, compactions ${p.state.compactions}, last ${p.state.lastReason ?? "none"}`];
        for (const l of launches.values()) lines.push(`run ${l.id}: ${l.status}${l.exitCode === null ? "" : ` (exit ${l.exitCode})`} → ${l.output}`);
        if (configProblems.length) lines.push(`config problems: ${configProblems.join("; ")}`);
        ctx.ui.notify(lines.join("\n"), "info");
        return;
      }
      ctx.ui.notify("usage: /bias-workflow run <config.json> [--output <dir>] [--yes] | status", "info");
    },
  });
}
