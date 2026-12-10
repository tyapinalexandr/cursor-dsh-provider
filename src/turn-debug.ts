/**
 * One structured debug line per Cursor turn when `DSH_CURSOR_DEBUG` is set.
 * `agent.getUsage()` runs only when `DSH_CURSOR_COST` is exactly `"1"`.
 */
import { writeDebugLine } from "./debug-log.ts";
import type { SanitizedCauseLink } from "./diagnostic-sanitize.ts";
import type { TokenUsage } from "./reply.ts";

export type TurnCreateReason =
  | "new_session"
  | "model_or_params_changed"
  | "history_or_fingerprint_mismatch"
  | "idle_close"
  | "run_error"
  | "reused"
  | "resumed_from_disk"
  | "resume_fallback";

export type TokenCountSource = "exact" | "estimated";

export interface TurnSummaryTokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  inputSource: TokenCountSource;
  outputSource: TokenCountSource;
  cacheReadSource: TokenCountSource;
  cacheWriteSource: TokenCountSource;
}

export interface TurnSummary {
  sessionIdPrefix: string;
  modelId: string;
  agentReused: boolean;
  reason: TurnCreateReason;
  /** DSH transcript messages newly included in Cursor sends this turn. */
  deltaMessages: number;
  /** DSH transcript messages sent on this Cursor agent since it was created. */
  totalMessages: number;
  /** `tool-requests-listed` onDelta events and summed `callCount` from this run's `send`. */
  cursorToolRequestsListed?: { events: number; callCountSum: number };
  /** Token buckets for this DSH turn from the finished run (`runUsage` / run `usage`), not `agent.getUsage()`. */
  tokens?: TurnSummaryTokens;
  /** Why `chargedCents*` is present or missing. Always set. `disabled` means the cost query did not run. */
  costStatus: CostStatus;
  /** `err.code` when `costStatus` is `error`, after the token filter. Never the message or stack. */
  costErrorCode?: string;
  /** `err.status` when `costStatus` is `error` and the value is an integer. */
  costErrorStatus?: number;
  /** `err.name` when `costStatus` is `error`, after the token filter. */
  costErrorName?: string;
  /** Cumulative `chargedCents` for this Cursor agent (`agent.getUsage().cost`), when reported in time. */
  chargedCentsAgentTotal?: number;
  /** This turn's share: total minus the previous total stored on the agent (baseline 0 on a new agent). */
  chargedCentsTurn?: number;
  durationMs: number;
  /** Present when stage `open` required more than one `createAgent` try (successful turn). */
  rateLimitAttempts?: number;
  /** Cumulative backoff sleep before a successful open after rate limiting. */
  rateLimitWaitMs?: number;
  /**
   * Stage `open` sqlite retry stats when open exhausted the sqlite budget, or when the turn
   * failed later but open had sqlite retries (including a successful sqlite recovery).
   */
  sqliteBusyAttempts?: number;
  /** Cumulative stage-`open` sqlite busy backoff sleep; same presence rules as {@link sqliteBusyAttempts}. */
  sqliteBusyWaitMs?: number;
  /** Present when stage `open` required more than one `createAgent` try after transient 5xx. */
  serverErrorAttempts?: number;
  /** Cumulative backoff sleep after 502/503/504 (not wall-clock; the 30 s cap is wall-clock from first 5xx). */
  serverErrorWaitMs?: number;
}

export type CostStatus = "disabled" | "no_method" | "timeout" | "error" | "empty" | "ok";

export interface AgentChargedTotal {
  total?: number;
  status: CostStatus;
  errorCode?: string;
  errorStatus?: number;
  errorName?: string;
}

export const TURN_DEBUG_GET_USAGE_TIMEOUT_MS = 2000;

export function turnDebugEnabled(): boolean {
  return Boolean(process.env.DSH_CURSOR_DEBUG);
}

/** Prefix for a DSH session id, matching informal debug lines in `session.ts`. */
export function safeSessionIdPrefix(sessionKey: string): string {
  return sessionKey.slice(0, 12);
}

export function tokenSourcesForTurn(modelCalls: number): Omit<TurnSummaryTokens, "input" | "output" | "cacheRead" | "cacheWrite"> {
  const estimated = modelCalls > 1;
  const inputSource: TokenCountSource = estimated ? "estimated" : "exact";
  return {
    inputSource,
    outputSource: "exact",
    cacheReadSource: inputSource,
    cacheWriteSource: inputSource,
  };
}

export function turnSummaryTokens(usage: TokenUsage | undefined, modelCalls: number): TurnSummaryTokens | undefined {
  if (!usage) return undefined;
  const sources = tokenSourcesForTurn(modelCalls);
  return {
    input: usage.inputTokens ?? 0,
    output: usage.outputTokens ?? 0,
    cacheRead: usage.cacheReadTokens ?? 0,
    cacheWrite: usage.cacheWriteTokens ?? 0,
    ...sources,
  };
}

type AgentUsageCost = { cost?: { chargedCents?: number } };

/** Wins the race only from the timeout branch. Never match this by error text. */
const usageTimeoutSentinel = Symbol("usage-timeout");

const COST_ERROR_TOKEN = /^[A-Za-z0-9_.-]+$/;
const COST_ERROR_TOKEN_MAX = 64;

let getUsageTimeoutMsForTests: number | undefined;

/** Test hook. `undefined` restores `TURN_DEBUG_GET_USAGE_TIMEOUT_MS`. */
export function setTurnDebugGetUsageTimeoutMsForTests(ms: number | undefined): void {
  getUsageTimeoutMsForTests = ms;
}

function getUsageTimeoutMs(): number {
  return getUsageTimeoutMsForTests ?? TURN_DEBUG_GET_USAGE_TIMEOUT_MS;
}

export function chargedCentsFromTotal(total: number, previousTotal: number | undefined): Pick<TurnSummary, "chargedCentsAgentTotal" | "chargedCentsTurn"> {
  const baseline = previousTotal ?? 0;
  return { chargedCentsAgentTotal: total, chargedCentsTurn: total - baseline };
}

/** Truncate to 64, then keep the whole value only if it matches the token pattern. Do not strip characters. */
function costErrorToken(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const clipped = value.slice(0, COST_ERROR_TOKEN_MAX);
  return COST_ERROR_TOKEN.test(clipped) ? clipped : undefined;
}

/** `code`, integer `status`, and `name` only. Message and stack are not read. A throwing accessor yields no fields. */
function costErrorFields(err: unknown): Pick<AgentChargedTotal, "errorCode" | "errorStatus" | "errorName"> {
  try {
    if (typeof err !== "object" || err === null) return {};
    const record = err as { code?: unknown; status?: unknown; name?: unknown };
    const fields: Pick<AgentChargedTotal, "errorCode" | "errorStatus" | "errorName"> = {};
    const code = costErrorToken(record.code);
    if (code !== undefined) fields.errorCode = code;
    if (typeof record.status === "number" && Number.isInteger(record.status)) fields.errorStatus = record.status;
    const name = costErrorToken(record.name);
    if (name !== undefined) fields.errorName = name;
    return fields;
  } catch {
    return {};
  }
}

export async function loadAgentChargedTotal(getUsage: (() => Promise<AgentUsageCost>) | undefined): Promise<AgentChargedTotal> {
  if (!getUsage) return { status: "no_method" };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // `getUsage()` stays inside the try so a synchronous throw is `error`, not an unhandled exception.
    const result = await Promise.race([
      getUsage(),
      new Promise<typeof usageTimeoutSentinel>((resolve) => {
        timer = setTimeout(() => resolve(usageTimeoutSentinel), getUsageTimeoutMs());
        timer.unref?.();
      }),
    ]);
    if (result === usageTimeoutSentinel) return { status: "timeout" };
    const total = result?.cost?.chargedCents;
    if (!Number.isFinite(total)) return { status: "empty" };
    return { status: "ok", total };
  } catch (err) {
    return { status: "error", ...costErrorFields(err) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function emitTurnSummary(summary: TurnSummary): void {
  if (!turnDebugEnabled()) return;
  writeDebugLine(`turnSummary ${JSON.stringify(summary)}`);
}

export type TurnFinishStage =
  | "open"
  | "checkpoint"
  | "sendFirst"
  | "send"
  /** Last `await` before `resumeExistingAgent`; never terminal (throws → `resume_fallback`, fresh open). */
  | "resume"
  | "fallbackOpen"
  | "run";

export interface TurnFinishDiag {
  sessionIdPrefix: string;
  finishKind: "error" | "aborted";
  stage?: TurnFinishStage;
  failureCode?: string;
  errorName?: string;
  errCode?: string;
  sdkStatus?: string;
  deltaMessages: number;
  message?: string;
  cause?: SanitizedCauseLink[];
  /** `createAgent` tries during stage `open` rate-limit backoff, when exhausted. */
  rateLimitAttempts?: number;
  /** Total milliseconds slept between open retries when rate limited. */
  rateLimitWaitMs?: number;
  /**
   * Stage `open` sqlite retry stats when open exhausted the sqlite budget, or when the turn
   * failed later but open had sqlite retries (including a successful sqlite recovery).
   */
  sqliteBusyAttempts?: number;
  /** Cumulative stage-`open` sqlite busy backoff sleep; same presence rules as {@link sqliteBusyAttempts}. */
  sqliteBusyWaitMs?: number;
  /** Stage `open` server-error retry stats when open exhausted or failed at `open` (incl. 5xx then non-retriable). */
  serverErrorAttempts?: number;
  /** Cumulative server-error backoff sleep; wall-clock budget is separate in {@link open-rate-limit.ts}. */
  serverErrorWaitMs?: number;
}

export function emitTurnFinish(payload: TurnFinishDiag): void {
  if (!turnDebugEnabled()) return;
  writeDebugLine(`turnFinish ${JSON.stringify(payload)}`);
}

export function safeEmitTurnFinish(payload: TurnFinishDiag): void {
  try {
    emitTurnFinish(payload);
  } catch {
    // Debug output must not affect the turn or scheduleTurnSummary.
  }
}

function safeEmit(summary: TurnSummary): void {
  try {
    emitTurnSummary(summary);
  } catch {
    // nowhere to write, stderr is the failing channel
  }
}

type TurnSummaryCostFields =
  | "chargedCentsAgentTotal"
  | "chargedCentsTurn"
  | "costStatus"
  | "costErrorCode"
  | "costErrorStatus"
  | "costErrorName";

/** Does not block the caller. With cost enabled, may await up to `TURN_DEBUG_GET_USAGE_TIMEOUT_MS` before the debug line. */
export function scheduleTurnSummary(
  base: Omit<TurnSummary, TurnSummaryCostFields>,
  getUsage: (() => Promise<AgentUsageCost>) | undefined,
  previousChargedTotal: number | undefined,
  storeChargedTotal: (next: number) => void,
): void {
  if (!turnDebugEnabled()) return;
  // Exact "1" only, re-read every call (no trim, no module-load cache). Before the async thunk, so getUsage is not called and the timer does not start.
  if (process.env.DSH_CURSOR_COST !== "1") {
    safeEmit({ ...base, costStatus: "disabled" });
    return;
  }
  void (async () => {
    const loaded = await loadAgentChargedTotal(getUsage);
    const summary: TurnSummary = { ...base, costStatus: loaded.status };
    if (loaded.status === "error") {
      if (loaded.errorCode !== undefined) summary.costErrorCode = loaded.errorCode;
      if (loaded.errorStatus !== undefined) summary.costErrorStatus = loaded.errorStatus;
      if (loaded.errorName !== undefined) summary.costErrorName = loaded.errorName;
    }
    if (loaded.total !== undefined) {
      storeChargedTotal(loaded.total);
      const charged = chargedCentsFromTotal(loaded.total, previousChargedTotal);
      summary.chargedCentsAgentTotal = charged.chargedCentsAgentTotal;
      summary.chargedCentsTurn = charged.chargedCentsTurn;
    }
    safeEmit(summary);
  })();
}
