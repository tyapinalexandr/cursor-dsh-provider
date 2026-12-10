import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { AuthenticationError, NetworkError, RateLimitError } from "@cursor/sdk";

import { CursorAdapter } from "../src/adapter.ts";
import { resetDebugLogForTests, setProviderRootForTests } from "../src/debug-log.ts";
import {
  OPEN_RATE_LIMIT_INITIAL_BACKOFF_MS,
  OPEN_RATE_LIMIT_MAX_BACKOFF_MS,
  OPEN_RATE_LIMIT_TOTAL_WAIT_CEILING_MS,
  OPEN_RATE_LIMIT_MAX_ATTEMPTS,
  OPEN_SQLITE_BUSY_MAX_BACKOFF_MS,
  OPEN_SQLITE_BUSY_MIN_BACKOFF_MS,
  OPEN_SQLITE_BUSY_MAX_RETRIES,
  OPEN_SERVER_ERROR_MAX_RETRIES,
  OPEN_SERVER_ERROR_TOTAL_WAIT_CEILING_MS,
  openRetryStatsFromError,
  OpenRateLimitExhaustedError,
  OpenServerErrorExhaustedError,
  OpenSqliteBusyExhaustedError,
  isSqliteBusyError,
  openRateLimitBackoffMs,
  openSqliteBusyBackoffMs,
  isTransientServerError,
  openWithRateLimitRetry,
  setOpenRateLimitTimingForTests,
} from "../src/open-rate-limit.ts";
import { applyWorkingOverrides, modelParams } from "../src/models.ts";
import { closeAllCursorSessions } from "../src/session.ts";
import { withCursorDebug } from "./debug-env.ts";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const readTool = { name: "read", description: "Read", parameters: { type: "object", properties: { path: { type: "string" } } } };

let seq = 0;
const nextId = () => `msg-${++seq}`;
const text = (t: string) => [{ type: "text", text: t }];
const user = (t: string) => ({ id: nextId(), role: "user", content: text(t), source: { kind: "user" } });
const say = (t: string) => ({ type: "assistant", message: { content: [{ type: "text", text: t }] } });

function rateLimitErr(message = "You have exceeded the rate limit of 30 requests per minute for the get_models endpoint") {
  return new RateLimitError(message, { code: "rate_limit_exceeded", status: 429, isRetryable: true });
}

const GATEWAY_502_HTML =
  '[unknown] <html> <head><title>502 Bad Gateway</title></head><body><center><h1>502 Bad Gateway</h1></center></body></html>';

function gateway502Err(message = GATEWAY_502_HTML) {
  return new NetworkError(message, { code: "unknown", status: 502, isRetryable: true });
}

function gateway502ErrNoStatus(message = GATEWAY_502_HTML) {
  return new NetworkError(message, { code: "unknown", isRetryable: true });
}

function bareNetworkErr(message = "connection reset") {
  return new NetworkError(message, { code: "unknown", isRetryable: true });
}

function sqliteErr(errcode: number, topLevel = false) {
  const sqlite = { code: "ERR_SQLITE_ERROR", errcode, message: "database is locked" };
  if (topLevel) {
    return Object.assign(new Error("sqlite"), sqlite);
  }
  return Object.assign(new Error("UnknownAgentError"), { cause: sqlite });
}

function sqliteErrDeep(errcode: number, depth: number) {
  let inner: any = { code: "ERR_SQLITE_ERROR", errcode, message: "database is locked" };
  for (let i = 0; i < depth; i++) {
    inner = { name: `layer-${i}`, cause: inner };
  }
  return Object.assign(new Error("wrap"), { cause: inner });
}

function sqliteErrNonNumericTopWithBusyCause() {
  const busy = { code: "ERR_SQLITE_ERROR", errcode: 5, message: "database is locked" };
  return Object.assign(new Error("outer"), {
    code: "ERR_SQLITE_ERROR",
    errcode: "not-a-number",
    cause: busy,
  });
}

function sqliteErrCycle() {
  const a: any = { name: "a" };
  const b: any = { name: "b", cause: a };
  a.cause = b;
  b.code = "ERR_SQLITE_ERROR";
  b.errcode = 5;
  return Object.assign(new Error("cycle"), { cause: a });
}

function fakeCursor(script: (ctx: any) => AsyncGenerator<any, any, void>) {
  const created: any[] = [];
  const createAgent = async (opts: any) => {
    created.push(opts);
    const agentId = `agent-${created.length}`;
    const agentTools = opts.local?.customTools ?? {};
    let status: any = { status: "finished", usage: { inputTokens: 1, outputTokens: 1 } };
    const queue: any[] = [];
    let wake: (() => void) | undefined;
    let finished = false;
    const ctx = {
      msg: undefined,
      opts,
      callTool: async () => ({}),
      setStatus: (s: any) => (status = s),
    };
    (async () => {
      for await (const ev of script(ctx)) {
        queue.push(ev);
        wake?.();
      }
      finished = true;
      wake?.();
    })();
    return {
      agentId,
      send: async (msg: any, _options?: any) => {
        ctx.msg = msg;
        return {
          stream: async function* () {
            for (;;) {
              while (queue.length) yield queue.shift();
              if (finished) return;
              await new Promise<void>((r) => (wake = r));
            }
          },
          wait: async () => {
            while (!finished) await new Promise((r) => setTimeout(r, 1));
            return status;
          },
          cancel: async () => {},
        };
      },
      close: () => {},
      local: { customTools: agentTools },
    };
  };
  return { createAgent, created };
}

function adapterFor(cursor: { createAgent: any }, extra: any = {}) {
  return new CursorAdapter({
    createAgent: cursor.createAgent,
    listModels: async () => [{ id: "m", displayName: "M" }],
    resolveApiKey: async () => extra.apiKey ?? "k",
    cwdFor: () => "/work",
    ...extra,
  });
}

async function streamFinish(adapter: CursorAdapter, messages: any[], options: any = {}) {
  const chunks: any[] = [];
  for await (const c of adapter.stream({
    provider: "cursor",
    model: "m",
    messages,
    tools: [readTool],
    sessionId: "sess-rate-limit",
    ...options,
  })) {
    chunks.push(c);
  }
  return { chunks, finish: chunks.at(-1)?.reason };
}

function parseTurnSummaries(logText: string) {
  return logText
    .split("\n")
    .filter((line) => line.includes("turnSummary "))
    .map((line) => JSON.parse(line.slice(line.indexOf("turnSummary ") + "turnSummary ".length)));
}

function parseTurnFinishes(logText: string) {
  return logText
    .split("\n")
    .filter((line) => line.includes("turnFinish "))
    .map((line) => JSON.parse(line.slice(line.indexOf("turnFinish ") + "turnFinish ".length)));
}

function fakeClock(start = 0) {
  let t = start;
  return {
    now: () => t,
    sleep: async (ms: number, signal?: AbortSignal) => {
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
      t += ms;
    },
    advance: (ms: number) => {
      t += ms;
    },
  };
}

afterEach(() => {
  closeAllCursorSessions();
  resetDebugLogForTests();
  setOpenRateLimitTimingForTests(undefined);
  setProviderRootForTests(undefined);
});

test("first retry backoff: attempt 1 is uniform in [1000, 2000] ms", () => {
  setOpenRateLimitTimingForTests({ random: () => 0 });
  const low = openRateLimitBackoffMs(1);
  setOpenRateLimitTimingForTests({ random: () => 0.5 });
  const mid = openRateLimitBackoffMs(1);
  setOpenRateLimitTimingForTests({ random: () => 1 - 1e-9 });
  const high = openRateLimitBackoffMs(1);
  assert.equal(low, 1000);
  assert.ok(mid > low && mid < OPEN_RATE_LIMIT_INITIAL_BACKOFF_MS);
  assert.equal(high, OPEN_RATE_LIMIT_INITIAL_BACKOFF_MS);
  assert.notEqual(low, high);
  for (const delay of [low, mid, high]) {
    assert.ok(delay >= 1000);
    assert.ok(delay <= OPEN_RATE_LIMIT_INITIAL_BACKOFF_MS);
  }
});

test("plateau backoff: injectable random yields distinct delays within [INITIAL, MAX]", () => {
  const plateauAttempt = 12;
  setOpenRateLimitTimingForTests({ random: () => 0 });
  const low = openRateLimitBackoffMs(plateauAttempt);
  setOpenRateLimitTimingForTests({ random: () => 0.5 });
  const mid = openRateLimitBackoffMs(plateauAttempt);
  setOpenRateLimitTimingForTests({ random: () => 1 - 1e-9 });
  const high = openRateLimitBackoffMs(plateauAttempt);
  assert.equal(low, OPEN_RATE_LIMIT_INITIAL_BACKOFF_MS);
  assert.ok(mid > low && mid < OPEN_RATE_LIMIT_MAX_BACKOFF_MS);
  assert.equal(high, OPEN_RATE_LIMIT_MAX_BACKOFF_MS);
  assert.notEqual(low, high);
  for (const delay of [low, mid, high]) {
    assert.ok(delay >= OPEN_RATE_LIMIT_INITIAL_BACKOFF_MS);
    assert.ok(delay <= OPEN_RATE_LIMIT_MAX_BACKOFF_MS);
  }
});

test("(a) one RateLimitError on open then success", async () => {
  const clock = fakeClock();
  setOpenRateLimitTimingForTests({ now: clock.now, sleep: clock.sleep });
  const cursor = fakeCursor(async function* () {
    yield say("done");
  });
  let openCalls = 0;
  let sendCalls = 0;
  const baseCreate = cursor.createAgent;
  cursor.createAgent = async (opts: any) => {
    openCalls += 1;
    if (openCalls === 1) throw rateLimitErr();
    const agent = await baseCreate(opts);
    const baseSend = agent.send.bind(agent);
    agent.send = async (msg: unknown, options?: unknown) => {
      sendCalls += 1;
      return baseSend(msg, options);
    };
    return agent;
  };
  const { finish } = await streamFinish(adapterFor(cursor), [user("hi")]);
  assert.equal(finish.kind, "stop");
  assert.equal(openCalls, 2);
  assert.equal(sendCalls, 1);
});

test("(b) persistent RateLimitError ends with CURSOR_RATE_LIMITED within ceiling", async () => {
  const clock = fakeClock();
  setOpenRateLimitTimingForTests({ now: clock.now, sleep: clock.sleep });
  const cursor = fakeCursor(async function* () {});
  cursor.createAgent = async () => {
    throw rateLimitErr();
  };
  await withCursorDebug("1", async (file) => {
    const { finish } = await streamFinish(adapterFor(cursor), [user("hi")]);
    assert.equal(finish.kind, "error");
    assert.equal(finish.failure?.code, "CURSOR_RATE_LIMITED");
    const line = parseTurnFinishes(fs.readFileSync(file, "utf8")).at(-1);
    assert.equal(line?.stage, "open");
    assert.equal(line?.failureCode, "CURSOR_RATE_LIMITED");
    assert.ok((line?.rateLimitWaitMs ?? 0) > 0);
    assert.ok((line?.rateLimitAttempts ?? 0) > 1);
    assert.ok((line?.rateLimitWaitMs ?? 0) <= OPEN_RATE_LIMIT_TOTAL_WAIT_CEILING_MS);
  });
});

test("(c) non-rate-limit open error is not retried", async () => {
  const clock = fakeClock();
  setOpenRateLimitTimingForTests({ now: clock.now, sleep: clock.sleep });
  let createCalls = 0;
  const cursor = fakeCursor(async function* () {});
  cursor.createAgent = async () => {
    createCalls += 1;
    throw new Error("auth broke");
  };
  const { finish } = await streamFinish(adapterFor(cursor), [user("hi")]);
  assert.equal(finish.kind, "error");
  assert.equal(createCalls, 1);
  assert.notEqual(finish.failure?.code, "CURSOR_RATE_LIMITED");
});

test("(d) abort during backoff yields aborted without extra attempts", async () => {
  const clock = fakeClock();
  const ac = new AbortController();
  setOpenRateLimitTimingForTests({
    now: clock.now,
    sleep: async (ms, signal) => {
      ac.abort();
      return clock.sleep(ms, signal);
    },
  });
  let createCalls = 0;
  const cursor = fakeCursor(async function* () {});
  const baseCreate = cursor.createAgent;
  cursor.createAgent = async (opts: any) => {
    createCalls += 1;
    if (createCalls === 1) throw rateLimitErr();
    return baseCreate(opts);
  };
  const chunks: any[] = [];
  const adapter = adapterFor(cursor);
  for await (const c of adapter.stream({
    provider: "cursor",
    model: "m",
    messages: [user("hi")],
    tools: [readTool],
    sessionId: "sess-abort-rate",
    signal: ac.signal,
  })) {
    chunks.push(c);
  }
  const finish = chunks.at(-1)?.reason;
  assert.equal(finish?.kind, "aborted");
  assert.equal(createCalls, 1);
});

test("(e) RateLimitError after prompt sent is not retried", async () => {
  const clock = fakeClock();
  setOpenRateLimitTimingForTests({ now: clock.now, sleep: clock.sleep });
  const cursor = fakeCursor(async function* () {
    yield say("first");
  });
  let createCalls = 0;
  const baseCreate = cursor.createAgent;
  cursor.createAgent = async (opts: any) => {
    createCalls += 1;
    const agent = await baseCreate(opts);
    const baseSend = agent.send.bind(agent);
    let sends = 0;
    agent.send = async (msg: unknown, options?: unknown) => {
      sends += 1;
      if (sends > 1) throw rateLimitErr();
      return baseSend(msg, options);
    };
    return agent;
  };
  const adapter = adapterFor(cursor);
  await streamFinish(adapter, [user("a")]);
  const assistant = {
    id: nextId(),
    role: "assistant",
    content: text("first"),
  };
  const { finish } = await streamFinish(adapter, [user("a"), assistant, user("b")]);
  assert.equal(createCalls, 1);
  assert.equal(finish.kind, "error");
  assert.notEqual(finish.failure?.code, "CURSOR_RATE_LIMITED");
});

test("(e2) sqlite BUSY on sendFirst does not call createAgent again", async () => {
  const clock = fakeClock();
  setOpenRateLimitTimingForTests({ now: clock.now, sleep: clock.sleep });
  const cursor = fakeCursor(async function* () {});
  let createCalls = 0;
  const baseCreate = cursor.createAgent;
  cursor.createAgent = async (opts: any) => {
    createCalls += 1;
    const agent = await baseCreate(opts);
    agent.send = async (msg: unknown, options?: unknown) => {
      void msg;
      void options;
      throw sqliteErr(5);
    };
    return agent;
  };
  const { finish } = await streamFinish(adapterFor(cursor), [user("hi")]);
  assert.equal(createCalls, 1);
  assert.equal(finish.kind, "error");
});

test("(f) exhaustion turnFinish has attempts and wait; API key does not leak", async () => {
  const secret = "sk-live-secret-must-not-appear-in-log";
  const clock = fakeClock();
  setOpenRateLimitTimingForTests({ now: clock.now, sleep: clock.sleep });
  const logRoot = fs.mkdtempSync(path.join(os.tmpdir(), "rate-limit-finish-"));
  setProviderRootForTests(logRoot);
  const cursor = fakeCursor(async function* () {});
  cursor.createAgent = async (opts: any) => {
    if (opts.apiKey === secret) throw rateLimitErr(`rate limited while using ${secret}`);
    throw rateLimitErr();
  };
  await withCursorDebug("1", async (file) => {
    const { finish } = await streamFinish(adapterFor(cursor, { apiKey: secret }), [user("hi")]);
    assert.equal(finish.failure?.code, "CURSOR_RATE_LIMITED");
    const raw = fs.readFileSync(file, "utf8");
    assert.equal(raw.includes(secret), false);
    const line = parseTurnFinishes(raw).at(-1);
    assert.equal(line?.stage, "open");
    assert.equal(line?.failureCode, "CURSOR_RATE_LIMITED");
    assert.ok(Number.isFinite(line?.rateLimitAttempts));
    assert.ok(Number.isFinite(line?.rateLimitWaitMs));
  });
  fs.rmSync(logRoot, { recursive: true, force: true });
});

test("(f2) sqliteBusy exhaustion turnFinish has sqliteBusyAttempts and waitMs", async () => {
  const clock = fakeClock();
  setOpenRateLimitTimingForTests({
    now: clock.now,
    sleep: clock.sleep,
    sqliteBackoffForAttempt: () => 50,
    random: () => 0,
  });
  const logRoot = fs.mkdtempSync(path.join(os.tmpdir(), "sqlite-finish-"));
  setProviderRootForTests(logRoot);
  const cursor = fakeCursor(async function* () {});
  cursor.createAgent = async () => {
    throw sqliteErr(5);
  };
  await withCursorDebug("1", async (file) => {
    const { finish } = await streamFinish(adapterFor(cursor), [user("hi")]);
    assert.equal(finish.kind, "error");
    const line = parseTurnFinishes(fs.readFileSync(file, "utf8")).at(-1);
    assert.equal(line?.stage, "open");
    assert.ok(line?.sqliteBusyAttempts !== undefined && line.sqliteBusyAttempts > 1);
    assert.ok(line?.sqliteBusyWaitMs !== undefined && line.sqliteBusyWaitMs > 0);
  });
  fs.rmSync(logRoot, { recursive: true, force: true });
});

function runRealSleepChild(): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const childSource = [
    "import { RateLimitError } from '@cursor/sdk';",
    "import { openWithRateLimitRetry, setOpenRateLimitTimingForTests } from './src/open-rate-limit.ts';",
    "setOpenRateLimitTimingForTests({ backoffForAttempt: () => 50, random: () => 0 });",
    "let n = 0;",
    "const { value, stats } = await openWithRateLimitRetry(async () => {",
    "  n++;",
    "  if (n === 1) throw new RateLimitError('limit', { code: 'rate_limit_exceeded', status: 429 });",
    "  return 'ok';",
    "});",
    "console.log(JSON.stringify({ value, stats }));",
  ].join("\n");
  return new Promise((resolve, reject) => {
    const proc = spawn(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", childSource],
      { cwd: repoRoot, env: process.env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    proc.stdout?.on("data", (c) => (stdout += String(c)));
    proc.stderr?.on("data", (c) => (stderr += String(c)));
    proc.on("error", reject);
    proc.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("real sleepWithAbort: child process survives ~50ms backoff and exits 0", async () => {
  const { code, stdout, stderr } = await runRealSleepChild();
  assert.equal(code, 0, `expected exit 0, stderr=${stderr}`);
  const payload = JSON.parse(stdout.trim());
  assert.equal(payload.value, "ok");
  assert.equal(payload.stats.attempts, 2);
  assert.equal(payload.stats.waitMs, 50);
});

test("real sleepWithAbort: abort during 5000ms pause rejects before delay elapses", async () => {
  setOpenRateLimitTimingForTests({ backoffForAttempt: () => 5000, random: () => 0 });
  const ac = new AbortController();
  let calls = 0;
  const started = Date.now();
  try {
    const pending = openWithRateLimitRetry(
      async () => {
        calls += 1;
        if (calls === 1) throw rateLimitErr();
        return "ok";
      },
      ac.signal,
    );
    setImmediate(() => ac.abort());
    await assert.rejects(pending, (err: unknown) => err instanceof DOMException && err.name === "AbortError");
    assert.ok(Date.now() - started < 1000);
    assert.equal(calls, 1);
  } finally {
    setOpenRateLimitTimingForTests(undefined);
  }
});

test("openRateLimit: throwing debug sink on wait line still completes turn", async () => {
  const clock = fakeClock();
  setOpenRateLimitTimingForTests({ now: clock.now, sleep: clock.sleep, random: () => 0 });
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  await withCursorDebug("1", async (file) => {
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: unknown, ...args: unknown[]) => {
      const text = String(chunk);
      if (text.includes("openRateLimit wait")) throw new Error("openRateLimit sink failed");
      return origWrite(chunk as any, ...(args as [any?, any?]));
    }) as typeof process.stderr.write;
    try {
      const cursor = fakeCursor(async function* () {
        yield say("ok");
      });
      let opens = 0;
      const baseCreate = cursor.createAgent;
      cursor.createAgent = async (opts: any) => {
        opens += 1;
        if (opens === 1) throw rateLimitErr();
        return baseCreate(opts);
      };
      const { finish } = await streamFinish(adapterFor(cursor), [user("hi")]);
      assert.equal(finish.kind, "stop");
      assert.equal(opens, 2);
    } finally {
      process.stderr.write = origWrite;
    }
    const summary = parseTurnSummaries(fs.readFileSync(file, "utf8")).at(-1);
    assert.equal(summary?.rateLimitAttempts, 2);
    assert.equal(unhandled.length, 0);
  });
  process.off("unhandledRejection", onUnhandled);
});

test("sqliteBusy: extended errcode 261 (SQLITE_BUSY_RECOVERY) is classified", () => {
  assert.equal(isSqliteBusyError(sqliteErr(261)), true);
});

test(
  "sqliteBusy: non-numeric errcode on outer ERR_SQLITE_ERROR still walks cause",
  { timeout: 500 },
  () => {
    assert.equal(isSqliteBusyError(sqliteErrNonNumericTopWithBusyCause()), true);
  },
);

test("sqliteBusy: errcode 5 or 6 in cause chain is retried", async () => {
  const clock = fakeClock();
  setOpenRateLimitTimingForTests({
    now: clock.now,
    sleep: clock.sleep,
    sqliteBackoffForAttempt: () => 50,
    random: () => 0,
  });
  let calls = 0;
  const { value, stats } = await openWithRateLimitRetry(async () => {
    calls += 1;
    if (calls <= 2) throw sqliteErr(5);
    if (calls === 3) throw sqliteErr(6);
    return "ok";
  });
  assert.equal(value, "ok");
  assert.equal(calls, 4);
  assert.equal(stats.sqliteBusyAttempts, 4);
  assert.ok(stats.sqliteBusyWaitMs >= 150);
  assert.equal(stats.rateLimitAttempts, 0);
});

test("sqliteBusy: errcode 5 on top-level error is retried", async () => {
  const clock = fakeClock();
  setOpenRateLimitTimingForTests({ now: clock.now, sleep: clock.sleep, sqliteBackoffForAttempt: () => 50 });
  let calls = 0;
  await openWithRateLimitRetry(async () => {
    calls += 1;
    if (calls === 1) throw sqliteErr(5, true);
    return 1;
  });
  assert.equal(calls, 2);
});

test("sqliteBusy: deep cause chain and cyclic cause do not hang", async () => {
  assert.equal(isSqliteBusyError(sqliteErrDeep(5, 4)), true);
  assert.equal(isSqliteBusyError(sqliteErrCycle()), true);
  const clock = fakeClock();
  setOpenRateLimitTimingForTests({ now: clock.now, sleep: clock.sleep, sqliteBackoffForAttempt: () => 1 });
  let calls = 0;
  await openWithRateLimitRetry(async () => {
    calls += 1;
    if (calls === 1) throw sqliteErrDeep(5, 10);
    return true;
  });
  assert.equal(calls, 2);
});

test("sqliteBusy: other errcode is not retried", async () => {
  const clock = fakeClock();
  setOpenRateLimitTimingForTests({ now: clock.now, sleep: clock.sleep });
  let calls = 0;
  await assert.rejects(
    openWithRateLimitRetry(async () => {
      calls += 1;
      throw sqliteErr(19);
    }),
  );
  assert.equal(calls, 1);
});

test("sqliteBusy: message-only database is locked is not retried", async () => {
  let calls = 0;
  await assert.rejects(
    openWithRateLimitRetry(async () => {
      calls += 1;
      throw new Error("database is locked");
    }),
  );
  assert.equal(calls, 1);
  assert.equal(isSqliteBusyError(new Error("database is locked")), false);
});

test("sqliteBusy: first open BUSY then success requires two open() calls", async () => {
  const clock = fakeClock();
  setOpenRateLimitTimingForTests({ now: clock.now, sleep: clock.sleep, sqliteBackoffForAttempt: () => 50 });
  let opens = 0;
  const wrapped = async () => {
    opens += 1;
    if (opens === 1) throw sqliteErr(5);
    return { created: true };
  };
  await openWithRateLimitRetry(wrapped);
  assert.equal(opens, 2);
});

test("sqliteBusy exhaustion throws OpenSqliteBusyExhaustedError with stats", async () => {
  const clock = fakeClock();
  setOpenRateLimitTimingForTests({
    now: clock.now,
    sleep: clock.sleep,
    sqliteBackoffForAttempt: () => 50,
    random: () => 0,
  });
  let calls = 0;
  await assert.rejects(
    openWithRateLimitRetry(async () => {
      calls += 1;
      throw sqliteErr(5);
    }),
    (err: unknown) => {
      assert.ok(err instanceof OpenSqliteBusyExhaustedError, String(err));
      assert.equal(err.attempts, OPEN_SQLITE_BUSY_MAX_RETRIES + 1);
      assert.ok(err.waitMs > 0);
      assert.ok(isSqliteBusyError(err.cause));
      return true;
    },
  );
  assert.equal(calls, OPEN_SQLITE_BUSY_MAX_RETRIES + 1);
});

test("OpenRateLimitExhaustedError.waitMs counts only rate-limit sleep after sqlite_busy", async () => {
  const clock = fakeClock();
  setOpenRateLimitTimingForTests({
    now: clock.now,
    sleep: clock.sleep,
    backoffForAttempt: () => 100,
    sqliteBackoffForAttempt: () => 50,
    random: () => 0,
  });
  let calls = 0;
  await assert.rejects(
    openWithRateLimitRetry(async () => {
      calls += 1;
      if (calls === 1) throw sqliteErr(5);
      throw rateLimitErr();
    }),
    (err: unknown) => {
      assert.ok(err instanceof OpenRateLimitExhaustedError, String(err));
      const expectedRateLimitPauses = OPEN_RATE_LIMIT_MAX_ATTEMPTS - 2;
      assert.equal(err.waitMs, expectedRateLimitPauses * 100);
      assert.equal(err.attempts, expectedRateLimitPauses + 1);
      return true;
    },
  );
});

test("rate limit only: pause delays match #37 attempt-index backoff", async () => {
  const delays: number[] = [];
  const clock = fakeClock();
  setOpenRateLimitTimingForTests({
    now: clock.now,
    sleep: clock.sleep,
    backoffForAttempt: (n) => 1000 * n,
    random: () => 0,
  });
  let calls = 0;
  await openWithRateLimitRetry(
    async () => {
      calls += 1;
      if (calls <= 3) throw rateLimitErr();
      return "done";
    },
    undefined,
    {
      onRateLimitPause: (info) => {
        delays.push(info.pauseMs);
      },
    },
  );
  assert.deepEqual(delays, [1000, 2000, 3000]);
});

test("open retry alternates rate limit and sqlite busy with separate counters", async () => {
  const clock = fakeClock();
  setOpenRateLimitTimingForTests({
    now: clock.now,
    sleep: clock.sleep,
    backoffForAttempt: () => 100,
    sqliteBackoffForAttempt: () => 40,
    random: () => 0,
  });
  let calls = 0;
  const { stats } = await openWithRateLimitRetry(async () => {
    calls += 1;
    if (calls === 1) throw rateLimitErr();
    if (calls === 2) throw sqliteErr(5);
    return "done";
  });
  assert.equal(calls, 3);
  assert.equal(stats.rateLimitAttempts, 2);
  assert.equal(stats.sqliteBusyAttempts, 2);
  assert.equal(stats.rateLimitWaitMs, 100);
  assert.equal(stats.sqliteBusyWaitMs, 40);
});

test("sqliteBusy backoff: uniform in [MIN, MAX] plateau", () => {
  const plateauAttempt = 8;
  setOpenRateLimitTimingForTests({ random: () => 0 });
  const low = openSqliteBusyBackoffMs(plateauAttempt);
  setOpenRateLimitTimingForTests({ random: () => 1 - 1e-9 });
  const high = openSqliteBusyBackoffMs(plateauAttempt);
  assert.equal(low, OPEN_SQLITE_BUSY_MIN_BACKOFF_MS);
  assert.equal(high, OPEN_SQLITE_BUSY_MAX_BACKOFF_MS);
});

test("isTransientServerError: gateway HTML and status 502", () => {
  assert.equal(isTransientServerError(gateway502Err()), true);
  assert.equal(isTransientServerError(gateway502ErrNoStatus()), true);
  assert.equal(isTransientServerError(bareNetworkErr()), false);
  assert.equal(isTransientServerError(new AuthenticationError("bad key", { status: 401 })), false);
  assert.equal(
    isTransientServerError(new NetworkError("not found", { status: 404, code: "not_found", isRetryable: false })),
    false,
  );
  assert.equal(
    isTransientServerError(
      new NetworkError("[unknown] <html><title>500 Internal Server Error</title></html>", {
        status: 500,
        isRetryable: true,
      }),
    ),
    false,
  );
  assert.equal(
    isTransientServerError(new NetworkError("edge", { status: 520, code: "unknown", isRetryable: true })),
    false,
  );
});

test("openWithRateLimitRetry: NetworkError status 500 is not retried", async () => {
  let calls = 0;
  await assert.rejects(
    () =>
      openWithRateLimitRetry(async () => {
        calls += 1;
        throw new NetworkError("internal", { status: 500, code: "unknown", isRetryable: true });
      }),
    (err: unknown) => err instanceof NetworkError,
  );
  assert.equal(calls, 1);
});

test("server_error exhaustion by attempts uses OpenServerErrorExhaustedError", async () => {
  const clock = fakeClock();
  setOpenRateLimitTimingForTests({
    now: clock.now,
    sleep: clock.sleep,
    backoffForAttempt: () => 1,
    random: () => 0,
  });
  const gateway = gateway502Err();
  let calls = 0;
  await assert.rejects(
    () =>
      openWithRateLimitRetry(async () => {
        calls += 1;
        throw gateway;
      }),
    (err: unknown) => err instanceof OpenServerErrorExhaustedError,
  );
  assert.equal(calls, OPEN_SERVER_ERROR_MAX_RETRIES + 1);
});

test("server_error exhaustion by wait ceiling", async () => {
  const clock = fakeClock();
  setOpenRateLimitTimingForTests({
    now: clock.now,
    sleep: clock.sleep,
    backoffForAttempt: () => OPEN_SERVER_ERROR_TOTAL_WAIT_CEILING_MS,
    random: () => 0,
  });
  let calls = 0;
  await assert.rejects(
    () =>
      openWithRateLimitRetry(async () => {
        calls += 1;
        throw gateway502Err();
      }),
    (err: unknown) => err instanceof OpenServerErrorExhaustedError,
  );
  assert.equal(calls, 2);
});

test("mixed 502 then 429: independent server and rate-limit counters", async () => {
  const clock = fakeClock();
  setOpenRateLimitTimingForTests({
    now: clock.now,
    sleep: clock.sleep,
    backoffForAttempt: () => 10,
    random: () => 0,
  });
  let calls = 0;
  const { stats } = await openWithRateLimitRetry(async () => {
    calls += 1;
    if (calls === 1) throw gateway502Err();
    if (calls === 2) throw rateLimitErr();
    return "ok";
  });
  assert.equal(calls, 3);
  assert.equal(stats.serverErrorAttempts, 2);
  assert.equal(stats.serverErrorWaitMs, 10);
  assert.equal(stats.rateLimitAttempts, 2);
  assert.equal(stats.rateLimitWaitMs, 10);
});

test("server_error respects shared max 16 open calls after rate limits", async () => {
  const clock = fakeClock();
  setOpenRateLimitTimingForTests({
    now: clock.now,
    sleep: clock.sleep,
    backoffForAttempt: () => 1,
    random: () => 0,
  });
  let calls = 0;
  await assert.rejects(
    () =>
      openWithRateLimitRetry(async () => {
        calls += 1;
        if (calls <= 15) throw rateLimitErr();
        throw gateway502Err();
      }),
    (err: unknown) => err instanceof OpenServerErrorExhaustedError,
  );
  assert.equal(calls, 16);
});

test("server_error respects shared 180s sleep ceiling after rate limits", async () => {
  const clock = fakeClock();
  let slept = 0;
  setOpenRateLimitTimingForTests({
    now: clock.now,
    sleep: async (ms, signal) => {
      slept += ms;
      return clock.sleep(ms, signal);
    },
    backoffForAttempt: () => 12_000,
    random: () => 0,
  });
  let calls = 0;
  await assert.rejects(
    () =>
      openWithRateLimitRetry(async () => {
        calls += 1;
        if (calls <= 14) throw rateLimitErr();
        throw gateway502Err();
      }),
    (err: unknown) => err instanceof OpenServerErrorExhaustedError,
  );
  assert.ok(slept <= OPEN_RATE_LIMIT_TOTAL_WAIT_CEILING_MS);
  assert.equal(calls, 16);
});

test("server_error 30s wall clock includes slow open() duration", async () => {
  let t = 0;
  const clock = {
    now: () => t,
    sleep: async (ms: number, signal?: AbortSignal) => {
      t += ms;
      if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
    },
  };
  setOpenRateLimitTimingForTests({
    now: clock.now,
    sleep: clock.sleep,
    backoffForAttempt: () => 1,
    random: () => 0,
  });
  const openCost = 16_000;
  let calls = 0;
  await assert.rejects(
    () =>
      openWithRateLimitRetry(async () => {
        calls += 1;
        t += openCost;
        throw new NetworkError("504", { status: 504, code: "unknown", isRetryable: true });
      }),
    (err: unknown) => err instanceof OpenServerErrorExhaustedError,
  );
  assert.equal(calls, 3);
  assert.ok(t >= OPEN_SERVER_ERROR_TOTAL_WAIT_CEILING_MS);
});

test("server_error: shared 180s ceiling hits before 16 attempts (long 429 then 502)", async () => {
  const clock = fakeClock();
  let slept = 0;
  setOpenRateLimitTimingForTests({
    now: clock.now,
    sleep: async (ms, signal) => {
      slept += ms;
      return clock.sleep(ms, signal);
    },
    backoffForAttempt: () => 60_000,
    random: () => 0,
  });
  let calls = 0;
  await assert.rejects(
    () =>
      openWithRateLimitRetry(async () => {
        calls += 1;
        if (calls <= 3) throw rateLimitErr();
        throw gateway502Err();
      }),
    (err: unknown) => err instanceof OpenServerErrorExhaustedError,
  );
  assert.equal(calls, 4);
  assert.ok(calls < OPEN_RATE_LIMIT_MAX_ATTEMPTS);
  assert.equal(slept, OPEN_RATE_LIMIT_TOTAL_WAIT_CEILING_MS);
});

test("attachPartialStats: frozen auth after 502 rethrows auth without TypeError", async () => {
  const clock = fakeClock();
  setOpenRateLimitTimingForTests({ now: clock.now, sleep: clock.sleep, backoffForAttempt: () => 5 });
  let calls = 0;
  let thrown: unknown;
  try {
    await openWithRateLimitRetry(async () => {
      calls += 1;
      if (calls === 1) throw gateway502Err();
      const err = new AuthenticationError("bad", { status: 401, isRetryable: false });
      Object.freeze(err);
      throw err;
    });
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown instanceof AuthenticationError);
  assert.notEqual((thrown as Error).name, "TypeError");
  assert.equal(openRetryStatsFromError(thrown), undefined);
  assert.equal(calls, 2);
});

test("openRetryStatsFromError: 502 then auth propagates server counters", async () => {
  const clock = fakeClock();
  setOpenRateLimitTimingForTests({ now: clock.now, sleep: clock.sleep, backoffForAttempt: () => 5 });
  let calls = 0;
  let thrown: unknown;
  try {
    await openWithRateLimitRetry(async () => {
      calls += 1;
      if (calls === 1) throw gateway502Err();
      throw new AuthenticationError("bad", { status: 401, isRetryable: false });
    });
  } catch (err) {
    thrown = err;
  }
  assert.ok(thrown instanceof AuthenticationError);
  const partial = openRetryStatsFromError(thrown);
  assert.equal(partial?.serverErrorAttempts, 2);
  assert.equal(partial?.serverErrorWaitMs, 5);
  assert.equal(calls, 2);
});

test("(g6) turnFinish has serverErrorAttempts after 502 then auth on open", async () => {
  const clock = fakeClock();
  setOpenRateLimitTimingForTests({ now: clock.now, sleep: clock.sleep, backoffForAttempt: () => 5 });
  const cursor = fakeCursor(async function* () {});
  let calls = 0;
  cursor.createAgent = async () => {
    calls += 1;
    if (calls === 1) throw gateway502Err();
    throw new AuthenticationError("bad", { status: 401, isRetryable: false });
  };
  await withCursorDebug("1", async (file) => {
    const { finish } = await streamFinish(adapterFor(cursor, { apiKey: "test-api-key-val" }), [user("hi")]);
    assert.equal(finish.kind, "error");
    const line = parseTurnFinishes(fs.readFileSync(file, "utf8")).at(-1);
    assert.equal(line?.stage, "open");
    assert.equal(line?.serverErrorAttempts, 2);
    assert.equal(line?.serverErrorWaitMs, 5);
  });
});

test("mixed 502 then sqlite_busy: independent counters", async () => {
  const clock = fakeClock();
  setOpenRateLimitTimingForTests({
    now: clock.now,
    sleep: clock.sleep,
    backoffForAttempt: () => 10,
    sqliteBackoffForAttempt: () => 5,
    random: () => 0,
  });
  let calls = 0;
  const { stats } = await openWithRateLimitRetry(async () => {
    calls += 1;
    if (calls === 1) throw gateway502Err();
    if (calls === 2) throw sqliteErr(5);
    return "ok";
  });
  assert.equal(calls, 3);
  assert.equal(stats.serverErrorAttempts, 2);
  assert.equal(stats.serverErrorWaitMs, 10);
  assert.equal(stats.sqliteBusyAttempts, 2);
  assert.equal(stats.sqliteBusyWaitMs, 5);
  assert.equal(stats.rateLimitAttempts, 0);
});

test("(g1) one gateway 502 NetworkError on open then success", async () => {
  const clock = fakeClock();
  setOpenRateLimitTimingForTests({ now: clock.now, sleep: clock.sleep });
  const cursor = fakeCursor(async function* () {
    yield say("done");
  });
  let openCalls = 0;
  const baseCreate = cursor.createAgent;
  cursor.createAgent = async (opts: any) => {
    openCalls += 1;
    if (openCalls === 1) throw gateway502Err();
    return baseCreate(opts);
  };
  const { finish } = await streamFinish(adapterFor(cursor), [user("hi")]);
  assert.equal(finish.kind, "stop");
  assert.equal(openCalls, 2);
});

test("(g2) persistent gateway 502 ends with CURSOR_RUN_FAILED", async () => {
  const clock = fakeClock();
  setOpenRateLimitTimingForTests({
    now: clock.now,
    sleep: clock.sleep,
    backoffForAttempt: () => 1,
    random: () => 0,
  });
  const cursor = fakeCursor(async function* () {});
  let openCalls = 0;
  cursor.createAgent = async () => {
    openCalls += 1;
    throw gateway502Err();
  };
  await withCursorDebug("1", async (file) => {
    const { finish } = await streamFinish(adapterFor(cursor, { apiKey: "test-api-key-val" }), [user("hi")]);
    assert.equal(finish.kind, "error");
    assert.equal(finish.failure?.code, "CURSOR_RUN_FAILED");
    assert.equal(openCalls, OPEN_SERVER_ERROR_MAX_RETRIES + 1);
    assert.equal(finish.failure?.message, "[unknown] HTTP 502 html body omitted");
    const line = parseTurnFinishes(fs.readFileSync(file, "utf8")).at(-1);
    assert.equal(line?.stage, "open");
    assert.equal(line?.failureCode, "CURSOR_RUN_FAILED");
    assert.ok((line?.serverErrorAttempts ?? 0) > 1);
    assert.ok((line?.serverErrorWaitMs ?? 0) > 0);
    const raw = fs.readFileSync(file, "utf8");
    assert.equal(raw.includes("<html>"), false);
    assert.equal(raw.includes(GATEWAY_502_HTML), false);
  });
});

test("(g5) finish failure message keeps long plain text without HTML compaction", async () => {
  const long = `line one\n${"x".repeat(400)}`;
  const cursor = fakeCursor(async function* () {});
  cursor.createAgent = async () => {
    throw new Error(long);
  };
  const { finish } = await streamFinish(adapterFor(cursor), [user("hi")]);
  assert.equal(finish.kind, "error");
  assert.equal(finish.failure?.message, long);
  assert.ok((finish.failure?.message?.length ?? 0) > 300);
});

test("(g3) 4xx NetworkError on open is not retried", async () => {
  const clock = fakeClock();
  setOpenRateLimitTimingForTests({ now: clock.now, sleep: clock.sleep });
  let openCalls = 0;
  const cursor = fakeCursor(async function* () {});
  cursor.createAgent = async () => {
    openCalls += 1;
    throw new NetworkError("not found", { status: 404, code: "not_found", isRetryable: false });
  };
  const { finish } = await streamFinish(adapterFor(cursor), [user("hi")]);
  assert.equal(finish.kind, "error");
  assert.equal(openCalls, 1);
});

test("(g4) abort during server_error backoff yields aborted without extra open calls", async () => {
  const clock = fakeClock();
  const ac = new AbortController();
  setOpenRateLimitTimingForTests({
    now: clock.now,
    sleep: async (ms, signal) => {
      ac.abort();
      return clock.sleep(ms, signal);
    },
  });
  let openCalls = 0;
  const cursor = fakeCursor(async function* () {});
  const baseCreate = cursor.createAgent;
  cursor.createAgent = async (opts: any) => {
    openCalls += 1;
    if (openCalls === 1) throw gateway502Err();
    return baseCreate(opts);
  };
  const chunks: any[] = [];
  const adapter = adapterFor(cursor);
  for await (const c of adapter.stream({
    provider: "cursor",
    model: "m",
    messages: [user("hi")],
    tools: [readTool],
    sessionId: "sess-abort-502",
    signal: ac.signal,
  })) {
    chunks.push(c);
  }
  const finish = chunks.at(-1)?.reason;
  assert.equal(finish?.kind, "aborted");
  assert.equal(openCalls, 1);
});

test("openRateLimit wait debug line on retry omits api key", async () => {
  const secret = "sk-sentinel-must-not-appear-in-openRateLimit-log";
  const clock = fakeClock();
  setOpenRateLimitTimingForTests({ now: clock.now, sleep: clock.sleep, random: () => 0 });
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  let opens = 0;
  const baseCreate = cursor.createAgent;
  cursor.createAgent = async (opts: any) => {
    opens += 1;
    if (opens === 1) throw rateLimitErr(`blocked ${secret}`);
    return baseCreate(opts);
  };
  await withCursorDebug("1", async (file) => {
    await streamFinish(adapterFor(cursor, { apiKey: secret }), [user("hi")]);
    const raw = fs.readFileSync(file, "utf8");
    assert.match(raw, /openRateLimit wait attempt=1 pauseMs=\d+ stage=open reason=rate_limit/);
    assert.equal(raw.includes(secret), false);
    const summary = parseTurnSummaries(raw).at(-1);
    assert.equal(summary?.rateLimitAttempts, 2);
    assert.ok((summary?.rateLimitWaitMs ?? 0) > 0);
  });
});
