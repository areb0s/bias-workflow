/**
 * bias-workflow extension entry: the context policy. The method itself is the skill
 * (skills/bias-workflow/SKILL.md); this extension registers no tool and no command.
 *
 * Context policy: replaces Pi's accumulating compaction summary with a brief for the next unit
 * of work (src/context/brief.mjs, prompt v5), triggered by an absolute token budget on growth since
 * the measured baseline (default 24K, per-model overrides). The budget is checked after every
 * turn: in the middle of a request (tool results in, next model call ahead) the brief is written
 * at the turn boundary and the run continues from it; at the end of a request Pi's compaction is
 * started and this extension supplies the brief. The brief is written by the session
 * model as its next turn in the live conversation (the session's own request, plus the handoff
 * instruction as the last user message), the way the grounding paper's harness does; not by a
 * separate call reading a serialized transcript. The new context is the brief alone: the
 * messages Pi would have kept verbatim are part of the writer's conversation instead. When no
 * brief is produced the compaction is cancelled and stays failed, whatever triggered it: Pi's
 * default summary is never used. The budget check tries again after the next turn.
 * Pi redraws the chat from the model's context after a compaction, so a brief-only compaction
 * leaves the screen empty; a display-only custom entry (never sent to the model, never read by
 * a later brief) redraws the last turns there with Pi's own chat components, closed by a
 * `compact` rule.
 *
 * Package on/off is the only switch: there is no `enabled` flag. Config: <project>/.pi/bias-workflow.json
 * then ~/.pi/agent/bias-workflow.json, key `context` (see src/context/policy.mjs).
 */
import os from "node:os";
import type { ContextWithSystemEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { AssistantMessageComponent, convertToLlm, getMarkdownTheme, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import { type Component, Container, Spacer } from "@earendil-works/pi-tui";
// The context modules are plain ESM .mjs (tested without Pi); the extension is glue only.
import { loadContextConfig, createContextPolicy } from "../src/context/policy.mjs";
import { prepareBriefRequest, acceptBrief, lastCompactionSummary, liveConversation, livePrefixOf, modelKeyOf, promptTokensOf, recentTurns, replayAssistantTexts, userMessageText, withLivePrefix } from "../src/context/hook.mjs";
import { estimateTokensFromText } from "../src/context/brief.mjs";

const ENTRY = "bias-workflow-context";
const EARLIER = "bias-workflow-earlier";

type Policy = ReturnType<typeof createContextPolicy>;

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

  // Message list of the session's last request, and the session's leaf when it was sent.
  let sent: { messages: ContextWithSystemEvent["messages"]; leafId: string | null } | null = null;
  pi.on("context_with_system", (event, ctx) => { sent = { messages: [...event.messages], leafId: ctx.sessionManager.getLeafId() }; });

  pi.on("session_start", (_event, ctx) => {
    policy = null;
    lastUserText = "";
    livePrefix = null;
    sent = null;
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
      // The session's own request plus the instruction: the messages and the fixed prefix are the
      // ones its last request was sent with, followed by what the conversation gained since.
      const request = prepareBriefRequest({ preparation: { previousSummary: o.previousSummary }, conversation: liveConversation(ctx.sessionManager.buildSessionProjection(), sent) });
      const messages = [...convertToLlm(request.messages), { role: "user" as const, content: [{ type: "text" as const, text: request.instruction }], timestamp: Date.now() }];
      diag({ stage: "request", handoff: request.handoff.kind, messages: messages.length, livePrefix: livePrefix !== null, instructionChars: request.instruction.length, model: modelKeyOf(model) });
      // Sent the way the session sends its own requests, so Pi derives the same thinking, effort and output limit.
      const level = pi.getThinkingLevel();
      const response = await ctx.modelRegistry.streamSimple(model, { messages }, { reasoning: level === "off" ? undefined : level, signal: o.signal, sessionId: ctx.sessionManager.getSessionId(), onPayload: (payload: unknown) => withLivePrefix(payload, livePrefix) }).result();
      const text = response.content.filter((c): c is { type: "text"; text: string } => c.type === "text").map((c) => c.text).join("\n");
      const accepted = acceptBrief(text);
      if (!accepted.ok) { diag({ problem: "brief rejected", problems: accepted.problems, stopReason: response.stopReason, toolCalls: response.content.filter((c) => c.type === "toolCall").length, textChars: text.length, head: text.slice(0, 300), usage: response.usage ?? null }); warn(`brief rejected (${accepted.problems.join("; ")})`); return null; }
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
}
