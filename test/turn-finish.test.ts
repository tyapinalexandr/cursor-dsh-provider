import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CursorAdapter } from "../src/adapter.ts";
import { resetDebugLogForTests, setProviderRootForTests } from "../src/debug-log.ts";
import { Reply } from "../src/reply.ts";
import {
  flushResumeIO,
  resetResumeModuleStateForTests,
  resumeSessionFilePathForTests,
} from "../src/session-persist.ts";
import { applyWorkingOverrides, modelParams } from "../src/models.ts";
import { hash } from "../src/prompt.ts";
import { closeAllCursorSessions, cursorSessionCount, runTurn } from "../src/session.ts";
import type { TurnFinishStage } from "../src/turn-debug.ts";
import { withCursorDebug } from "./debug-env.ts";

const readTool = { name: "read", description: "Read", parameters: { type: "object", properties: { path: { type: "string" } } } };

let seq = 0;
const nextId = () => `msg-${++seq}`;
const text = (t: string) => [{ type: "text", text: t }];
const user = (t: string) => ({ id: nextId(), role: "user", content: text(t), source: { kind: "user" } });
const say = (t: string) => ({ type: "assistant", message: { content: [{ type: "text", text: t }] } });

function fakeCursor(script: (ctx: any) => AsyncGenerator<any, any, void>) {
  const created: any[] = [];
  const resumeCalls: { agentId: string; opts: any }[] = [];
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
  const resumeAgent = async (agentId: string, opts: any) => {
    resumeCalls.push({ agentId, opts });
    return createAgent({ ...opts, agentId });
  };
  return { createAgent, resumeAgent, resumeCalls, created };
}

function adapterFor(cursor: { createAgent: any; resumeAgent?: any }, extra: any = {}) {
  return new CursorAdapter({
    createAgent: cursor.createAgent,
    resumeAgent: cursor.resumeAgent,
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
    sessionId: "sess-turn-finish",
    ...options,
  })) {
    chunks.push(c);
  }
  return { chunks, finish: chunks.at(-1)?.reason };
}

function requestedSignatureFor(adapterModel = "m"): string {
  const params = applyWorkingOverrides("m", modelParams({ id: adapterModel }, undefined, "m", undefined), undefined);
  return hash(JSON.stringify(["m", params ?? []]));
}

function parseTurnFinishes(logText: string) {
  return logText
    .split("\n")
    .filter((line) => line.includes("turnFinish "))
    .map((line) => JSON.parse(line.slice(line.indexOf("turnFinish ") + "turnFinish ".length)));
}

afterEach(() => {
  closeAllCursorSessions();
  resetDebugLogForTests();
});

test("turnFinish: absent without DSH_CURSOR_DEBUG", async () => {
  const logRoot = fs.mkdtempSync(path.join(os.tmpdir(), "turn-finish-no-debug-"));
  setProviderRootForTests(logRoot);
  const prevDebug = process.env.DSH_CURSOR_DEBUG;
  delete process.env.DSH_CURSOR_DEBUG;
  delete process.env.DSH_CURSOR_DEBUG_FILE;
  let stderr = "";
  const origWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: unknown, ...args: unknown[]) => {
    stderr += String(chunk);
    return origWrite(chunk as any, ...(args as [any?, any?]));
  }) as typeof process.stderr.write;
  const cursor = fakeCursor(async function* () {});
  cursor.createAgent = async () => {
    throw new Error("open failed");
  };
  try {
    const { finish } = await streamFinish(adapterFor(cursor), [user("hi")]);
    assert.equal(finish.kind, "error");
    assert.doesNotMatch(stderr, /turnFinish /);
    assert.equal(fs.existsSync(path.join(logRoot, "debug.log")), false);
  } finally {
    process.stderr.write = origWrite;
    if (prevDebug === undefined) delete process.env.DSH_CURSOR_DEBUG;
    else process.env.DSH_CURSOR_DEBUG = prevDebug;
    setProviderRootForTests(undefined);
    resetDebugLogForTests();
    fs.rmSync(logRoot, { recursive: true, force: true });
  }
});

test("turnFinish: reply.finish matches with DSH_CURSOR_DEBUG on and off for SDK run error", async () => {
  const cursor = fakeCursor(async function* (ctx) {
    ctx.setStatus({ status: "error", error: { message: "model exploded" } });
  });
  const off = await streamFinish(adapterFor(cursor), [user("hi")]);
  const on = await withCursorDebug("1", async () => streamFinish(adapterFor(cursor), [user("hi")]));
  assert.deepEqual(off.finish, on.finish);
});

test("turnFinish: reply.finish matches with DSH_CURSOR_DEBUG on and off for open throw", async () => {
  const cursor = fakeCursor(async function* () {});
  cursor.createAgent = async () => {
    throw new Error("createAgent rejected");
  };
  const off = await streamFinish(adapterFor(cursor), [user("hi")]);
  const on = await withCursorDebug("1", async () => streamFinish(adapterFor(cursor), [user("hi")]));
  assert.deepEqual(off.finish, on.finish);
});

test("turnFinish: reply.finish matches with DSH_CURSOR_DEBUG on and off for missing key", async () => {
  const cursor = fakeCursor(async function* () {});
  const adapter = adapterFor(cursor, { resolveApiKey: async () => undefined });
  const off = await streamFinish(adapter, [user("hi")]);
  const on = await withCursorDebug("1", async () => streamFinish(adapter, [user("hi")]));
  assert.deepEqual(off.finish, on.finish);
});

test("turnFinish: open stage on createAgent throw", async () => {
  const cursor = fakeCursor(async function* () {});
  cursor.createAgent = async () => {
    throw new Error("create blew up");
  };
  await withCursorDebug("1", async (file) => {
    await streamFinish(adapterFor(cursor), [user("hi")]);
    const lines = parseTurnFinishes(fs.readFileSync(file, "utf8"));
    assert.equal(lines.at(-1)?.stage, "open");
    assert.equal(lines.at(-1)?.finishKind, "error");
  });
});

test("turnFinish: sendFirst stage when send throws", async () => {
  const base = fakeCursor(async function* () {});
  const createAgent = async (opts: any) => {
    const agent = await base.createAgent(opts);
    agent.send = async () => {
      throw new Error("sendFirst failed");
    };
    return agent;
  };
  await withCursorDebug("1", async (file) => {
    await streamFinish(adapterFor({ createAgent }), [user("hi")]);
    const line = parseTurnFinishes(fs.readFileSync(file, "utf8")).at(-1);
    assert.equal(line?.stage, "sendFirst");
  });
});

test("turnFinish: run stage when wait loop sees SDK error", async () => {
  const cursor = fakeCursor(async function* (ctx) {
    ctx.setStatus({ status: "error", error: { message: "run err" } });
  });
  await withCursorDebug("1", async (file) => {
    await streamFinish(adapterFor(cursor), [user("hi")]);
    const line = parseTurnFinishes(fs.readFileSync(file, "utf8")).at(-1);
    assert.equal(line?.stage, "run");
    assert.equal(line?.sdkStatus, "error");
  });
});

test("turnFinish: missing key emits one line", async () => {
  await withCursorDebug("1", async (file) => {
    await streamFinish(adapterFor(fakeCursor(async function* () {}), { resolveApiKey: async () => undefined }), [user("hi")]);
    const lines = parseTurnFinishes(fs.readFileSync(file, "utf8"));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].failureCode, "MISSING_CREDENTIAL");
  });
});

const STAGE_THROW: Partial<Record<TurnFinishStage, () => { createAgent: any }>> = {
  open: () => ({
    createAgent: async () => {
      throw new Error("stage-open");
    },
  }),
};

test("turnFinish: forced throws map to stages (open)", async () => {
  const patched = STAGE_THROW.open!();
  await withCursorDebug("1", async (file) => {
    await streamFinish(adapterFor(patched as any), [user("hi")]);
    const line = parseTurnFinishes(fs.readFileSync(file, "utf8")).at(-1);
    assert.equal(line?.stage, "open");
    assert.match(line?.message ?? "", /stage-open/);
  });
});

test("turnFinish: send stage on incremental send throw", async () => {
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  const baseCreate = cursor.createAgent;
  cursor.createAgent = async (opts: any) => {
    const agent = await baseCreate(opts);
    const baseSend = agent.send.bind(agent);
    let sendCalls = 0;
    agent.send = async (msg: unknown, options?: unknown) => {
      sendCalls += 1;
      if (sendCalls > 1) throw new Error("send-stage");
      return baseSend(msg, options);
    };
    return agent;
  };
  const adapter = adapterFor(cursor);
  const assistant = {
    id: "a1",
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    source: { kind: "model", provider: "cursor", model: "m" },
  };
  await streamFinish(adapter, [user("seed")]);
  await withCursorDebug("1", async (file) => {
    await streamFinish(adapter, [user("seed"), assistant, user("next")]);
    const line = parseTurnFinishes(fs.readFileSync(file, "utf8")).at(-1);
    assert.equal(line?.stage, "send");
  });
});

test("turnFinish: fallbackOpen stage on param fallback reopen throw", async () => {
  const cursor = fakeCursor(async function* (ctx) {
    ctx.setStatus({ status: "error", error: { message: 'Invalid parameters for registry model: "claude"' } });
  });
  let creates = 0;
  const baseCreate = cursor.createAgent;
  cursor.createAgent = async (opts: any) => {
    creates += 1;
    if (creates === 2) throw new Error("fallback-open");
    return baseCreate(opts);
  };
  const catalog = [
    { id: "claude", displayName: "Claude", parameters: [{ id: "fast", values: [{ value: "true" }, { value: "false" }] }] },
  ];
  const adapter = new CursorAdapter({
    createAgent: cursor.createAgent,
    listModels: async () => catalog,
    resolveApiKey: async () => "k",
    cwdFor: () => "/work",
    getModelOptions: () => ({ claude: { fast: true } }),
  });
  await withCursorDebug("1", async (file) => {
    await streamFinish(adapter, [user("hi")], { model: "claude", reasoningEffort: "low" });
    const line = parseTurnFinishes(fs.readFileSync(file, "utf8")).at(-1);
    assert.equal(line?.stage, "fallbackOpen");
  });
});

test("turnFinish: cause chain is present and masked", async () => {
  const err = new Error("outer secret-key", { cause: new Error("inner Bearer x") });
  const cursor = fakeCursor(async function* () {});
  cursor.createAgent = async () => {
    throw err;
  };
  await withCursorDebug("1", async (file) => {
    await streamFinish(adapterFor(cursor, { apiKey: "secret-key" }), [user("hi")]);
    const line = parseTurnFinishes(fs.readFileSync(file, "utf8")).at(-1);
    assert.equal(line?.cause?.length, 1);
    assert.match(line?.message ?? "", /outer \[REDACTED\]/);
    assert.match(JSON.stringify(line.cause), /Bearer \[REDACTED\]/);
    assert.doesNotMatch(JSON.stringify(line.cause), /outer secret-key/);
  });
});

test("turnFinish: run stage captures async stream/wait error metadata", async () => {
  const cause = new Error("root network");
  const runErr = new Error("stream broke", { cause }) as Error & { code?: string };
  runErr.code = "ECONNRESET";
  const cursor = fakeCursor(async function* () {
    yield say("ignored");
  });
  const baseCreate = cursor.createAgent;
  cursor.createAgent = async (opts: any) => {
    const agent = await baseCreate(opts);
    agent.send = async () => ({
      stream: async function* () {
        throw runErr;
      },
      wait: async () => {
        throw runErr;
      },
      cancel: async () => {},
    });
    return agent;
  };
  await withCursorDebug("1", async (file) => {
    await streamFinish(adapterFor(cursor, { resolveApiKey: async () => "plain-key-zz" }), [user("hi")]);
    const line = parseTurnFinishes(fs.readFileSync(file, "utf8")).at(-1);
    assert.equal(line?.stage, "run");
    assert.equal(line?.errorName, "Error");
    assert.equal(line?.errCode, "ECONNRESET");
    assert.match(line?.message ?? "", /stream broke/);
    assert.equal(line?.cause?.length, 1);
    assert.match(line?.cause?.[0]?.message ?? "", /root network/);
  });
});

test("turnFinish: checkpoint stage when resume file cannot be cleared", async () => {
  const resumeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "turn-finish-resume-"));
  const prevResume = process.env.DSH_CURSOR_RESUME;
  const prevState = process.env.DSH_CURSOR_STATE_DIR;
  const prevRoot = process.env.DSH_CURSOR_DEBUG;
  process.env.DSH_CURSOR_RESUME = "1";
  process.env.DSH_CURSOR_STATE_DIR = resumeRoot;
  resetResumeModuleStateForTests();
  setProviderRootForTests(resumeRoot);
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  const adapter = adapterFor(cursor, { cwdFor: () => resumeRoot, resolveApiKey: async () => "plain-key-zz" });
  const assistant = {
    id: "a-seed",
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    source: { kind: "model", provider: "cursor", model: "m" },
  };
  let recordPath = "";
  try {
    await streamFinish(adapter, [user("seed")]);
    await flushResumeIO();
    closeAllCursorSessions();
    recordPath = resumeSessionFilePathForTests("sess-turn-finish", requestedSignatureFor());
    assert.ok(fs.existsSync(recordPath));
    fs.chmodSync(path.dirname(recordPath), 0o555);
    await withCursorDebug("1", async (file) => {
      await streamFinish(adapter, [user("seed"), assistant, user("next")]);
      const line = parseTurnFinishes(fs.readFileSync(file, "utf8")).at(-1);
      assert.equal(line?.stage, "checkpoint");
      assert.match(line?.message ?? "", /Resume checkpoint could not be cleared/);
    });
  } finally {
    if (recordPath) fs.chmodSync(path.dirname(recordPath), 0o700);
    if (prevResume === undefined) delete process.env.DSH_CURSOR_RESUME;
    else process.env.DSH_CURSOR_RESUME = prevResume;
    if (prevState === undefined) delete process.env.DSH_CURSOR_STATE_DIR;
    else process.env.DSH_CURSOR_STATE_DIR = prevState;
    if (prevRoot === undefined) delete process.env.DSH_CURSOR_DEBUG;
    else process.env.DSH_CURSOR_DEBUG = prevRoot;
    resetResumeModuleStateForTests();
    fs.rmSync(resumeRoot, { recursive: true, force: true });
  }
});

test("runTurn: preamble throw finishes with error, releases sessions, schedules summary", async () => {
  const prevDebug = process.env.DSH_CURSOR_DEBUG;
  const logRoot = fs.mkdtempSync(path.join(os.tmpdir(), "turn-finish-preamble-"));
  setProviderRootForTests(logRoot);
  process.env.DSH_CURSOR_DEBUG = "1";
  const chunks: any[] = [];
  const reply = new Reply({
    push: (c: unknown) => chunks.push(c),
    end: () => {},
  });
  const model = {
    id: "m",
    get cursorParameters() {
      throw new Error("preamble-modelParams");
    },
  };
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    await runTurn({
      model: model as { id: string; cursorParameters?: unknown },
      transcript: { systemPrompt: "sys", tools: [], messages: [user("hi")] },
      apiKey: "plain-key-zz",
      sessionKey: "preamble-sess",
      cwd: "/work",
      deps: {
        createAgent: async () => {
          throw new Error("should not reach createAgent");
        },
      },
      reply,
    });
    assert.equal(reply.stopReason, "error");
    assert.equal(cursorSessionCount(), 0);
    assert.equal(chunks.at(-1)?.reason?.kind, "error");
    assert.equal(unhandled.length, 0);
    const log = fs.readFileSync(path.join(logRoot, "debug.log"), "utf8");
    assert.match(log, /turnSummary /);
    assert.match(log, /preamble-modelParams/);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    if (prevDebug === undefined) delete process.env.DSH_CURSOR_DEBUG;
    else process.env.DSH_CURSOR_DEBUG = prevDebug;
    setProviderRootForTests(undefined);
    resetDebugLogForTests();
    fs.rmSync(logRoot, { recursive: true, force: true });
    closeAllCursorSessions();
  }
});

test("turnFinish: throwing debug sink still completes turn and turnSummary", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  await withCursorDebug("1", async (file) => {
    const origWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: unknown, ...args: unknown[]) => {
      const text = String(chunk);
      if (text.includes("turnFinish ")) throw new Error("turnFinish sink failed");
      return origWrite(chunk as any, ...(args as [any?, any?]));
    }) as typeof process.stderr.write;
    try {
      const cursor = fakeCursor(async function* () {});
      cursor.createAgent = async () => {
        throw new Error("emit while finishing");
      };
      const { finish } = await streamFinish(adapterFor(cursor), [user("hi")]);
      assert.equal(finish.kind, "error");
      const log = fs.readFileSync(file, "utf8");
      assert.doesNotMatch(log, /turnFinish /);
      assert.match(log, /turnSummary /);
    } finally {
      process.stderr.write = origWrite;
    }
    assert.equal(unhandled.length, 0);
  });
  process.off("unhandledRejection", onUnhandled);
});

test("turnFinish: resume throw then fallback open error ends at stage open", async () => {
  const resumeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "turn-finish-resume-fail-"));
  const prevResume = process.env.DSH_CURSOR_RESUME;
  const prevState = process.env.DSH_CURSOR_STATE_DIR;
  process.env.DSH_CURSOR_RESUME = "1";
  process.env.DSH_CURSOR_STATE_DIR = resumeRoot;
  resetResumeModuleStateForTests();
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  let createCount = 0;
  const baseCreate = cursor.createAgent;
  cursor.resumeAgent = async () => {
    throw new Error("resumeAgent blew up");
  };
  cursor.createAgent = async (opts: any) => {
    createCount += 1;
    if (createCount >= 2) throw new Error("open after resume-fallback");
    return baseCreate(opts);
  };
  const assistant = {
    id: "a-seed",
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    source: { kind: "model", provider: "cursor", model: "m" },
  };
  try {
    const adapter = adapterFor(cursor, { cwdFor: () => resumeRoot, resolveApiKey: async () => "plain-key-zz" });
    await streamFinish(adapter, [user("seed")]);
    await flushResumeIO();
    closeAllCursorSessions();
    await withCursorDebug("1", async (file) => {
      await streamFinish(adapter, [user("seed"), assistant, user("next")]);
      const line = parseTurnFinishes(fs.readFileSync(file, "utf8")).at(-1);
      assert.equal(line?.stage, "open");
      assert.match(line?.message ?? "", /open after resume-fallback/);
    });
  } finally {
    if (prevResume === undefined) delete process.env.DSH_CURSOR_RESUME;
    else process.env.DSH_CURSOR_RESUME = prevResume;
    if (prevState === undefined) delete process.env.DSH_CURSOR_STATE_DIR;
    else process.env.DSH_CURSOR_STATE_DIR = prevState;
    resetResumeModuleStateForTests();
    fs.rmSync(resumeRoot, { recursive: true, force: true });
  }
});
