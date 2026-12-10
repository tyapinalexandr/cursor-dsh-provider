/**
 * Bounded retry when `Agent.create` fails with a rate limit, transient 502/503/504, or SQLite BUSY/LOCKED at stage
 * `open` (fresh session, resume_fallback re-open, history_mismatch re-open in `session.ts`).
 *
 * `stage="fallbackOpen"` is not wrapped: rare reopen after model-params fallback in
 * `session.ts`; that path still runs a fresh `sendFirst` on the new agent, so a bounded
 * open retry before it would not duplicate prompts. We keep retry on the common `open` paths
 * only and avoid widening scope. `resume` and incremental `send` stay excluded.
 *
 * SQLite BUSY/LOCKED is handled the same way: parallel cold opens can contend on the local SDK store.
 */
import { AuthenticationError, NetworkError, RateLimitError } from "@cursor/sdk";

import { writeDebugLine } from "./debug-log.ts";

/**
 * **Total cumulative** backoff sleep budget across all open retries in one turn
 * (not a per-attempt cap). Chosen with margin under in-repo observability limits;
 * the DSH Desktop/host LLM turn deadline is not defined in this repository.
 */
export const OPEN_RATE_LIMIT_TOTAL_WAIT_CEILING_MS = 180_000;
/** Upper bound on `createAgent` tries within {@link OPEN_RATE_LIMIT_TOTAL_WAIT_CEILING_MS}. */
export const OPEN_RATE_LIMIT_MAX_ATTEMPTS = 16;
export const OPEN_RATE_LIMIT_INITIAL_BACKOFF_MS = 2_000;
export const OPEN_RATE_LIMIT_MAX_BACKOFF_MS = 30_000;

/** SQLite BUSY/LOCKED backoff budget (separate from rate-limit sleep accounting). */
export const OPEN_SQLITE_BUSY_MAX_RETRIES = 8;
export const OPEN_SQLITE_BUSY_TOTAL_WAIT_CEILING_MS = 5_000;
export const OPEN_SQLITE_BUSY_MIN_BACKOFF_MS = 50;
export const OPEN_SQLITE_BUSY_MAX_BACKOFF_MS = 500;

/** Transient 502/503/504 gateway budget (separate from rate-limit and sqlite). */
export const OPEN_SERVER_ERROR_MAX_RETRIES = 3;
export const OPEN_SERVER_ERROR_TOTAL_WAIT_CEILING_MS = 30_000;

const RETRIABLE_GATEWAY_STATUSES = new Set([502, 503, 504]);
const GATEWAY_MARKERS =
  /<title>\s*50[234]\b|\b502\s+Bad\s+Gateway\b|\b503\s+Service\s+Unavailable\b|\b504\s+Gateway\s+Timeout\b/i;

const SQLITE_BUSY_CAUSE_MAX_DEPTH = 32;

export class OpenRateLimitExhaustedError extends Error {
  /**
   * `createAgent` tries driven by rate-limit backoff (same scope as {@link waitMs}):
   * `rateLimitBackoffs + 1` when any rate-limit sleep ran, otherwise the attempt count at exhaustion.
   */
  readonly attempts: number;
  /** Cumulative rate-limit backoff sleep only (excludes SQLite busy sleeps). */
  readonly waitMs: number;

  constructor(attempts: number, waitMs: number) {
    super(
      `Cursor model catalog rate limit: ${attempts} open attempts, ${waitMs}ms waited (ceiling ${OPEN_RATE_LIMIT_TOTAL_WAIT_CEILING_MS}ms)`,
    );
    this.name = "OpenRateLimitExhaustedError";
    this.attempts = attempts;
    this.waitMs = waitMs;
  }
}

/** Transient 5xx open budget exhausted; {@link cause} is the underlying NetworkError for the turn. */
export class OpenServerErrorExhaustedError extends Error {
  readonly attempts: number;
  readonly waitMs: number;
  readonly cause: unknown;

  constructor(cause: unknown, attempts: number, waitMs: number) {
    super(
      `Cursor gateway unavailable: ${attempts} open attempts, ${waitMs}ms waited (server ceiling ${OPEN_SERVER_ERROR_TOTAL_WAIT_CEILING_MS}ms)`,
    );
    this.name = "OpenServerErrorExhaustedError";
    this.cause = cause;
    this.attempts = attempts;
    this.waitMs = waitMs;
  }
}

/** SQLite BUSY/LOCKED open budget exhausted; {@link cause} is the underlying SDK/sqlite error. */
export class OpenSqliteBusyExhaustedError extends Error {
  readonly attempts: number;
  readonly waitMs: number;
  readonly cause: unknown;

  constructor(cause: unknown, attempts: number, waitMs: number) {
    super(
      `Cursor local store busy: ${attempts} open attempts, ${waitMs}ms waited (sqlite ceiling ${OPEN_SQLITE_BUSY_TOTAL_WAIT_CEILING_MS}ms)`,
    );
    this.name = "OpenSqliteBusyExhaustedError";
    this.cause = cause;
    this.attempts = attempts;
    this.waitMs = waitMs;
  }
}

export interface OpenRateLimitStats {
  /** Every `open()` invocation in this loop, including the successful one. */
  attempts: number;
  /** Total backoff sleep across rate-limit and SQLite busy retries. */
  waitMs: number;
  /** `open()` tries driven by rate-limit failures: backoffs + 1 when any rate-limit sleep ran. */
  rateLimitAttempts: number;
  rateLimitWaitMs: number;
  /** `open()` tries driven by SQLite BUSY/LOCKED: backoffs + 1 when any sqlite sleep ran. */
  sqliteBusyAttempts: number;
  sqliteBusyWaitMs: number;
  /** `open()` tries driven by transient 5xx / gateway failures: backoffs + 1 when any server-error sleep ran. */
  serverErrorAttempts: number;
  serverErrorWaitMs: number;
}

export interface OpenRateLimitRetryOptions {
  /** Called before each backoff sleep (after a retriable failure, before the next `open`). */
  onRateLimitPause?: (info: { attempt: number; pauseMs: number; stage: string }) => void;
  /** Label for debug lines; default `open`. */
  stage?: string;
}

/** Partial open stats on a thrown error when the loop exits without success (e.g. 5xx then auth). */
export const OPEN_RETRY_PARTIAL_STATS = Symbol("openRetryPartialStats");

export function openRetryStatsFromError(err: unknown): OpenRateLimitStats | undefined {
  if (typeof err === "object" && err !== null && OPEN_RETRY_PARTIAL_STATS in err) {
    return (err as { [OPEN_RETRY_PARTIAL_STATS]?: OpenRateLimitStats })[OPEN_RETRY_PARTIAL_STATS];
  }
  return undefined;
}

type SleepFn = (ms: number, signal?: AbortSignal) => Promise<void>;
type NowFn = () => number;
type RandomFn = () => number;

let nowMs: NowFn = () => Date.now();
let sleepMs: SleepFn = (ms, signal) => sleepWithAbort(ms, signal);
let randomUnit: RandomFn = () => Math.random();
let backoffForAttemptForTests: ((attempt: number) => number) | undefined;
let sqliteBackoffForAttemptForTests: ((attempt: number) => number) | undefined;

/** Test hook; `undefined` restores production timing and `Math.random`. */
export function setOpenRateLimitTimingForTests(opts?: {
  now?: NowFn;
  sleep?: SleepFn;
  random?: RandomFn;
  backoffForAttempt?: (attempt: number) => number;
  sqliteBackoffForAttempt?: (attempt: number) => number;
}): void {
  nowMs = opts?.now ?? (() => Date.now());
  sleepMs = opts?.sleep ?? ((ms, signal) => sleepWithAbort(ms, signal));
  randomUnit = opts?.random ?? (() => Math.random());
  backoffForAttemptForTests = opts?.backoffForAttempt;
  sqliteBackoffForAttemptForTests = opts?.sqliteBackoffForAttempt;
}

/**
 * Classifies SDK / transport rate-limit failures. Safe only on `open` paths where
 * `createAgent` has not succeeded yet — for rate-limit failures that means no agent row and
 * no `sendFirst` on that agent. (SQLite retries share the same stage boundary; an orphaned
 * store row after mid-create BUSY is a separate sqlite edge case — see
 * {@link openWithRateLimitRetry}.)
 */
export function isRateLimitError(err: unknown): boolean {
  if (err instanceof RateLimitError) return true;
  if (typeof err === "object" && err !== null) {
    const record = err as { name?: unknown; code?: unknown };
    if (record.name === "RateLimitError") return true;
    if (record.code === "rate_limit_exceeded") return true;
  }
  return false;
}

function errStatus(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null || !("status" in err)) return undefined;
  const status = (err as { status?: unknown }).status;
  return typeof status === "number" && Number.isFinite(status) ? status : undefined;
}

function errName(err: unknown): string | undefined {
  if (err instanceof Error) return err.name;
  if (typeof err === "object" && err !== null && "name" in err) {
    const name = (err as { name?: unknown }).name;
    return typeof name === "string" ? name : undefined;
  }
  return undefined;
}

/**
 * Transient 502/503/504 gateway failures during stage `open`, before `createAgent` succeeds.
 * Only {@link NetworkError} with those statuses or gateway markers in the message (not 500/520+).
 */
export function isTransientServerError(err: unknown): boolean {
  if (isRateLimitError(err) || isSqliteBusyError(err)) return false;
  if (err instanceof AuthenticationError) return false;
  const name = errName(err);
  if (name !== "NetworkError" && !(err instanceof NetworkError)) return false;
  const status = errStatus(err);
  if (status !== undefined) {
    if (status >= 400 && status < 500) return false;
    return RETRIABLE_GATEWAY_STATUSES.has(status);
  }
  const message = err instanceof Error ? err.message : "";
  return GATEWAY_MARKERS.test(message);
}

/**
 * SQLite `database is locked` / `busy` from `node:sqlite` on the error or its `cause` chain.
 * Message text is intentionally ignored. Safe only before a successful `createAgent` (same as
 * rate-limit retry).
 */
export function isSqliteBusyError(err: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = err;
  for (let depth = 0; depth < SQLITE_BUSY_CAUSE_MAX_DEPTH && current !== undefined && current !== null; depth++) {
    if (typeof current !== "object") break;
    if (seen.has(current)) break;
    seen.add(current);
    const record = current as { code?: unknown; errcode?: unknown; cause?: unknown };
    if (record.code === "ERR_SQLITE_ERROR") {
      const errcode = Number(record.errcode);
      if (Number.isFinite(errcode)) {
        const base = errcode & 0xff;
        if (base === 5 || base === 6) return true;
      }
    }
    current = record.cause;
  }
  return false;
}

/**
 * Pre-plateau: uniform in `[floor(exp/2), exp]` (e.g. attempt 1 → `[1000, 2000]` ms).
 * Plateau (`exp >= MAX`): uniform in `[INITIAL, MAX]` so parallel retries desynchronize.
 */
export function openRateLimitBackoffMs(attempt: number, random: RandomFn = randomUnit): number {
  const cap = OPEN_RATE_LIMIT_MAX_BACKOFF_MS;
  const initial = OPEN_RATE_LIMIT_INITIAL_BACKOFF_MS;
  const exp = Math.min(cap, initial * 2 ** Math.max(0, attempt - 1));
  if (exp >= cap) {
    return Math.round(initial + random() * (cap - initial));
  }
  const floor = Math.floor(exp * 0.5);
  return Math.round(floor + random() * (exp - floor));
}

/** Uniform in `[MIN, MAX]` with the same jitter pattern as rate-limit plateau. */
export function openSqliteBusyBackoffMs(attempt: number, random: RandomFn = randomUnit): number {
  const min = OPEN_SQLITE_BUSY_MIN_BACKOFF_MS;
  const cap = OPEN_SQLITE_BUSY_MAX_BACKOFF_MS;
  const exp = Math.min(cap, min * 2 ** Math.max(0, attempt - 1));
  if (exp >= cap) {
    return Math.round(min + random() * (cap - min));
  }
  const floor = Math.floor(exp * 0.5);
  return Math.round(floor + random() * (exp - floor));
}

async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return;
  if (signal?.aborted) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function backoffMsForAttempt(attempt: number): number {
  if (backoffForAttemptForTests) return backoffForAttemptForTests(attempt);
  return openRateLimitBackoffMs(attempt);
}

function sqliteBackoffMsForAttempt(attempt: number): number {
  if (sqliteBackoffForAttemptForTests) return sqliteBackoffForAttemptForTests(attempt);
  return openSqliteBusyBackoffMs(attempt);
}

type OpenRetryReason = "rate_limit" | "sqlite_busy" | "server_error";

/**
 * Calls `open` until success, abort, non-retriable error, or budget exhaustion.
 *
 * Retries apply only until `createAgent` succeeds (`session.ts` stage `open`, before `sendFirst`),
 * so prompts are not duplicated. Worst case: an orphaned agent row remains in the local SDK store
 * when BUSY hits during `runs.create` / `agents.update` and the compensating delete also fails;
 * that row is not used by DSH.
 */
export async function openWithRateLimitRetry<T>(
  open: () => Promise<T>,
  signal?: AbortSignal,
  opts?: OpenRateLimitRetryOptions,
): Promise<{ value: T; stats: OpenRateLimitStats }> {
  const stage = opts?.stage ?? "open";
  let attempts = 0;
  let waitMs = 0;
  let rateLimitWaitMs = 0;
  let sqliteBusyWaitMs = 0;
  let rateLimitBackoffs = 0;
  let sqliteBusyBackoffs = 0;
  let serverErrorBackoffs = 0;
  let serverErrorWaitMs = 0;
  let serverErrorWindowStart: number | undefined;
  const started = nowMs();

  const snapshotStats = (): OpenRateLimitStats => ({
    attempts,
    waitMs,
    rateLimitAttempts: rateLimitBackoffs > 0 ? rateLimitBackoffs + 1 : 0,
    rateLimitWaitMs,
    sqliteBusyAttempts: sqliteBusyBackoffs > 0 ? sqliteBusyBackoffs + 1 : 0,
    sqliteBusyWaitMs,
    serverErrorAttempts: serverErrorBackoffs > 0 ? serverErrorBackoffs + 1 : 0,
    serverErrorWaitMs,
  });

  const attachPartialStats = (err: unknown): void => {
    if (serverErrorBackoffs <= 0 && serverErrorWaitMs <= 0) return;
    if (typeof err === "object" && err !== null) {
      try {
        Object.defineProperty(err, OPEN_RETRY_PARTIAL_STATS, {
          value: snapshotStats(),
          enumerable: false,
          configurable: true,
        });
      } catch {
        /* frozen or non-extensible errors propagate without partial stats */
      }
    }
  };

  const sqliteStatsAttempts = (): number =>
    sqliteBusyBackoffs > 0 ? sqliteBusyBackoffs + 1 : attempts;

  const throwSqliteBusyExhausted = (cause: unknown): never => {
    throw new OpenSqliteBusyExhaustedError(cause, sqliteStatsAttempts(), sqliteBusyWaitMs);
  };

  const throwRateLimitExhausted = (): never => {
    const rateLimitAttempts =
      rateLimitBackoffs > 0 ? rateLimitBackoffs + 1 : attempts;
    throw new OpenRateLimitExhaustedError(rateLimitAttempts, rateLimitWaitMs);
  };

  const throwServerErrorExhausted = (cause: unknown): never => {
    const serverAttempts = serverErrorBackoffs > 0 ? serverErrorBackoffs + 1 : attempts;
    throw new OpenServerErrorExhaustedError(cause, serverAttempts, serverErrorWaitMs);
  };

  for (;;) {
    if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    attempts += 1;
    try {
      const value = await open();
      return {
        value,
        stats: {
          attempts,
          waitMs,
          rateLimitAttempts: rateLimitBackoffs > 0 ? rateLimitBackoffs + 1 : 0,
          rateLimitWaitMs,
          sqliteBusyAttempts: sqliteBusyBackoffs > 0 ? sqliteBusyBackoffs + 1 : 0,
          sqliteBusyWaitMs,
          serverErrorAttempts: serverErrorBackoffs > 0 ? serverErrorBackoffs + 1 : 0,
          serverErrorWaitMs,
        },
      };
    } catch (err) {
      let reason: OpenRetryReason | undefined;
      if (isRateLimitError(err)) reason = "rate_limit";
      else if (isSqliteBusyError(err)) reason = "sqlite_busy";
      else if (isTransientServerError(err)) reason = "server_error";
      if (reason === undefined) {
        attachPartialStats(err);
        throw err;
      }

      const elapsed = nowMs() - started;

      if (reason === "server_error") {
        if (serverErrorWindowStart === undefined) serverErrorWindowStart = nowMs();
        const serverWallElapsed = nowMs() - serverErrorWindowStart;
        if (serverWallElapsed >= OPEN_SERVER_ERROR_TOTAL_WAIT_CEILING_MS) throwServerErrorExhausted(err);
        if (attempts >= OPEN_RATE_LIMIT_MAX_ATTEMPTS) throwServerErrorExhausted(err);
        if (elapsed >= OPEN_RATE_LIMIT_TOTAL_WAIT_CEILING_MS) throwServerErrorExhausted(err);
        if (serverErrorBackoffs >= OPEN_SERVER_ERROR_MAX_RETRIES) throwServerErrorExhausted(err);
        const backoff = backoffMsForAttempt(serverErrorBackoffs + 1);
        const serverRemaining = OPEN_SERVER_ERROR_TOTAL_WAIT_CEILING_MS - serverWallElapsed;
        const globalRemaining = OPEN_RATE_LIMIT_TOTAL_WAIT_CEILING_MS - elapsed;
        const delay = Math.min(backoff, serverRemaining, globalRemaining);
        if (delay <= 0) throwServerErrorExhausted(err);
        try {
          opts?.onRateLimitPause?.({ attempt: attempts, pauseMs: delay, stage });
          writeDebugLine(
            `openRateLimit wait attempt=${attempts} pauseMs=${delay} stage=${stage} reason=server_error`,
          );
        } catch {
          /* debug output must not turn a retry into a turn failure */
        }
        await sleepMs(delay, signal);
        serverErrorBackoffs += 1;
        serverErrorWaitMs += delay;
        waitMs += delay;
        continue;
      }

      if (attempts >= OPEN_RATE_LIMIT_MAX_ATTEMPTS) {
        if (reason === "rate_limit") throwRateLimitExhausted();
        if (reason === "sqlite_busy") throwSqliteBusyExhausted(err);
        attachPartialStats(err);
        throw err;
      }
      if (elapsed >= OPEN_RATE_LIMIT_TOTAL_WAIT_CEILING_MS) {
        if (reason === "rate_limit") throwRateLimitExhausted();
        if (reason === "sqlite_busy") throwSqliteBusyExhausted(err);
        attachPartialStats(err);
        throw err;
      }

      if (reason === "rate_limit") {
        const backoff = backoffMsForAttempt(rateLimitBackoffs + 1);
        const remaining = OPEN_RATE_LIMIT_TOTAL_WAIT_CEILING_MS - elapsed;
        const delay = Math.min(backoff, remaining);
        if (delay <= 0) throwRateLimitExhausted();
        try {
          opts?.onRateLimitPause?.({ attempt: attempts, pauseMs: delay, stage });
          writeDebugLine(
            `openRateLimit wait attempt=${attempts} pauseMs=${delay} stage=${stage} reason=rate_limit`,
          );
        } catch {
          /* debug output must not turn a retry into a turn failure */
        }
        await sleepMs(delay, signal);
        rateLimitBackoffs += 1;
        rateLimitWaitMs += delay;
        waitMs += delay;
        continue;
      }

      if (sqliteBusyBackoffs >= OPEN_SQLITE_BUSY_MAX_RETRIES) throwSqliteBusyExhausted(err);
      if (sqliteBusyWaitMs >= OPEN_SQLITE_BUSY_TOTAL_WAIT_CEILING_MS) throwSqliteBusyExhausted(err);

      const backoff = sqliteBackoffMsForAttempt(sqliteBusyBackoffs + 1);
      const sqliteRemaining = OPEN_SQLITE_BUSY_TOTAL_WAIT_CEILING_MS - sqliteBusyWaitMs;
      const globalRemaining = OPEN_RATE_LIMIT_TOTAL_WAIT_CEILING_MS - elapsed;
      const delay = Math.min(backoff, sqliteRemaining, globalRemaining);
      if (delay <= 0) throwSqliteBusyExhausted(err);
      try {
        opts?.onRateLimitPause?.({ attempt: attempts, pauseMs: delay, stage });
        writeDebugLine(
          `openRateLimit wait attempt=${attempts} pauseMs=${delay} stage=${stage} reason=sqlite_busy`,
        );
      } catch {
        /* debug output must not turn a retry into a turn failure */
      }
      await sleepMs(delay, signal);
      sqliteBusyBackoffs += 1;
      sqliteBusyWaitMs += delay;
      waitMs += delay;
    }
  }
}
