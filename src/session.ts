/**
 * One Cursor agent per DSH session, fed only what is new.
 *
 * - The first send carries the system prompt and the history; later sends carry only the
 *   new user and context text, so Cursor's prompt cache covers the whole conversation.
 * - A DSH tool call keeps the Cursor run alive: the custom tool's `execute` waits until DSH
 *   sends the result back on the next request, so the model sees a normal tool result.
 * - Tools changed mid-session keep the agent: every send carries the current tools, and
 *   system prompt lines that were only added are prepended to the next send. A run waiting
 *   for tool results is cancelled and continued with the new tools.
 * - Anything else that does not match what Cursor saw (compaction, edit, model or param
 *   change, rewritten system prompt, lost run) starts a new agent from the full history, so
 *   correctness never depends on the cache.
 *
 * Calls without a session id, and auxiliary calls (titles, compaction), get a session keyed
 * by their opening, closed once they finish.
 */
import {
  applyWorkingOverrides,
  isRejectedParams,
  modelParams,
  recordParamFallback,
  resolveModelId,
  smallerContext,
  withoutFast,
  type ModelOptionsMap,
  type Param,
} from "./models.ts";
import {
  estimateTranscript,
  fingerprint,
  hash,
  imagesOf,
  incrementText,
  currentTurnImages,
  renderTranscript,
  renderToolSignatures,
  systemPromptAddition,
  textOf,
  toolResultForCursor,
  asObject,
  type Image,
} from "./prompt.ts";
import { compactFinishErrorText, sanitizeDiagnosticMessage, sanitizeErrorCauseChain } from "./diagnostic-sanitize.ts";
import { writeDebugLine } from "./debug-log.ts";
import { cursorFailureCode } from "./overflow.ts";
import { ERROR_CODES, Reply, type StopReason } from "./reply.ts";
import type { Transcript } from "./transcript.ts";
import {
  apiKeyFingerprint,
  awaitClearResumeRecord,
  deleteResumeRecord,
  loadResumeRecord,
  paramsEqual,
  queueResumeCostPatch,
  resumeEnabled,
  saveResumeRecord,
  type ResumeCostPatchContext,
  type SessionResumeV1,
} from "./session-persist.ts";
import {
  safeEmitTurnFinish,
  safeSessionIdPrefix,
  scheduleTurnSummary,
  turnDebugEnabled,
  turnSummaryTokens,
  type TurnCreateReason,
  type TurnFinishStage,
} from "./turn-debug.ts";
import {
  OpenRateLimitExhaustedError,
  OpenServerErrorExhaustedError,
  OpenSqliteBusyExhaustedError,
  openRetryStatsFromError,
  openWithRateLimitRetry,
  type OpenRateLimitStats,
} from "./open-rate-limit.ts";
import { calibrateOverhead, cursorOverhead, runUsage } from "./usage.ts";
import { agentBuiltinTools, filterHostWebTools, logWebToolsModeOnceForDebug } from "./web-tools.ts";

const SLOTS_PER_KEY = 3;
const IDLE_CLOSE_MS = 20 * 60_000;
const PENDING_CLOSE_MS = 60 * 60_000;
/** Test hook. `undefined` restores {@link IDLE_CLOSE_MS}. */
let idleCloseMsForTests: number | undefined;

/** Test hook. */
export function setIdleCloseMsForTests(ms: number | undefined): void {
  idleCloseMsForTests = ms;
}

const HANDOFF_DEBOUNCE_MS = 50;
const CANCEL_WAIT_MS = 15_000;
const ANON_PREFIX = "anon:";

/**
 * Cursor can replay the opening prompt after GetDynamicTools and never reach CallDynamicTool.
 * Its stream does not expose getMcpTools, so the reliable live signal is `onDelta`:
 * `user-message-appended` with the whole prompt again, or a long run of
 * `tool-requests-listed` updates without a host tool call. Six listed tool requests,
 * three discovery-only rounds, repeated assistant text, or two prompt replays without
 * a host tool call is that loop, not a normal lookup.
 */
const DISCOVERY_LOOP_LIMIT = 3;
const PROMPT_REPLAY_LIMIT = 2;
const PROMPT_REPLAY_MIN_CHARS = 1000;
const LISTED_WITHOUT_HOST_LIMIT = 6;
const REPEATED_TEXT_MIN = 40;
const DISCOVERY_LOOP_MESSAGE =
  "Cursor repeated tool discovery without calling a host tool, so this turn was stopped to avoid resending the conversation. Send the message again; if it repeats in a very long chat, start a new chat.";
const DISCOVERY_TOOL_NAMES = new Set(["GetDynamicTools", "getMcpTools", "getMcpToolsToolCall"]);

/** Tool name from a live SDK tool_call, including MCP wrappers whose stream name is only "mcp". */
function streamToolName(msg: any): string {
  if (msg?.type !== "tool_call") return "";
  const args = msg.args && typeof msg.args === "object" ? msg.args : {};
  const nested = [args.toolName, args.name, args.tool].find((value) => typeof value === "string" && value);
  const raw = typeof msg.name === "string" ? msg.name : "";
  if (raw && raw !== "mcp" && raw !== "unknown") return raw;
  if (typeof nested === "string") return nested;
  const blob = JSON.stringify(msg);
  if (/GetDynamicTools|getMcpTools/.test(blob)) return "GetDynamicTools";
  return "";
}

function isDiscoveryToolCall(msg: any): boolean {
  if (msg?.type !== "tool_call") return false;
  const name = streamToolName(msg);
  if (DISCOVERY_TOOL_NAMES.has(name)) return true;
  if (/GetDynamicTools|getMcpTools/.test(JSON.stringify(msg))) return true;
  // SDK 1.6.1 drops unmapped getMcpToolsToolCall payloads: the stream name is
  // "unknown" and the event carries no GetDynamicTools label. A host MCP call
  // arrives as "mcp" with the real tool name, so unknown is discovery here.
  const raw = typeof msg.name === "string" ? msg.name : "";
  return !name && (!raw || raw === "unknown" || raw === "mcp");
}

function isHostToolCall(msg: any): boolean {
  if (msg?.type !== "tool_call" || isDiscoveryToolCall(msg)) return false;
  const name = streamToolName(msg);
  return Boolean(name) && name !== "mcp" && name !== "unknown";
}

function assistantToolNames(msg: any): string[] {
  if (msg?.type !== "assistant") return [];
  const names: string[] = [];
  for (const block of msg.message?.content ?? []) {
    if (block?.type === "tool_use" && block.name) names.push(String(block.name));
  }
  return names;
}

function assistantHasText(msg: any): boolean {
  if (msg?.type !== "assistant") return false;
  return (msg.message?.content ?? []).some((block: any) => block?.type === "text" && block.text);
}

/**
 * Why the host closed a session on purpose. `provider_reload` means a profile edit (model switch,
 * plugin toggle, remote setting) restarted the plugin; the user did not cancel anything.
 */
export type SessionCloseCause = "host_cancel" | "provider_reload";

/**
 * A turn cut short by a provider reload must not read as "Cursor run cancelled": nothing was
 * cancelled by hand, the run was stopped because the plugin instance was replaced.
 */
const RELOAD_INTERRUPTED_MESSAGE =
  "Cursor provider was reloaded because the profile or model settings changed, so this turn was interrupted automatically. Send the message again to continue.";

interface PendingCall {
  id: string;
  name: string;
  args: Record<string, any>;
  handed: boolean;
  resolve: (result: any) => void;
}

/** Cursor agent handle from `@cursor/sdk`; only the methods this plugin uses. */
type CursorAgent = {
  send: (input: unknown, options?: unknown) => Promise<unknown>;
  close?: () => void;
  getUsage?: () => Promise<{ cost?: { chargedCents?: number } }>;
};

/** Stream handle returned by `agent.send`; shape is SDK-internal. */
type CursorRun = {
  stream: () => AsyncIterable<any>;
  wait: () => Promise<any>;
  cancel?: () => unknown;
};

class CursorSession {
  agent: CursorAgent | undefined;
  run: CursorRun | undefined;
  events: any[] = [];
  runDone = true;
  runResult: any | undefined;
  runError: unknown | undefined;
  /** Model calls DSH can see in the current run: its start plus each tool-result handoff. */
  modelCalls = 0;
  /** `tool-requests-listed` onDelta events and summed `callCount` for the current `send` (SDK 1.6.1). */
  sdkToolRequestsListedEvents = 0;
  sdkToolRequestsListedCallSum = 0;
  /** Long `user-message-appended` onDelta updates since the last host tool call (prompt replays). */
  promptReplays = 0;
  /** `tool-requests-listed` onDelta updates since the last host tool call registered. */
  listedWithoutHost = 0;
  /** False for a run that re-delivers tool results: Cursor saw part of that turn twice. */
  runCalibrates = true;
  sentFirst = false;
  pending: PendingCall[] = [];
  /**
   * Tool call ids this session already handed to DSH. Cursor can hand the id of an earlier call
   * again (a retried step does), and DSH treats a repeated id as a protocol violation, so repeats
   * are renamed before DSH sees them.
   */
  private usedCallIds = new Set<string>();
  lastCallAt = 0;
  toolsKey = "";
  toolNames: string[] = [];
  /** The system prompt as Cursor knows it: the first send plus later additions. */
  systemPrompt = "";
  /** Fingerprints of the messages Cursor has seen, including its own replies. */
  seen: string[] = [];
  /** DSH transcript messages included in sends to Cursor for this agent. */
  transcriptMessagesSent = 0;
  /** Last `agent.getUsage().cost.chargedCents` seen on this agent (cumulative billing). */
  lastChargedCentsTotal: number | undefined;
  busy = false;
  closed = false;
  /**
   * Set when a provider reload ran into this session mid-turn: the run is left alone and the turn
   * itself decides whether the session is released (dead turn) or kept warm (the turn survived).
   */
  closeWhenIdle = false;
  /**
   * Why the host closed this session on purpose, so a turn that was cut short can say so instead
   * of the generic "Cursor run cancelled", which reads as if the user had cancelled it.
   */
  closeCause: SessionCloseCause | undefined;
  private wakers: (() => void)[] = [];
  private idleTimer: ReturnType<typeof setTimeout> | undefined;

  readonly key: string;
  readonly signature: string;
  readonly params: Param[] | undefined;

  constructor(key: string, signature: string, params: Param[] | undefined) {
    this.key = key;
    this.signature = signature;
    this.params = params;
  }

  wake(): void {
    const wakers = this.wakers;
    this.wakers = [];
    for (const fn of wakers) fn();
  }

  waitForChange(ms?: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = ms === undefined ? undefined : setTimeout(resolve, ms);
      this.wakers.push(() => {
        if (timer) clearTimeout(timer);
        resolve();
      });
    });
  }

  registerCall(name: string, args: unknown, toolCallId: string | undefined): Promise<any> {
    // A host tool call is progress: any prompt replay or discovery rounds before it were not a loop.
    this.promptReplays = 0;
    this.listedWithoutHost = 0;
    return new Promise((resolve) => {
      this.pending.push({
        id: toolCallId || `call_${name}_${Date.now().toString(36)}_${this.pending.length}`,
        name,
        args: asObject(args),
        handed: false,
        resolve,
      });
      this.lastCallAt = Date.now();
      this.wake();
    });
  }

  /**
   * Make the ids of `calls` unique in this DSH session before handing them to DSH.
   *
   * DSH keeps every tool call id of a session and rejects a repeated one as a protocol error
   * (`PTC dispatch repeats subCallId` in format v4, `tool/code-dispatch-start repeats subCallId`
   * in older ones), while Cursor reuses the id of an earlier call when a step is retried. The first
   * use keeps Cursor's id; later uses get a `-dupN` suffix, and the stored id is the one DSH's tool
   * result is matched against.
   */
  claimCallIds(calls: PendingCall[], history: any[]): void {
    for (const m of history) {
      if (m?.role !== "assistant" || !Array.isArray(m.content)) continue;
      // `history` is the Cursor-shaped transcript: tool calls are `toolCall` blocks there.
      for (const b of m.content) {
        if ((b?.type === "toolCall" || b?.type === "tool-call") && b.id !== undefined && b.id !== null) this.usedCallIds.add(String(b.id));
      }
    }
    for (const call of calls) {
      const base = call.id;
      let id = base;
      for (let n = 2; this.usedCallIds.has(id); n++) id = `${base}-dup${n}`;
      this.usedCallIds.add(id);
      call.id = id;
      if (id !== base) SessionRegistry.debug(`renamed repeated tool call id ${base} -> ${id} key=${this.key.slice(0, 12)}`);
    }
  }

  startRun(run: CursorRun, calibrates = true): void {
    Object.assign(this, { run, events: [], runDone: false, runResult: undefined, runError: undefined, modelCalls: 1, runCalibrates: calibrates });
    void (async () => {
      try {
        const sent = Date.now();
        let waiting = true;
        for await (const msg of run.stream()) {
          if (waiting && msg?.type !== "status") {
            waiting = false;
            SessionRegistry.debug(`first ${msg?.type} key=${this.key.slice(0, 12)} after ${Date.now() - sent}ms`);
          }
          this.events.push(msg);
          this.wake();
        }
      } catch (err) {
        this.runError = err;
      }
      try {
        this.runResult = await run.wait();
      } catch (err) {
        this.runError ??= err;
      }
      this.runDone = true;
      this.wake();
    })();
  }

  touch(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    // A model call that stays silent must not be cancelled by the idle timer: that
    // reports "Cursor run cancelled" for a run the user did not stop. Arm the timer
    // only between turns. A run that is waiting on a DSH tool result is not busy, so
    // it still closes after PENDING_CLOSE_MS.
    if (this.closed || this.busy) return;
    const delay = this.pending.length ? PENDING_CLOSE_MS : (idleCloseMsForTests ?? IDLE_CLOSE_MS);
    const timer = setTimeout(() => {
      if (this.idleTimer === timer) this.idleTimer = undefined;
      if (this.closed || this.busy) {
        if (this.busy) SessionRegistry.debug(`idle close deferred, turn still running key=${this.key.slice(0, 12)}`);
        return;
      }
      SessionRegistry.dropSession(this, "idle_close");
    }, delay);
    this.idleTimer = timer;
    this.idleTimer.unref?.();
  }

  close(cause?: SessionCloseCause): void {
    if (this.closed) return;
    if (cause) this.closeCause = cause;
    this.closed = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    for (const p of this.pending) SessionRegistry.settle(() => p.resolve({ content: [{ type: "text", text: "Cancelled by the host." }], isError: true }));
    this.pending = [];
    SessionRegistry.settle(() => void Promise.resolve(this.run?.cancel?.()).catch(() => {}));
    SessionRegistry.settle(() => this.agent?.close?.());
    this.wake();
  }
}

class SessionRegistry {
  private static readonly sessions = new Map<string, CursorSession[]>();
  private static readonly lastDropReason = new Map<string, "idle_close" | "run_error">();

  static debug(line: string): void {
    writeDebugLine(line);
  }

  static consumeDropReason(sessionKey: string): "idle_close" | "run_error" | undefined {
    const reason = SessionRegistry.lastDropReason.get(sessionKey);
    if (reason) SessionRegistry.lastDropReason.delete(sessionKey);
    return reason;
  }

  static resolveCreateReason(sessionKey: string, signature: string, droppedForFresh: boolean): TurnCreateReason {
    if (droppedForFresh) return "history_or_fingerprint_mismatch";
    const slots = SessionRegistry.slotsFor(sessionKey);
    if (slots.some((x) => !x.closed && x.signature !== signature)) return "model_or_params_changed";
    const drop = SessionRegistry.consumeDropReason(sessionKey);
    if (drop) return drop;
    return "new_session";
  }

  static settle(fn: () => void): void {
    try {
      fn();
    } catch {
      /* best effort */
    }
  }

  static dropSession(s: CursorSession, dropReason?: "idle_close" | "run_error"): void {
    if (dropReason) SessionRegistry.lastDropReason.set(s.key, dropReason);
    s.close();
    const rest = (SessionRegistry.sessions.get(s.key) ?? []).filter((x) => x !== s);
    if (rest.length) SessionRegistry.sessions.set(s.key, rest);
    else SessionRegistry.sessions.delete(s.key);
  }

  static storeSession(s: CursorSession): void {
    const slots = (SessionRegistry.sessions.get(s.key) ?? []).filter((x) => x.signature !== s.signature);
    slots.unshift(s);
    while (slots.length > SLOTS_PER_KEY) slots.pop()?.close();
    SessionRegistry.sessions.set(s.key, slots);
  }

  static closeAllCursorSessions(): void {
    for (const slots of SessionRegistry.sessions.values()) for (const s of slots) s.close();
    SessionRegistry.sessions.clear();
  }

  /**
   * The plugin instance is being replaced (profile edit, model switch, plugin toggle), so nothing
   * here was cancelled by the user. A session whose turn is still running is only marked, because
   * cancelling it would cut a paid run short and report "Cursor run cancelled"; `runTurn` closes it
   * once that turn ends. Everything else is closed right away.
   *
   * A marked session is never reused as a warm agent: it is either closed here or closed by the turn
   * that still owns it, so the next turn opens a new agent against the reloaded plugin instance.
   */
  static releaseSessionsForReload(): void {
    for (const [key, slots] of SessionRegistry.sessions) {
      const kept: CursorSession[] = [];
      for (const s of slots) {
        s.closeCause = "provider_reload";
        if (s.busy) {
          s.closeWhenIdle = true;
          kept.push(s);
        } else {
          s.close("provider_reload");
        }
      }
      if (kept.length) SessionRegistry.sessions.set(key, kept);
      else SessionRegistry.sessions.delete(key);
    }
  }

  /** Test hook. */
  static cursorSessionCount(): number {
    let n = 0;
    for (const slots of SessionRegistry.sessions.values()) n += slots.length;
    return n;
  }

  /** Auxiliary calls (titles, compaction) carry the session id but must not touch its agent. */
  static sessionKeyFor(sessionId: unknown, t: Transcript, purpose?: string): string {
    if (!purpose && typeof sessionId === "string" && sessionId) return sessionId;
    return ANON_PREFIX + hash(`${purpose ?? ""}\n${t.systemPrompt}\n${t.messages.length ? fingerprint(t.messages[0]) : ""}`);
  }

  private static slotsFor(sessionKey: string): CursorSession[] {
    return SessionRegistry.sessions.get(sessionKey) ?? [];
  }

  static findActiveSession(sessionKey: string, signature: string): CursorSession | undefined {
    return SessionRegistry.slotsFor(sessionKey).find((x) => x.signature === signature && !x.closed && !x.busy);
  }

  static hasSlotForSignature(sessionKey: string, signature: string): boolean {
    return SessionRegistry.slotsFor(sessionKey).some((x) => x.signature === signature);
  }
}

type Results = { call: PendingCall; message: any; extra?: string }[];
type Plan = { kind: "fresh" } | { kind: "send"; text: string; images?: Image[] } | { kind: "results"; results: Results };

const sendable = (m: any) => m?.role === "user" || m?.role === "developer";

export interface TurnDeps {
  createAgent: (opts: any) => Promise<any>;
  resumeAgent?: (agentId: string, opts: any) => Promise<any>;
  /** Override tool-restart cancel wait (tests only; production uses {@link CANCEL_WAIT_MS}). */
  cancelWaitMs?: number;
}

async function openAtStageWithRetry<T>(
  opener: () => Promise<T>,
  signal: AbortSignal | undefined,
  stage: TurnFinishStage | undefined,
): Promise<{ value: T; stats: OpenRateLimitStats }> {
  return openWithRateLimitRetry(opener, signal, { stage: stage ?? "open" });
}

class TurnCoordinator {
  static planIncrement(s: CursorSession | undefined, messages: any[]): Plan {
    if (!s || s.closed || !s.sentFirst || messages.length <= s.seen.length) return { kind: "fresh" };
    if (s.seen.some((fp, i) => fingerprint(messages[i]) !== fp)) return { kind: "fresh" };
    const added = messages.slice(s.seen.length);
    const handed = s.pending.filter((p) => p.handed);

    if (handed.length) {
      if (s.runDone) return { kind: "fresh" };
      const results: Results = [];
      let i = 0;
      for (; i < added.length && added[i]?.role === "toolResult"; i++) {
        const call = handed.find((p) => p.id === added[i].toolCallId);
        if (!call || results.some((r) => r.call === call)) return { kind: "fresh" };
        results.push({ call, message: added[i] });
      }
      if (results.length !== handed.length) return { kind: "fresh" };
      const steering = added.slice(i);
      if (!steering.every(sendable)) return { kind: "fresh" };
      const text = steering.map(incrementText).filter(Boolean).join("\n\n");
      if (text) results[results.length - 1].extra = `[The user sent this message while the tool was running]\n${text}`;
      return { kind: "results", results };
    }

    if (!s.runDone || s.pending.length || !added.every(sendable)) return { kind: "fresh" };
    return { kind: "send", text: added.map(incrementText).filter(Boolean).join("\n\n"), images: imagesOf(added) };
  }

  static toolsKeyOf(tools: any[]): string {
    return hash(JSON.stringify(tools.map((t) => [t?.name, t?.description ?? "", t?.parameters ?? {}])));
  }

  /** Point the session at the current tools; returns the send options that carry them. */
  static syncTools(s: CursorSession, tools: any[]): any {
    s.toolsKey = TurnCoordinator.toolsKeyOf(tools);
    s.toolNames = tools.map((t) => t?.name).filter(Boolean);
    const custom: Record<string, any> = {};
    for (const tool of tools) {
      if (!tool?.name) continue;
      custom[tool.name] = {
        description: tool.description || tool.name,
        inputSchema: tool.parameters && typeof tool.parameters === "object" ? tool.parameters : { type: "object", properties: {} },
        execute: (args: unknown, ctx: any) => s.registerCall(tool.name, args, ctx?.toolCallId),
      };
    }
    return Object.keys(custom).length ? { local: { customTools: custom } } : {};
  }

  static signatureOf(modelId: string, params: Param[] | undefined): string {
    return hash(JSON.stringify([modelId, params ?? []]));
  }

  /**
   * Cursor lists the custom tools to the model when a conversation starts and does not announce
   * later ones (measured: the model said a tool added on the second send did not exist).
   */
  static addedToolsNote(s: CursorSession, tools: any[]): string {
    const added = tools.filter((t) => t?.name && !s.toolNames.includes(t.name));
    if (!added.length) return "";
    const names = added.map((t) => t.name).join(", ");
    return `[Tool update: these tools were added and are now available: ${names}. Call them directly with CallDynamicTool using these signatures; do not call GetDynamicTools for them.]\n${renderToolSignatures(added)}`;
  }

  static async openSession(
    key: string,
    modelId: string,
    params: Param[] | undefined,
    t: Transcript,
    apiKey: string,
    cwd: string,
    purpose: string | undefined,
    deps: TurnDeps,
  ): Promise<CursorSession> {
    const s = new CursorSession(key, TurnCoordinator.signatureOf(modelId, params), params);
    s.systemPrompt = t.systemPrompt;
    logWebToolsModeOnceForDebug();
    const { local } = TurnCoordinator.syncTools(s, t.tools);
    s.agent = await deps.createAgent({
      model: { id: modelId, ...(params?.length ? { params } : {}) },
      apiKey,
      // DSH tools are MCP custom tools; optional Cursor webSearch/webFetch when enabled.
      tools: agentBuiltinTools(purpose),
      local: { cwd, settingSources: [], customTools: local?.customTools },
    });
    SessionRegistry.storeSession(s);
    return s;
  }

  static hydrateFromRecord(
    record: SessionResumeV1,
    sessionKey: string,
    signature: string,
    params: Param[] | undefined,
  ): CursorSession {
    const s = new CursorSession(sessionKey, signature, params);
    s.sentFirst = record.sentFirst;
    s.systemPrompt = record.systemPrompt;
    s.toolsKey = record.toolsKey;
    s.toolNames = [...record.toolNames];
    s.seen = [...record.seen];
    s.transcriptMessagesSent = record.seen.length;
    if (record.lastChargedCentsTotal !== undefined) s.lastChargedCentsTotal = record.lastChargedCentsTotal;
    return s;
  }

  static resumeRecordFromSession(
    s: CursorSession,
    sessionKey: string,
    requestedSignature: string,
    cwd: string,
    fingerprintKey: string,
  ): SessionResumeV1 | undefined {
    const agentId = (s.agent as { agentId?: string } | undefined)?.agentId;
    if (!agentId) return undefined;
    return {
      requestedSignature,
      sessionKey,
      agentId,
      cwd,
      effectiveParams: s.params,
      systemPrompt: s.systemPrompt,
      toolsKey: s.toolsKey,
      toolNames: [...s.toolNames],
      seen: [...s.seen],
      sentFirst: s.sentFirst,
      updatedAt: Date.now(),
      apiKeyFingerprint: fingerprintKey,
    };
  }

  static async resumeExistingAgent(
    s: CursorSession,
    record: SessionResumeV1,
    modelId: string,
    params: Param[] | undefined,
    apiKey: string,
    cwd: string,
    deps: TurnDeps,
  ): Promise<void> {
    if (!deps.resumeAgent) throw new Error("resumeAgent is not configured");
    logWebToolsModeOnceForDebug();
    s.agent = await deps.resumeAgent(record.agentId, {
      model: { id: modelId, ...(params?.length ? { params } : {}) },
      apiKey,
      tools: agentBuiltinTools(undefined),
      local: { cwd, settingSources: [] },
    });
  }

  /**
   * Cursor fixes a run's tools when it starts. Cancel the waiting run and deliver its tool
   * results in a follow-up send that carries the new tools. False if the run would not stop.
   */
  static async continueWithNewTools(
    s: CursorSession,
    results: Results,
    tools: any[],
    note: string,
    send: (s: CursorSession, text: string, images: Image[] | undefined, options: any) => Promise<CursorRun>,
    afterStartRun?: () => void,
    cancelWaitMs: number = CANCEL_WAIT_MS,
  ): Promise<boolean> {
    SessionRegistry.settle(() => void Promise.resolve(s.run?.cancel?.()).catch(() => {}));
    const deadline = Date.now() + cancelWaitMs;
    while (!s.runDone && Date.now() < deadline) await s.waitForChange(deadline - Date.now());
    if (!s.runDone) return false;
    for (const p of s.pending) SessionRegistry.settle(() => p.resolve({ content: [{ type: "text", text: "Delivered in the next message." }], isError: false }));
    s.pending = [];
    const parts = ["[Tool results for your last tool calls. The run was restarted because the host's tools or system prompt changed; the tools on this request are current.]"];
    for (const r of results) {
      parts.push(`### ${r.call.name} (${r.call.id})${r.message.isError ? " [error]" : ""}\n${textOf(r.message.content) || "(no output)"}`);
      if (r.extra) parts.push(r.extra);
    }
    if (note) parts.push(note);
    const added = TurnCoordinator.addedToolsNote(s, tools);
    if (added) parts.push(added);
    parts.push("Continue the task.");
    const run = await send(s, parts.join("\n\n"), imagesOf(results.map((r) => r.message)), TurnCoordinator.syncTools(s, tools));
    s.startRun(run, false);
    afterStartRun?.();
    return true;
  }

  /** Run one DSH model call on a persistent Cursor session; every chunk goes to `reply`. */
  static async runTurn(opts: {
    model: { id: string; cursorParameters?: unknown };
    transcript: Transcript;
    reasoning?: string;
    signal?: AbortSignal;
    apiKey: string | undefined;
    sessionKey: string;
    cwd: string;
    modelOptions?: ModelOptionsMap;
    deps: TurnDeps;
    reply: Reply;
    purpose?: string;
  }): Promise<void> {
    const { model, apiKey, sessionKey, cwd, deps, reply, signal, purpose } = opts;
    const t = opts.transcript;
    const turnTools = filterHostWebTools(t.tools, purpose);
    const turnTranscript: Transcript = { systemPrompt: t.systemPrompt, tools: turnTools, messages: t.messages };
    const modelId = resolveModelId(model.id);

    let stage: TurnFinishStage | undefined;
    let turnErr: unknown;
    let sdkStatus: string | undefined;
    let turnFailureCode: string | undefined;
    let turnFinishMessage: string | undefined;
    let turnErrorName: string | undefined;
    let turnErrCode: string | undefined;
    let rateLimitAttempts: number | undefined;
    let rateLimitWaitMs: number | undefined;
    let sqliteBusyAttempts: number | undefined;
    let sqliteBusyWaitMs: number | undefined;
    let serverErrorAttempts: number | undefined;
    let serverErrorWaitMs: number | undefined;
    let turnDeltaMessages = 0;
    let turnUsageCallsForSummary = 1;
    const turnStarted = Date.now();
    let turnReason: TurnCreateReason = "new_session";
    let agentReused = false;
    let turnEndedStop = false;
    let resumeCostPatchCtx: ResumeCostPatchContext | undefined;
    let scheduleSummary = false;

    const finishTurn = (reason: StopReason, errorMessage?: string, code?: string): void => {
      if (reason === "error" || reason === "aborted") {
        turnFailureCode = cursorFailureCode(reason, errorMessage, code);
        turnFinishMessage = errorMessage;
      }
      reply.finish(reason, errorMessage, code);
    };

    const noteTurnErr = (err: unknown): void => {
      turnErr = err;
      if (err instanceof Error) turnErrorName = err.name;
      if (typeof err === "object" && err !== null && "code" in err) {
        const code = (err as { code?: unknown }).code;
        if (typeof code === "string") turnErrCode = code;
      }
    };

    let s: CursorSession | undefined;
    let requestedSignature = "";
    let signature = "";
    let keyFp = "";
    let requestedParams: Param[] | undefined;
    let params: Param[] | undefined;
    let dropResumeRecord = () => {};
    let clearResumeCheckpoint = async (): Promise<boolean> => true;
    let abortIfCheckpointRemains = async (): Promise<boolean> => false;
    let send = async (_s: CursorSession, _text: string, _images: Image[] | undefined, _sendOptions: any): Promise<CursorRun> => {
      throw new Error("send before init");
    };
    let sendFirst = async (_s: CursorSession) => {};
    const onAbort = () => s?.wake();

    const applyOpenRetryStats = (stats: OpenRateLimitStats): void => {
      rateLimitAttempts = stats.rateLimitAttempts || undefined;
      rateLimitWaitMs = stats.rateLimitWaitMs || undefined;
      sqliteBusyAttempts = stats.sqliteBusyAttempts || undefined;
      sqliteBusyWaitMs = stats.sqliteBusyWaitMs || undefined;
      serverErrorAttempts = stats.serverErrorAttempts || undefined;
      serverErrorWaitMs = stats.serverErrorWaitMs || undefined;
    };

    const openSessionRetrying = async (
      opener: () => Promise<CursorSession>,
    ): Promise<CursorSession> => {
      try {
        const { value, stats } = await openAtStageWithRetry(opener, signal, stage);
        applyOpenRetryStats(stats);
        return value;
      } catch (err) {
        const partial = openRetryStatsFromError(err);
        if (partial) applyOpenRetryStats(partial);
        throw err;
      }
    };

    try {
      if (!apiKey) {
        finishTurn(
          "error",
          "No Cursor API key. Store CURSOR_API_KEY in DSH credentials or export it before launching DSH.",
          ERROR_CODES.missingKey,
        );
        return;
      }
      scheduleSummary = true;

    requestedParams = modelParams(model, opts.reasoning, modelId, opts.modelOptions);
    requestedSignature = TurnCoordinator.signatureOf(modelId, requestedParams);
    params = applyWorkingOverrides(modelId, requestedParams, opts.modelOptions);
    signature = TurnCoordinator.signatureOf(modelId, params);
    keyFp = apiKeyFingerprint(apiKey);

    const transcriptTokens = () => estimateTranscript(t.systemPrompt, turnTools, t.messages, reply.content);
    const contextTokens = () => transcriptTokens() + cursorOverhead(modelId);

    dropResumeRecord = () => deleteResumeRecord(sessionKey, requestedSignature);
    clearResumeCheckpoint = async (): Promise<boolean> => {
      if (!deps.resumeAgent || !resumeEnabled() || sessionKey.startsWith(ANON_PREFIX)) return true;
      return awaitClearResumeRecord(sessionKey, requestedSignature);
    };
    abortIfCheckpointRemains = async (): Promise<boolean> => {
      stage = "checkpoint";
      if (await clearResumeCheckpoint()) return false;
      SessionRegistry.debug(`resume checkpoint clear incomplete key=${sessionKey.slice(0, 12)}`);
      if (s) SessionRegistry.dropSession(s, "run_error");
      dropResumeRecord();
      finishTurn("error", "Resume checkpoint could not be cleared", ERROR_CODES.error);
      return true;
    };

    const withToolRequestsDelta = (sess: CursorSession, sendOptions: any): any => {
      sess.sdkToolRequestsListedEvents = 0;
      sess.sdkToolRequestsListedCallSum = 0;
      sess.promptReplays = 0;
      sess.listedWithoutHost = 0;
      const base = sendOptions && typeof sendOptions === "object" ? sendOptions : {};
      const prev = base.onDelta;
      return {
        ...base,
        onDelta: (args: { update?: { type?: string; callCount?: number; userMessage?: { text?: unknown } } }) => {
          const update = args?.update;
          if (update?.type === "tool-requests-listed") {
            sess.sdkToolRequestsListedEvents += 1;
            if (typeof update.callCount === "number") sess.sdkToolRequestsListedCallSum += update.callCount;
            if (!sess.pending.length) sess.listedWithoutHost += 1;
            sess.wake();
          } else if (update?.type === "user-message-appended") {
            const text = update.userMessage?.text;
            if (typeof text === "string" && text.length >= PROMPT_REPLAY_MIN_CHARS) {
              sess.promptReplays += 1;
              sess.wake();
            }
          }
          try {
            const r = prev?.(args);
            if (r && typeof (r as Promise<void>).then === "function") void (r as Promise<void>).catch(() => {});
          } catch {
            /* host onDelta must not break the turn */
          }
        },
      };
    };
    send = async (sess: CursorSession, text: string, images: Image[] | undefined, sendOptions: any): Promise<CursorRun> => {
      if (!sess.agent) throw new Error("Cursor agent is not initialized");
      return sess.agent.send(images?.length ? { text, images } : text, withToolRequestsDelta(sess, sendOptions)) as Promise<CursorRun>;
    };
    sendFirst = async (sess: CursorSession) => {
      sess.sentFirst = true;
      stage = "sendFirst";
      sess.startRun(
        await send(
          sess,
          renderTranscript(t.systemPrompt, t.messages, purpose, turnTools),
          currentTurnImages(t.messages),
          {},
        ),
      );
      stage = "run";
    };

    s = SessionRegistry.findActiveSession(sessionKey, signature);
    let diskRecord: SessionResumeV1 | undefined;
    let resumed = false;
    let resumeFailed = false;

    if (
      !s &&
      deps.resumeAgent &&
      resumeEnabled() &&
      !sessionKey.startsWith(ANON_PREFIX) &&
      !SessionRegistry.hasSlotForSignature(sessionKey, signature)
    ) {
      const record = loadResumeRecord(sessionKey, requestedSignature);
      if (record) {
        if (record.cwd !== cwd) dropResumeRecord();
        else if (record.apiKeyFingerprint !== keyFp) dropResumeRecord();
        else if (!paramsEqual(record.effectiveParams, params)) dropResumeRecord();
        else {
          diskRecord = record;
          s = TurnCoordinator.hydrateFromRecord(record, sessionKey, signature, params);
          SessionRegistry.storeSession(s);
          s.busy = true;
        }
      }
    }

    let plan = TurnCoordinator.planIncrement(s, t.messages);
    let note = "";
    if (s && plan.kind !== "fresh") {
      const addition = systemPromptAddition(s.systemPrompt, t.systemPrompt);
      if (addition === undefined) plan = { kind: "fresh" };
      else note = addition;
    }

    if (s && !s.agent && diskRecord) {
      if (plan.kind === "fresh") {
        SessionRegistry.dropSession(s);
        dropResumeRecord();
        s = undefined;
        diskRecord = undefined;
      } else {
        stage = "checkpoint";
        if (await clearResumeCheckpoint()) {
          try {
            stage = "resume";
            await TurnCoordinator.resumeExistingAgent(s, diskRecord, modelId, params, apiKey, cwd, deps);
            resumed = true;
          } catch (err) {
            SessionRegistry.debug(`resumeAgent failed key=${sessionKey.slice(0, 12)}: ${err instanceof Error ? err.message : String(err)}`);
            SessionRegistry.dropSession(s);
            dropResumeRecord();
            s = undefined;
            diskRecord = undefined;
            resumeFailed = true;
          }
        } else {
          SessionRegistry.debug(`resume checkpoint clear incomplete key=${sessionKey.slice(0, 12)}`);
          SessionRegistry.dropSession(s);
          dropResumeRecord();
          s = undefined;
          diskRecord = undefined;
          resumeFailed = true;
        }
      }
    }

    SessionRegistry.debug(`turn key=${sessionKey.slice(0, 12)} msgs=${t.messages.length} seen=${s?.seen.length ?? "-"} plan=${plan.kind}`);
    let droppedForFresh = false;
    const priorSeen = s?.seen.length ?? 0;
    if (s && plan.kind === "fresh") {
      droppedForFresh = true;
      SessionRegistry.dropSession(s);
      if (diskRecord) dropResumeRecord();
      s = undefined;
    }

    turnReason = resumed
      ? "resumed_from_disk"
      : resumeFailed
        ? "resume_fallback"
        : s && plan.kind !== "fresh"
          ? "reused"
          : SessionRegistry.resolveCreateReason(sessionKey, signature, droppedForFresh);
    agentReused = turnReason === "reused";

    let freshRun = false;
    let emitted = false;
    signal?.addEventListener?.("abort", onAbort, { once: true });

    const resumeFreshFallback = async () => {
      SessionRegistry.dropSession(s!);
      dropResumeRecord();
      agentReused = false;
      turnReason = "resume_fallback";
      resumed = false;
      stage = "open";
      s = await openSessionRetrying(() =>
        TurnCoordinator.openSession(sessionKey, modelId, params, turnTranscript, apiKey, cwd, purpose, deps),
      );
      s.busy = true;
      if (await abortIfCheckpointRemains()) return;
      await sendFirst(s);
      turnDeltaMessages = t.messages.length;
      freshRun = true;
    };

      if (!s || plan.kind === "fresh") {
        const started = Date.now();
        stage = "open";
        s = await openSessionRetrying(() =>
          TurnCoordinator.openSession(sessionKey, modelId, params, turnTranscript, apiKey, cwd, purpose, deps),
        );
        const created = Date.now();
        s.busy = true;
        if (await abortIfCheckpointRemains()) return;
        await sendFirst(s);
        turnDeltaMessages = t.messages.length;
        SessionRegistry.debug(`fresh key=${sessionKey.slice(0, 12)} create=${created - started}ms send=${Date.now() - created}ms chars=${renderTranscript(t.systemPrompt, t.messages, purpose, turnTools).length} tools=${turnTools.length}`);
        freshRun = true;
      } else if (plan.kind === "send") {
        s.busy = true;
        turnDeltaMessages = Math.max(0, t.messages.length - priorSeen);
        const text = [note, TurnCoordinator.addedToolsNote(s, turnTools), plan.text].filter(Boolean).join("\n\n");
        try {
          if (await abortIfCheckpointRemains()) return;
          stage = "send";
          s.startRun(await send(s, text, plan.images, TurnCoordinator.syncTools(s, turnTools)));
          stage = "run";
        } catch (err) {
          if (resumed && !emitted) {
            await resumeFreshFallback();
          } else throw err;
        }
        s.systemPrompt = t.systemPrompt;
      } else if (plan.kind === "results" && (note || s.toolsKey !== TurnCoordinator.toolsKeyOf(turnTools))) {
        s.busy = true;
        SessionRegistry.debug(`tools or system prompt changed mid-run key=${sessionKey.slice(0, 12)}`);
        if (await abortIfCheckpointRemains()) return;
        stage = "send";
        if (
          await TurnCoordinator.continueWithNewTools(
            s,
            plan.results,
            turnTools,
            note,
            send,
            () => {
              stage = "run";
            },
            deps.cancelWaitMs ?? CANCEL_WAIT_MS,
          )
        ) {
          s.systemPrompt = t.systemPrompt;
        } else {
          SessionRegistry.dropSession(s);
          dropResumeRecord();
          agentReused = false;
          turnReason = "history_or_fingerprint_mismatch";
          stage = "open";
          s = await openSessionRetrying(() =>
            TurnCoordinator.openSession(sessionKey, modelId, params, turnTranscript, apiKey, cwd, purpose, deps),
          );
          s.busy = true;
          if (await abortIfCheckpointRemains()) return;
          await sendFirst(s);
          turnDeltaMessages = t.messages.length;
          freshRun = true;
        }
      } else {
        s.busy = true;
        s.modelCalls++;
        for (const r of plan.results) {
          s.pending = s.pending.filter((p) => p !== r.call);
          r.call.resolve(toolResultForCursor(r.message, r.extra));
        }
      }
      if (s) s.transcriptMessagesSent += turnDeltaMessages;
      s.touch();
      // What Cursor has now seen; this call's reply is appended when it ends.
      s.seen = t.messages.map(fingerprint);

      let discoveryRounds = 0;
      let discoveryOpen = false;
      let textAfterDiscovery = false;
      const discoveryCallIds = new Set<string>();
      let assistantBurst = "";
      let lastAssistantBurst = "";
      let sameAssistantBursts = 0;
      let seenListedEvents = s.sdkToolRequestsListedEvents;
      const closeAssistantBurst = () => {
        const text = assistantBurst.trim();
        assistantBurst = "";
        if (text.length < REPEATED_TEXT_MIN) return;
        if (text === lastAssistantBurst) sameAssistantBursts++;
        else {
          lastAssistantBurst = text;
          sameAssistantBursts = 1;
        }
      };
      const repeatedAssistantLoop = () => sameAssistantBursts >= DISCOVERY_LOOP_LIMIT;
      const noteDiscovery = () => {
        if (discoveryOpen && textAfterDiscovery) discoveryRounds++;
        else if (!discoveryOpen) discoveryRounds++;
        discoveryOpen = true;
        textAfterDiscovery = false;
      };
      const noteHostTool = () => {
        discoveryRounds = 0;
        discoveryOpen = false;
        textAfterDiscovery = false;
        discoveryCallIds.clear();
        assistantBurst = "";
        lastAssistantBurst = "";
        sameAssistantBursts = 0;
        if (s) {
          s.promptReplays = 0;
          s.listedWithoutHost = 0;
        }
      };
      for (;;) {
        while (s.events.length) {
          const msg = s.events.shift();
          const assistantNames = assistantToolNames(msg);
          if (assistantNames.some((name) => !DISCOVERY_TOOL_NAMES.has(name))) noteHostTool();
          else if (assistantNames.length > 0 && assistantNames.every((name) => DISCOVERY_TOOL_NAMES.has(name))) {
            // A later assistant message is a new discovery round even when its text arrives in the same event.
            if (discoveryOpen) textAfterDiscovery = true;
            noteDiscovery();
          }
          else if (assistantHasText(msg) && discoveryOpen) textAfterDiscovery = true;
          if (msg?.type === "tool_call" && msg.status !== "completed" && msg.status !== "error") {
            const callId = msg.call_id == null ? "" : String(msg.call_id);
            if (isDiscoveryToolCall(msg)) {
              if (!callId || !discoveryCallIds.has(callId)) {
                if (callId) discoveryCallIds.add(callId);
                noteDiscovery();
              }
            } else if (isHostToolCall(msg)) noteHostTool();
          }
          if (msg?.type === "thinking") {
            closeAssistantBurst();
            reply.thinking(msg.text);
            emitted ||= Boolean(msg.text);
          } else if (msg?.type === "assistant") {
            for (const b of msg.message?.content ?? []) {
              if (b?.type === "text" && b.text) {
                assistantBurst += b.text;
                reply.text(b.text);
                emitted = true;
              }
            }
          }
        }
        if (s.sdkToolRequestsListedEvents !== seenListedEvents) {
          seenListedEvents = s.sdkToolRequestsListedEvents;
          closeAssistantBurst();
        }
        if (s.pending.length) noteHostTool();
        const replayLoop = s.promptReplays >= PROMPT_REPLAY_LIMIT;
        const listedLoop = s.listedWithoutHost >= LISTED_WITHOUT_HOST_LIMIT;
        if (
          (discoveryRounds >= DISCOVERY_LOOP_LIMIT || repeatedAssistantLoop() || replayLoop || listedLoop) &&
          !s.pending.length &&
          !s.runDone
        ) {
          SessionRegistry.debug(
            `discovery loop key=${sessionKey.slice(0, 12)} rounds=${discoveryRounds} replays=${s.promptReplays} listed=${s.listedWithoutHost} repeats=${sameAssistantBursts}`,
          );
          dropResumeRecord();
          SessionRegistry.dropSession(s, "run_error");
          return finishTurn("error", DISCOVERY_LOOP_MESSAGE);
        }
        if (signal?.aborted) {
          dropResumeRecord();
          // A reload-triggered teardown marks the session before DSH aborts the call; nothing here
          // was cancelled by hand, so say what actually happened.
          const reloaded = s.closeCause === "provider_reload";
          SessionRegistry.dropSession(s, "run_error");
          return finishTurn("aborted", reloaded ? RELOAD_INTERRUPTED_MESSAGE : undefined);
        }

        const fresh = s.pending.filter((p) => !p.handed);
        if (fresh.length) {
          // Parallel calls arrive a few ms apart; hand them to DSH together.
          const wait = s.lastCallAt + HANDOFF_DEBOUNCE_MS - Date.now();
          if (wait > 0) {
            stage = "run";
            await s.waitForChange(wait);
            continue;
          }
          for (const p of fresh) p.handed = true;
          s.claimCallIds(fresh, t.messages);
          reply.toolCalls(fresh.map((p) => ({ id: p.id, name: p.name, arguments: p.args })));
          // Cursor reports usage only when the run ends; a mid-run estimate would count as spend.
          reply.finish("toolUse");
          s.seen.push(fingerprint(reply.message));
          dropResumeRecord();
          return;
        }

        if (!s.runDone) {
          stage = "run";
          await s.waitForChange();
          continue;
        }

        const result = s.runResult;
        const status = result?.status ?? (s.runError ? "error" : "finished");
        sdkStatus = typeof status === "string" ? status : String(status);
        if (status === "finished") {
          // SDK 1.6.1: one cumulative `usage` per run. `tool-requests-listed` also arrives on visible MCP tool
          // paths (live dsh: listed 2/2 with diag_echo executed); then modelCalls >= 2 already blocks calibration.
          // When events > 0, skip calibrateOverhead and pass usageCalls > 1 into runUsage (max(modelCalls, 2)).
          const hidden = s.sdkToolRequestsListedEvents > 0;
          const usageCalls = hidden ? Math.max(s.modelCalls, 2) : s.modelCalls;
          turnUsageCallsForSummary = usageCalls;
          reply.usage = runUsage(result?.usage, usageCalls, contextTokens());
          if (s.modelCalls === 1 && s.runCalibrates && !hidden) calibrateOverhead(modelId, result?.usage, transcriptTokens());
          s.run = undefined;
          reply.finish("stop");
          s.seen.push(fingerprint(reply.message));
          if (resumeEnabled() && deps.resumeAgent && !sessionKey.startsWith(ANON_PREFIX)) {
            const rec = TurnCoordinator.resumeRecordFromSession(s, sessionKey, requestedSignature, cwd, keyFp);
            if (rec) {
              const gen = saveResumeRecord(sessionKey, requestedSignature, rec);
              if (gen >= 0) {
                resumeCostPatchCtx = {
                  sessionKey,
                  requestedSignature,
                  generation: gen,
                  agentId: rec.agentId,
                  updatedAt: rec.updatedAt,
                };
              }
            }
          }
          turnEndedStop = true;
          if (sessionKey.startsWith(ANON_PREFIX)) SessionRegistry.dropSession(s);
          return;
        }

        const error = result?.error?.message ?? (s.runError instanceof Error ? s.runError.message : s.runError ? String(s.runError) : undefined);
        let lower: Param[] | undefined;
        if (freshRun && !emitted && s.modelCalls === 1 && isRejectedParams(error)) {
          const fastOn = s.params?.some((p) => p.id === "fast" && p.value === "true");
          lower = (fastOn ? withoutFast(s.params) : undefined) ?? smallerContext(model, s.params);
        }
        if (lower) {
          recordParamFallback(modelId, s.params, lower);
          dropResumeRecord();
          SessionRegistry.dropSession(s);
          agentReused = false;
          turnReason = "model_or_params_changed";
          stage = "fallbackOpen";
          s = await TurnCoordinator.openSession(sessionKey, modelId, lower, turnTranscript, apiKey, cwd, purpose, deps);
          s.busy = true;
          if (await abortIfCheckpointRemains()) return;
          await sendFirst(s);
          s.transcriptMessagesSent += t.messages.length;
          turnDeltaMessages += t.messages.length;
          s.seen = t.messages.map(fingerprint);
          continue;
        }
        if (resumed && !emitted) {
          await resumeFreshFallback();
          s.seen = t.messages.map(fingerprint);
          continue;
        }
        if (s.runError) noteTurnErr(s.runError);
        const reloadInterrupted = status === "cancelled" && s.closeCause === "provider_reload";
        dropResumeRecord();
        SessionRegistry.dropSession(s, "run_error");
        return finishTurn(
          status === "cancelled" ? "aborted" : "error",
          reloadInterrupted ? RELOAD_INTERRUPTED_MESSAGE : error,
        );
      }
    } catch (err) {
      noteTurnErr(err);
      dropResumeRecord();
      if (s) SessionRegistry.dropSession(s, "run_error");
      if (err instanceof OpenRateLimitExhaustedError) {
        rateLimitAttempts = err.attempts;
        rateLimitWaitMs = err.waitMs;
        finishTurn("error", err.message, ERROR_CODES.rateLimited);
        return;
      }
      if (err instanceof OpenServerErrorExhaustedError) {
        serverErrorAttempts = err.attempts;
        serverErrorWaitMs = err.waitMs;
        const cause = err.cause;
        if (cause !== undefined) noteTurnErr(cause);
        finishTurn("error", compactFinishErrorText(cause ?? err));
        return;
      }
      if (err instanceof OpenSqliteBusyExhaustedError) {
        sqliteBusyAttempts = err.attempts;
        sqliteBusyWaitMs = err.waitMs;
        const cause = err.cause;
        if (cause !== undefined) noteTurnErr(cause);
        finishTurn("error", compactFinishErrorText(cause ?? err));
        return;
      }
      const reloadInterrupted = s?.closeCause === "provider_reload" && Boolean(signal?.aborted);
      finishTurn(
        signal?.aborted ? "aborted" : "error",
        reloadInterrupted ? RELOAD_INTERRUPTED_MESSAGE : compactFinishErrorText(err),
      );
    } finally {
      signal?.removeEventListener?.("abort", onAbort);
      if (s) {
        s.busy = false;
        if (s.closeWhenIdle) {
          // The plugin instance was replaced while this turn ran, so the session has no owner left;
          // now that the turn is over the agent and its run can be released.
          s.closeWhenIdle = false;
          SessionRegistry.dropSession(s);
        } else if (!s.closed) s.touch();
      }
      reply.finish("error", "Cursor turn ended without a result");
      const stop = reply.stopReason;
      if (stop === "error" || stop === "aborted") {
        try {
          const message = sanitizeDiagnosticMessage(turnFinishMessage ?? reply.errorMessage ?? "", { apiKey, cwd });
          const cause = sanitizeErrorCauseChain(turnErr, { apiKey, cwd });
          safeEmitTurnFinish({
            sessionIdPrefix: safeSessionIdPrefix(sessionKey),
            finishKind: stop,
            stage,
            failureCode: turnFailureCode ?? ERROR_CODES[stop],
            errorName: turnErrorName,
            errCode: turnErrCode,
            sdkStatus,
            deltaMessages: turnDeltaMessages,
            message: message || undefined,
            cause: cause.length ? cause : undefined,
            ...(turnFailureCode === ERROR_CODES.rateLimited &&
            rateLimitAttempts !== undefined &&
            rateLimitWaitMs !== undefined
              ? {
                  rateLimitAttempts,
                  rateLimitWaitMs,
                }
              : {}),
            ...(sqliteBusyAttempts !== undefined && sqliteBusyWaitMs !== undefined
              ? { sqliteBusyAttempts, sqliteBusyWaitMs }
              : {}),
            ...(serverErrorAttempts !== undefined && serverErrorWaitMs !== undefined
              ? { serverErrorAttempts, serverErrorWaitMs }
              : {}),
          });
        } catch {
          /* turnFinish build or emit failed; turn and turnSummary still complete */
        }
      }
      if (turnDebugEnabled() && scheduleSummary) {
        const session = s;
        scheduleTurnSummary(
          {
            sessionIdPrefix: safeSessionIdPrefix(sessionKey),
            modelId,
            agentReused,
            reason: turnReason,
            deltaMessages: turnDeltaMessages,
            totalMessages: session?.transcriptMessagesSent ?? turnDeltaMessages,
            tokens: turnSummaryTokens(reply.usage, turnUsageCallsForSummary),
            cursorToolRequestsListed: {
              events: session?.sdkToolRequestsListedEvents ?? 0,
              callCountSum: session?.sdkToolRequestsListedCallSum ?? 0,
            },
            durationMs: Date.now() - turnStarted,
            ...(rateLimitAttempts !== undefined &&
            rateLimitAttempts > 1 &&
            rateLimitWaitMs !== undefined
              ? { rateLimitAttempts, rateLimitWaitMs }
              : {}),
            ...(sqliteBusyAttempts !== undefined &&
            sqliteBusyAttempts > 1 &&
            sqliteBusyWaitMs !== undefined
              ? { sqliteBusyAttempts, sqliteBusyWaitMs }
              : {}),
            ...(serverErrorAttempts !== undefined &&
            serverErrorAttempts > 1 &&
            serverErrorWaitMs !== undefined
              ? { serverErrorAttempts, serverErrorWaitMs }
              : {}),
          },
          session?.agent?.getUsage ? () => session.agent!.getUsage!() : undefined,
          session?.lastChargedCentsTotal,
          (next) => {
            if (session) session.lastChargedCentsTotal = next;
            if (turnEndedStop && resumeCostPatchCtx && process.env.DSH_CURSOR_COST === "1" && Number.isFinite(next)) {
              queueResumeCostPatch(resumeCostPatchCtx, next);
            }
          },
        );
      }
    }
  }
}

export function debug(line: string): void {
  SessionRegistry.debug(line);
}

export function closeAllCursorSessions(): void {
  SessionRegistry.closeAllCursorSessions();
}

/** Plugin disposer: a reload must not kill a turn that is still running. */
export function releaseCursorSessionsForReload(): void {
  SessionRegistry.releaseSessionsForReload();
}

/** Test hook. */
export function cursorSessionCount(): number {
  return SessionRegistry.cursorSessionCount();
}

export function planIncrement(s: CursorSession | undefined, messages: any[]): Plan {
  return TurnCoordinator.planIncrement(s, messages);
}

export function sessionKeyFor(sessionId: unknown, t: Transcript, purpose?: string): string {
  return SessionRegistry.sessionKeyFor(sessionId, t, purpose);
}

export async function runTurn(opts: Parameters<typeof TurnCoordinator.runTurn>[0]): Promise<void> {
  return TurnCoordinator.runTurn(opts);
}
