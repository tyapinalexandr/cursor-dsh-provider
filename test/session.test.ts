import { test, before, beforeEach, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { CursorAdapter } from "../src/adapter.ts";
import { debugLogUsedRealRoot, resetDebugLogForTests, setProviderRootForTests, writeDebugLine } from "../src/debug-log.ts";
import { FALLBACK_MODELS, applyWorkingOverrides, modelParams, resetWorkingContext } from "../src/models.ts";
import { closeAllCursorSessions, cursorSessionCount, releaseCursorSessionsForReload, setIdleCloseMsForTests } from "../src/session.ts";
import { estimateTranscript, hash } from "../src/prompt.ts";
import { cursorWebToolsEnabled, filterHostWebTools, resetWebToolsModuleStateForTests } from "../src/web-tools.ts";
import { calibrateOverhead, cursorOverhead, resetCursorOverhead } from "../src/usage.ts";
import { withCursorDebug } from "./debug-env.ts";
import {
  armAtomicWriteHoldForTests,
  armResumeQueueHoldForTests,
  deleteResumeRecord,
  flushResumeIO,
  loadResumeRecord,
  releaseAtomicWriteHoldForTests,
  releaseResumeQueueHoldForTests,
  resetResumeModuleStateForTests,
  resumePurgeTimerActiveForTests,
  resumeSessionFilePathForTests,
  resumeStateDirInitializedForTests,
} from "../src/session-persist.ts";

/** Scripted fake Cursor agent. Each send runs `script(ctx)` as the model. */
function fakeCursor(script: (ctx: any) => AsyncGenerator<any, any, void>) {
  const created: any[] = [];
  const sends: any[] = [];
  const sendOpts: any[] = [];
  const createAgent = async (opts: any) => {
    created.push(opts);
    const agentTools = opts.local?.customTools ?? {};
    const agentId = `agent-${created.length}`;
    return {
      agentId,
      send: async (msg: any, options?: any) => {
        sends.push(msg);
        sendOpts.push(options);
        const tools = options?.local?.customTools ?? agentTools;
        let status: any = { status: "finished", usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 80, cacheWriteTokens: 10 } };
        const queue: any[] = [];
        let wake: (() => void) | undefined;
        let finished = false;
        let cancelled = false;
        const ctx = {
          msg,
          opts,
          cancelled: () => cancelled,
          callTool: async (name: string, args: any, id: string) => {
            if (!tools[name]) throw new Error(`unknown tool ${name}`);
            return tools[name].execute(args, { toolCallId: id });
          },
          setStatus: (s: any) => (status = s),
          emitDelta: (update: Record<string, unknown>) => options?.onDelta?.({ update }),
        };
        (async () => {
          for await (const ev of script(ctx)) {
            if (cancelled) return;
            queue.push(ev);
            wake?.();
          }
          finished = true;
          wake?.();
        })();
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
          cancel: async () => {
            if (finished) return;
            cancelled = true;
            status = { status: "cancelled" };
            finished = true;
            wake?.();
          },
        };
      },
      close: () => {},
    };
  };
  const resumeCalls: { agentId: string; opts: any }[] = [];
  const resumeAgent = async (agentId: string, opts: any) => {
    resumeCalls.push({ agentId, opts });
    created.push(opts);
    const agent = await createAgent({ ...opts, agentId });
    return { ...agent, agentId };
  };
  return { createAgent, resumeAgent, resumeCalls, created, sends, sendOpts };
}

const say = (text: string) => ({ type: "assistant", message: { content: [{ type: "text", text }] } });
const discover = (text: string) => ({
  type: "assistant",
  message: {
    content: [
      { type: "text", text },
      { type: "tool_use", name: "GetDynamicTools", input: { namespace: "custom-user-tools", toolName: "read" } },
    ],
  },
});
const discoverCall = (id: string, name = "GetDynamicTools", args: Record<string, unknown> = { namespace: "custom-user-tools", toolName: "read" }) => ({
  type: "tool_call",
  call_id: id,
  name,
  status: "running",
  args,
});

let seq = 0;
const nextId = () => `msg-${++seq}`;
const text = (t: string) => [{ type: "text", text: t }];
const sys = (t: string) => ({ id: nextId(), role: "system", content: text(t), source: { kind: "system-prompt" } });
const user = (t: string) => ({ id: nextId(), role: "user", content: text(t), source: { kind: "user" } });
const dev = (t: string) => ({ id: nextId(), role: "developer", content: text(t), source: { kind: "user" } });
const toolResult = (callId: string, t: string, isError = false) => ({
  id: nextId(),
  role: "tool",
  toolCallId: callId,
  isError,
  content: text(t),
  source: { kind: "tool", callId },
});

const readTool = { name: "read", description: "Read", parameters: { type: "object", properties: { path: { type: "string" } } } };
const xTool = { name: "x_doctor", description: "Check X", parameters: { type: "object", properties: {} } };
const webSearchTool = {
  name: "web_search",
  description: "Search the web",
  parameters: { type: "object", properties: { queries: { type: "array", items: { type: "string" } } } },
};
const webFetchTool = {
  name: "web_fetch",
  description: "Fetch a URL",
  parameters: { type: "object", properties: { url: { type: "string" } } },
};

const v = (...values: string[]) => values.map((value) => ({ value }));
const catalog = [
  { id: "m", displayName: "M" },
  {
    id: "claude",
    displayName: "Claude",
    parameters: [
      { id: "thinking", values: v("true", "false") },
      { id: "effort", values: v("low", "high") },
      { id: "fast", values: v("true", "false") },
      { id: "context", values: v("300k", "1m") },
    ],
  },
];

function withGetUsage(cursor: { createAgent: any }, getUsage: () => Promise<unknown>) {
  const base = cursor.createAgent;
  return async (opts: any) => {
    const agent = await base(opts);
    agent.getUsage = getUsage;
    return agent;
  };
}

function adapterFor(cursor: { createAgent: any; resumeAgent?: any }, deps: any = {}) {
  return new CursorAdapter({
    createAgent: cursor.createAgent,
    resumeAgent: cursor.resumeAgent,
    listModels: async () => catalog,
    resolveApiKey: async () => "k",
    cwdFor: () => "/work",
    ...deps,
  });
}

/** One DSH model call; the reply is assembled the way DSH stores it. */
async function call(adapter: CursorAdapter, messages: any[], options: any = {}) {
  const chunks: any[] = [];
  for await (const c of adapter.stream({ provider: "cursor", model: "m", messages, tools: [readTool], sessionId: "sess-1", ...options })) chunks.push(c);
  const blocks = chunks.filter((c) => c.type === "block-end").map((c) => c.block);
  const assistant = { id: nextId(), role: "assistant", content: blocks, source: { kind: "model", provider: "cursor", model: options.model ?? "m" } };
  return {
    chunks,
    finish: chunks.at(-1).reason,
    assistant,
    usage: chunks.find((c) => c.type === "usage")?.usage,
    text: blocks.filter((b) => b.type === "text").map((b) => b.text).join(""),
    calls: blocks.filter((b) => b.type === "tool-call"),
  };
}

const savedDebug = process.env.DSH_CURSOR_DEBUG;
const savedDebugFile = process.env.DSH_CURSOR_DEBUG_FILE;
const savedCost = process.env.DSH_CURSOR_COST;
const savedResume = process.env.DSH_CURSOR_RESUME;
const savedStateDir = process.env.DSH_CURSOR_STATE_DIR;
const savedWebTools = process.env.DSH_CURSOR_WEB_TOOLS;
const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-dsh-session-root-"));
const resumeStateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-dsh-resume-state-"));

function clearDebugEnv(): void {
  delete process.env.DSH_CURSOR_DEBUG;
  delete process.env.DSH_CURSOR_DEBUG_FILE;
  delete process.env.DSH_CURSOR_COST;
  delete process.env.DSH_CURSOR_RESUME;
  delete process.env.DSH_CURSOR_STATE_DIR;
  delete process.env.DSH_CURSOR_WEB_TOOLS;
}

function restoreDebugEnv(): void {
  if (savedDebug === undefined) delete process.env.DSH_CURSOR_DEBUG;
  else process.env.DSH_CURSOR_DEBUG = savedDebug;
  if (savedDebugFile === undefined) delete process.env.DSH_CURSOR_DEBUG_FILE;
  else process.env.DSH_CURSOR_DEBUG_FILE = savedDebugFile;
  if (savedCost === undefined) delete process.env.DSH_CURSOR_COST;
  else process.env.DSH_CURSOR_COST = savedCost;
  if (savedResume === undefined) delete process.env.DSH_CURSOR_RESUME;
  else process.env.DSH_CURSOR_RESUME = savedResume;
  if (savedStateDir === undefined) delete process.env.DSH_CURSOR_STATE_DIR;
  else process.env.DSH_CURSOR_STATE_DIR = savedStateDir;
  if (savedWebTools === undefined) delete process.env.DSH_CURSOR_WEB_TOOLS;
  else process.env.DSH_CURSOR_WEB_TOOLS = savedWebTools;
}

function withResumeEnabled(): void {
  process.env.DSH_CURSOR_RESUME = "1";
  process.env.DSH_CURSOR_STATE_DIR = resumeStateRoot;
  resetResumeModuleStateForTests();
}

function clearResumeStateDir(): void {
  fs.rmSync(resumeStateRoot, { recursive: true, force: true });
  fs.mkdirSync(resumeStateRoot, { recursive: true });
}

async function withCostQuery<T>(fn: () => Promise<T>): Promise<T> {
  const prevCost = process.env.DSH_CURSOR_COST;
  process.env.DSH_CURSOR_COST = "1";
  try {
    return await fn();
  } finally {
    if (prevCost === undefined) delete process.env.DSH_CURSOR_COST;
    else process.env.DSH_CURSOR_COST = prevCost;
  }
}

before(() => {
  clearDebugEnv();
  setProviderRootForTests(isolatedRoot);
});

beforeEach(() => {
  setIdleCloseMsForTests(undefined);
  closeAllCursorSessions();
  resetCursorOverhead();
  resetWorkingContext();
  resetDebugLogForTests();
  clearDebugEnv();
  clearResumeStateDir();
  releaseResumeQueueHoldForTests();
  releaseAtomicWriteHoldForTests();
  resetResumeModuleStateForTests();
  delete process.env.DSH_CURSOR_WEB_TOOLS;
  resetWebToolsModuleStateForTests();
  setProviderRootForTests(isolatedRoot);
});

afterEach(async () => {
  restoreDebugEnv();
  releaseResumeQueueHoldForTests();
  await flushResumeIO();
  setProviderRootForTests(isolatedRoot);
});

after(() => {
  assert.equal(debugLogUsedRealRoot(), false);
  restoreDebugEnv();
  setProviderRootForTests(undefined);
  fs.rmSync(isolatedRoot, { recursive: true, force: true });
  fs.rmSync(resumeStateRoot, { recursive: true, force: true });
});

function requestedSignatureFor(adapterModel = "m"): string {
  const params = applyWorkingOverrides("m", modelParams({ id: adapterModel }, undefined, "m", undefined), undefined);
  return hash(JSON.stringify(["m", params ?? []]));
}

test("one Cursor agent per session; later calls send only the new user text", async () => {
  const cursor = fakeCursor(async function* (ctx) {
    yield say(`echo:${typeof ctx.msg === "string" ? ctx.msg.slice(-5) : ""}`);
  });
  const adapter = adapterFor(cursor);
  const s = sys("SYS");
  const u1 = user("hello");
  const r1 = await call(adapter, [s, u1]);
  assert.deepEqual(r1.finish, { kind: "stop" });
  assert.equal(r1.text, "echo:hello");
  assert.match(
    cursor.sends[0],
    /^The tools attached to this request[\s\S]*webSearch[\s\S]*web_search or web_fetch[\s\S]*SYS[\s\S]*### user\nhello$/,
  );
  assert.match(String(cursor.sends[0]), /use webSearch or webFetch instead \(not the host web_search\/web_fetch tools\)/);
  assert.equal(cursor.created[0].local.cwd, "/work");
  assert.deepEqual(cursor.created[0].tools, ["mcp", "webSearch", "webFetch"]);
  assert.deepEqual(cursor.created[0].local.settingSources, []);

  const r2 = await call(adapter, [s, u1, r1.assistant, user("again")]);
  assert.deepEqual(r2.finish, { kind: "stop" });
  assert.equal(cursor.created.length, 1, "agent reused");
  assert.equal(cursor.sends[1], "again", "only the new text is sent");
});

test("a tool call stays inside one Cursor run and gets DSH's real result", async () => {
  let got: any;
  const cursor = fakeCursor(async function* (ctx) {
    yield say("reading");
    got = await ctx.callTool("read", { path: "a.txt" }, "call-1");
    yield say("done");
  });
  const adapter = adapterFor(cursor);
  const s = sys("SYS");
  const u1 = user("read a.txt");
  const r1 = await call(adapter, [s, u1]);
  assert.deepEqual(r1.finish, { kind: "tool-calls" });
  assert.equal(r1.text, "reading");
  assert.deepEqual(r1.calls, [{ type: "tool-call", id: "call-1", name: "read", arguments: '{"path":"a.txt"}' }]);
  assert.equal(r1.usage, undefined, "no usage mid-run");

  const r2 = await call(adapter, [s, u1, r1.assistant, toolResult("call-1", "FILE")]);
  assert.deepEqual(r2.finish, { kind: "stop" });
  assert.equal(r2.text, "done");
  assert.deepEqual(got, { content: [{ type: "text", text: "FILE" }], isError: false });
  assert.equal(cursor.created.length, 1);
  assert.equal(cursor.sends.length, 1, "no second send: the run continued");
});

test("parallel tool calls are handed to DSH together", async () => {
  const cursor = fakeCursor(async function* (ctx) {
    const [a, b] = await Promise.all([ctx.callTool("read", { path: "a" }, "c-a"), ctx.callTool("read", { path: "b" }, "c-b")]);
    yield say(`${a.content[0].text}+${b.content[0].text}`);
  });
  const adapter = adapterFor(cursor);
  const u1 = user("read both");
  const r1 = await call(adapter, [u1]);
  assert.deepEqual(r1.calls.map((c) => c.id), ["c-a", "c-b"]);
  const r2 = await call(adapter, [u1, r1.assistant, toolResult("c-a", "A"), toolResult("c-b", "B", true)]);
  assert.equal(r2.text, "A+B");
});

test("repeated GetDynamicTools without a host tool stops the turn", async () => {
  const cursor = fakeCursor(async function* (ctx) {
    yield discover("Понг. Сверяю, что сейчас готово.");
    yield discover("Понг. Сверяю ещё раз.");
    yield discover("На связи. Сверяю снова.");
    while (!ctx.cancelled()) await new Promise((r) => setTimeout(r, 5));
  });
  const started = Date.now();
  const r = await call(adapterFor(cursor), [user("пинг")]);
  assert.equal(r.finish.kind, "error");
  assert.match(String(r.finish.failure?.message ?? ""), /repeated tool discovery/);
  assert.equal(r.calls.length, 0);
  assert.ok(Date.now() - started < 2000, "loop must stop without waiting for the run to finish");
});

test("one GetDynamicTools lookup before a host tool still hands the call to DSH", async () => {
  const cursor = fakeCursor(async function* (ctx) {
    yield discover("reading");
    await ctx.callTool("read", { path: "a.txt" }, "call-1");
    yield say("done");
  });
  const u1 = user("read a.txt");
  const r1 = await call(adapterFor(cursor), [u1]);
  assert.deepEqual(r1.finish, { kind: "tool-calls" });
  assert.deepEqual(r1.calls, [{ type: "tool-call", id: "call-1", name: "read", arguments: '{"path":"a.txt"}' }]);
});

test("live tool_call discovery loop stops before the prompt is replayed again", async () => {
  const cursor = fakeCursor(async function* (ctx) {
    yield say("Понг. Сверяю, что сейчас готово.");
    yield discoverCall("d1", "mcp", { toolName: "GetDynamicTools", namespace: "custom-user-tools" });
    yield say("Понг. Сверяю ещё раз.");
    yield discoverCall("d2");
    yield say("На связи. Сверяю снова.");
    yield discoverCall("d3");
    while (!ctx.cancelled()) await new Promise((r) => setTimeout(r, 5));
  });
  const started = Date.now();
  const r = await call(adapterFor(cursor), [user("пинг")]);
  assert.equal(r.finish.kind, "error");
  assert.match(String(r.finish.failure?.message ?? ""), /repeated tool discovery/);
  assert.equal(r.calls.length, 0);
  assert.ok(Date.now() - started < 2000, "live discovery loop must stop without waiting for the run to finish");
});

test("SDK unknown tool_call discovery loop stops without a GetDynamicTools label", async () => {
  const cursor = fakeCursor(async function* (ctx) {
    yield say("Понг. Сверяю, что сейчас готово.");
    yield discoverCall("u1", "unknown", {});
    yield say("Понг. Сверяю ещё раз.");
    yield discoverCall("u2", "unknown", {});
    yield say("На связи. Сверяю снова.");
    yield discoverCall("u3", "unknown", {});
    while (!ctx.cancelled()) await new Promise((r) => setTimeout(r, 5));
  });
  const started = Date.now();
  const r = await call(adapterFor(cursor), [user("пинг")]);
  assert.equal(r.finish.kind, "error");
  assert.match(String(r.finish.failure?.message ?? ""), /repeated tool discovery/);
  assert.equal(r.calls.length, 0);
  assert.ok(Date.now() - started < 2000, "unknown discovery calls must stop the turn");
});

test("several GetDynamicTools lookups in one step still allow the host tool call", async () => {
  const cursor = fakeCursor(async function* (ctx) {
    yield say("reading");
    yield discoverCall("d1");
    yield discoverCall("d2");
    yield discoverCall("d3");
    await ctx.callTool("read", { path: "a.txt" }, "call-1");
    yield say("done");
  });
  const u1 = user("read a.txt");
  const r1 = await call(adapterFor(cursor), [u1]);
  assert.deepEqual(r1.finish, { kind: "tool-calls" });
  assert.equal(r1.calls[0]?.name, "read");
});

test("repeated assistant text without a host tool stops the hidden discovery loop", async () => {
  const line = "Понг. Сверяю, что сейчас реально готово: перевод форка, подключение плагина и локальная оценка без Jev.";
  const cursor = fakeCursor(async function* (ctx) {
    for (let i = 0; i < 3; i++) {
      yield say(line);
      yield { type: "thinking", text: "ping again" };
      ctx.emitDelta({ type: "tool-requests-listed", callCount: 2 });
    }
    while (!ctx.cancelled()) await new Promise((r) => setTimeout(r, 5));
  });
  const started = Date.now();
  const r = await call(adapterFor(cursor), [user("пинг")]);
  assert.equal(r.finish.kind, "error");
  assert.match(String(r.finish.failure?.message ?? ""), /repeated tool discovery/);
  assert.equal(r.calls.length, 0);
  assert.ok(Date.now() - started < 2000, "repeated assistant text must stop the turn");
});

test("two identical assistant lines before a host tool still hand the call to DSH", async () => {
  const line = "Понг. Сверяю, что сейчас реально готово: перевод форка, подключение плагина.";
  const cursor = fakeCursor(async function* (ctx) {
    yield say(line);
    yield { type: "thinking", text: "look up read" };
    yield say(line);
    await ctx.callTool("read", { path: "a.txt" }, "call-1");
    yield say("done");
  });
  const r1 = await call(adapterFor(cursor), [user("read a.txt")]);
  assert.deepEqual(r1.finish, { kind: "tool-calls" });
  assert.equal(r1.calls[0]?.name, "read");
});

test("replayed opening prompts without a host tool stop the turn", async () => {
  const opening = "контекст ".repeat(400);
  const cursor = fakeCursor(async function* (ctx) {
    yield say("Понг. Сверяю, что сейчас готово.");
    ctx.emitDelta({ type: "user-message-appended", userMessage: { type: "user_message", text: opening } });
    yield say("Проверяю состояние ещё раз, формулировка другая.");
    ctx.emitDelta({ type: "user-message-appended", userMessage: { type: "user_message", text: opening } });
    while (!ctx.cancelled()) await new Promise((r) => setTimeout(r, 5));
  });
  const started = Date.now();
  const r = await call(adapterFor(cursor), [user("пинг")]);
  assert.equal(r.finish.kind, "error");
  assert.match(String(r.finish.failure?.message ?? ""), /repeated tool discovery/);
  assert.equal(r.calls.length, 0);
  assert.ok(Date.now() - started < 2000, "a prompt replay loop must stop promptly");
});

test("a replayed prompt followed by a real host tool call continues normally", async () => {
  const opening = "контекст ".repeat(400);
  const cursor = fakeCursor(async function* (ctx) {
    yield say("Проверяю файл.");
    ctx.emitDelta({ type: "user-message-appended", userMessage: { type: "user_message", text: opening } });
    await ctx.callTool("read", { path: "a.txt" }, "call-1");
    yield say("done");
  });
  const u1 = user("read a.txt");
  const r1 = await call(adapterFor(cursor), [u1]);
  assert.deepEqual(r1.finish, { kind: "tool-calls" });
  const r2 = await call(adapterFor(cursor), [u1, r1.assistant, toolResult("call-1", "FILE")]);
  assert.deepEqual(r2.finish, { kind: "stop" });
  assert.equal(r2.text, "done");
});

test("repeated tool requests without a host tool stop even when the text differs", async () => {
  const cursor = fakeCursor(async function* (ctx) {
    for (let i = 0; i < 6; i++) {
      ctx.emitDelta({ type: "tool-requests-listed", callCount: 1 });
      yield say(`Шаг ${i}: сверяю состояние инструментов перед следующим действием.`);
    }
    while (!ctx.cancelled()) await new Promise((r) => setTimeout(r, 5));
  });
  const started = Date.now();
  const r = await call(adapterFor(cursor), [user("пинг")]);
  assert.equal(r.finish.kind, "error");
  assert.match(String(r.finish.failure?.message ?? ""), /repeated tool discovery/);
  assert.equal(r.calls.length, 0);
  assert.ok(Date.now() - started < 2000, "tool-request rounds without a host tool must stop");
});

test("repeated wording across real host tool rounds is not a loop", async () => {
  const line =
    "Плагин уже лежит в профиле, но приложение ещё работает на старом процессе. Сначала сверю состояние.";
  const cursor = fakeCursor(async function* (ctx) {
    for (let i = 0; i < 4; i++) {
      ctx.emitDelta({ type: "tool-requests-listed", callCount: 1 });
      yield say(line);
      await ctx.callTool("read", { path: `f${i}.txt` }, `c${i}`);
    }
    yield say("done");
  });
  const adapter = adapterFor(cursor);
  const messages: any[] = [user("go")];
  let r = await call(adapter, messages);
  for (let i = 0; i < 4; i++) {
    assert.deepEqual(r.finish, { kind: "tool-calls" });
    messages.push(r.assistant, toolResult(r.calls[0].id, `FILE${i}`));
    r = await call(adapter, messages);
  }
  assert.deepEqual(r.finish, { kind: "stop" });
  assert.equal(r.text, "done");
});

test("a repeated tool call id is renamed so DSH never sees a duplicate", async () => {
  const results: any[] = [];
  const cursor = fakeCursor(async function* (ctx) {
    // Cursor hands the same toolCallId twice: a retried step reusing the id of the call before it.
    results.push(await ctx.callTool("read", { path: "a" }, "call-1"));
    results.push(await ctx.callTool("read", { path: "a" }, "call-1"));
    yield say("two reads");
  });
  const adapter = adapterFor(cursor);
  const u1 = user("read a twice");
  const r1 = await call(adapter, [u1]);
  assert.deepEqual(r1.calls.map((c) => c.id), ["call-1"], "first use keeps Cursor's id");

  const r2 = await call(adapter, [u1, r1.assistant, toolResult("call-1", "FILE")]);
  assert.equal(r2.calls.length, 1);
  const secondId = r2.calls[0].id;
  assert.notEqual(secondId, "call-1", "second use of the same id must be renamed");

  const r3 = await call(adapter, [u1, r1.assistant, toolResult("call-1", "FILE"), r2.assistant, toolResult(secondId, "SECOND")]);
  assert.deepEqual(r3.finish, { kind: "stop" });
  assert.equal(r3.text, "two reads");
  assert.equal(results[1].content[0].text, "SECOND", "the renamed call still gets DSH's result");
});

test("two calls with the same id in one step are made unique too", async () => {
  const cursor = fakeCursor(async function* (ctx) {
    // Both calls reach DSH in one reply, so the session's own ledger has to catch the second one.
    await Promise.all([ctx.callTool("read", { path: "a" }, "c-same"), ctx.callTool("read", { path: "b" }, "c-same")]);
    yield say("ok");
  });
  const adapter = adapterFor(cursor);
  const r1 = await call(adapter, [user("read both")]);
  assert.equal(r1.calls.length, 2);
  const ids = r1.calls.map((c) => c.id);
  assert.equal(new Set(ids).size, 2, `handed ids must be unique (${ids.join(", ")})`);
});

test("a rebuilt agent still avoids an id its transcript already used", async () => {
  const cursor = fakeCursor(async function* (ctx) {
    ctx.callTool("read", { path: "a" }, "call-1");
    yield say("reading");
  });
  const adapter = adapterFor(cursor);
  const s = sys("SYS");
  const u1 = user("read a");
  const r1 = await call(adapter, [s, u1]);
  assert.deepEqual(r1.calls.map((c) => c.id), ["call-1"]);

  // A rewritten system prompt starts a new Cursor agent: its ledger is empty, but DSH's session
  // has already seen `call-1` in the transcript it re-sends.
  const r2 = await call(adapter, [s, u1, r1.assistant, sys("OTHER"), user("read a again")]);
  assert.equal(cursor.created.length, 2, "agent rebuilt");
  assert.equal(r2.calls.length, 1);
  assert.notEqual(r2.calls[0].id, "call-1", "id from the re-sent transcript must not repeat");
});

test("context messages DSH adds are sent with the next user text", async () => {
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  const adapter = adapterFor(cursor);
  const u1 = user("x");
  const r1 = await call(adapter, [u1]);
  await call(adapter, [u1, r1.assistant, dev("cwd is /work"), user("y")]);
  assert.equal(cursor.created.length, 1);
  assert.equal(cursor.sends[1], "[context]\ncwd is /work\n\ny");
});

test("a user message sent while a tool runs rides along with the tool result", async () => {
  const results: any[] = [];
  const cursor = fakeCursor(async function* (ctx) {
    results.push(await ctx.callTool("read", { path: "a" }, "c-1"));
    yield say("done");
  });
  const adapter = adapterFor(cursor);
  const u1 = user("go");
  const r1 = await call(adapter, [u1]);
  await call(adapter, [u1, r1.assistant, toolResult("c-1", "FILE"), user("also check b")]);
  assert.match(results[0].content.at(-1).text, /while the tool was running\]\nalso check b$/);
});

test("removed tools are dropped silently; only added ones are announced", async () => {
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  const adapter = adapterFor(cursor);
  const u1 = user("x");
  const r1 = await call(adapter, [u1], { tools: [readTool, xTool] });
  await call(adapter, [u1, r1.assistant, user("y")], { tools: [readTool] });
  assert.equal(cursor.sends[1], "y");
  assert.deepEqual(Object.keys(cursor.sendOpts[1].local.customTools), ["read"]);
});

test("a rewritten history (compaction) replays from scratch on a new agent", async () => {
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  const adapter = adapterFor(cursor);
  await call(adapter, [user("first")]);
  await call(adapter, [user("[summary] first -> ok"), user("next")]);
  assert.equal(cursor.created.length, 2);
  assert.match(cursor.sends[1], /\[summary\]/);
  assert.equal(cursorSessionCount(), 1);
});

test("system prompt: a later system message with added lines keeps the agent, a rewrite does not", async () => {
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  const adapter = adapterFor(cursor);
  const s = sys("SYS");
  const u1 = user("x");
  const r1 = await call(adapter, [s, u1]);
  const u2 = user("y");
  const r2 = await call(adapter, [s, u1, r1.assistant, sys("SYS\n- x_doctor: diagnose"), u2], { tools: [readTool, xTool] });
  assert.equal(cursor.created.length, 1, "agent reused");
  assert.match(
    cursor.sends[1],
    /system prompt update[^\n]*\n- x_doctor: diagnose\n\n\[Tool update: [^\n]*available: x_doctor\.[^\n]*\]\nHost tools are in Cursor's dynamic namespace `custom-user-tools`[\s\S]*- `x_doctor`\(\{\}\): Check X\n\ny$/,
  );
  assert.deepEqual(Object.keys(cursor.sendOpts[1].local.customTools), ["read", "x_doctor"]);

  await call(adapter, [s, u1, r1.assistant, sys("SYS\n- x_doctor: diagnose"), u2, r2.assistant, sys("OTHER"), user("z")]);
  assert.equal(cursor.created.length, 2, "rewritten prompt starts over");
});

test("a tool change while DSH runs a tool continues on the same agent with the new tools", async () => {
  const cursor = fakeCursor(async function* (ctx) {
    if (typeof ctx.msg === "string" && ctx.msg.startsWith("[Tool results")) {
      await ctx.callTool("x_doctor", {}, "c-x");
      yield say("done");
      return;
    }
    await ctx.callTool("read", { path: "a" }, "c-1");
    yield say("stale run");
  });
  const adapter = adapterFor(cursor);
  const u1 = user("go");
  const r1 = await call(adapter, [u1]);
  const res1 = toolResult("c-1", "FILE");
  const r2 = await call(adapter, [u1, r1.assistant, res1], { tools: [readTool, xTool] });
  assert.equal(r2.calls[0]?.name, "x_doctor");
  assert.equal(cursor.created.length, 1);
  assert.match(cursor.sends[1], /### read \(c-1\)\nFILE[\s\S]*available: x_doctor\./);
  const r3 = await call(adapter, [u1, r1.assistant, res1, r2.assistant, toolResult("c-x", "OK")], { tools: [readTool, xTool] });
  assert.equal(r3.text, "done");
  assert.equal(cursor.sends.length, 2, "the follow-up run continued");
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(ready: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (ready()) return true;
    if (Date.now() >= deadline) return false;
    await delay(10);
  }
}

test("idle close does not cancel an in-flight model run", async () => {
  setIdleCloseMsForTests(40);
  try {
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const cursor = fakeCursor(async function* () {
      await gate;
      yield say("ok");
    });
    const adapter = adapterFor(cursor);
    let settled = false;
    const pending = call(adapter, [user("hold")]).then((result) => {
      settled = true;
      return result;
    });
    assert.equal(await waitFor(() => cursorSessionCount() === 1, 1_000), true, "the agent was opened");
    await delay(200);
    assert.equal(settled, false, "the model call is still running after the idle interval");
    assert.equal(cursorSessionCount(), 1, "idle close did not drop the busy session");
    release();
    const result = await pending;
    assert.deepEqual(result.finish, { kind: "stop" });
    assert.equal(result.text, "ok");
    assert.equal(await waitFor(() => cursorSessionCount() === 0, 1_000), true, "idle close still drops the agent after the turn");
  } finally {
    setIdleCloseMsForTests(undefined);
    closeAllCursorSessions();
  }
});

test("an aborted call finishes as aborted and drops the session", async () => {
  const cursor = fakeCursor(async function* () {
    await new Promise((r) => setTimeout(r, 50));
    yield say("late");
  });
  const adapter = adapterFor(cursor);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 5);
  const r = await call(adapter, [user("hi")], { signal: controller.signal });
  assert.equal(r.finish.kind, "aborted");
  assert.equal(r.finish.failure.code, "ABORTED");
  assert.equal(r.finish.failure.message, "Cursor run cancelled", "a plain host abort keeps the generic text");
  assert.equal(cursorSessionCount(), 0);
});

test("a failed run reports a non-retryable error code", async () => {
  const cursor = fakeCursor(async function* (ctx) {
    ctx.setStatus({ status: "error", error: { message: "model exploded" } });
  });
  const r = await call(adapterFor(cursor), [user("hi")]);
  assert.deepEqual(r.finish, { kind: "error", failure: { message: "model exploded", code: "CURSOR_RUN_FAILED" } });
  assert.equal(cursorSessionCount(), 0);
});

test("a Cursor context overflow reports CONTEXT_WINDOW_EXCEEDED", async () => {
  const message =
    "Conversation Too Long This conversation no longer fits in the model's context window, even after summarizing. Start a new chat, send a shorter message, or switch to a model with a larger context window.";
  const cursor = fakeCursor(async function* (ctx) {
    ctx.setStatus({ status: "error", error: { message } });
  });
  const r = await call(adapterFor(cursor), [user("hi")]);
  assert.deepEqual(r.finish, { kind: "error", failure: { message, code: "CONTEXT_WINDOW_EXCEEDED" } });
  assert.equal(cursorSessionCount(), 0);
});

test("fast fallback: next turn and tool continuation reuse session with fast=false", async () => {
  let got: any;
  const cursor = fakeCursor(async function* (ctx) {
    yield say("go");
    got = await ctx.callTool("read", { path: "a" }, "call-f");
    yield say("done");
  });
  const created: any[] = [];
  const createAgent = async (opts: any) => {
    created.push(opts.model.params);
    const agent = await cursor.createAgent(opts);
    if (!opts.model.params?.some((p: any) => p.id === "fast" && p.value === "true")) return agent;
    return {
      ...agent,
      send: async () => ({
        stream: async function* () {},
        wait: async () => ({ status: "error", error: { message: 'Invalid parameters for registry model: "claude"' } }),
        cancel: async () => {},
      }),
    };
  };
  const adapter = adapterFor({ createAgent }, { getModelOptions: () => ({ claude: { fast: true } }) });
  const u1 = user("read a");
  const r1 = await call(adapter, [u1], { model: "claude", reasoningEffort: "low" });
  assert.deepEqual(r1.finish, { kind: "tool-calls" });
  assert.equal(created.length, 2);
  assert.deepEqual(created[1].find((p: any) => p.id === "fast"), { id: "fast", value: "false" });

  const r2 = await call(adapter, [u1, r1.assistant, toolResult("call-f", "A")], { model: "claude", reasoningEffort: "low" });
  assert.deepEqual(r2.finish, { kind: "stop" });
  assert.equal(created.length, 2, "tool continuation must not open a new agent");
  assert.deepEqual(got, { content: [{ type: "text", text: "A" }], isError: false });
});

test("catalog params: fast=true rejected once retried as fast=false", async () => {
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  const created: any[] = [];
  const createAgent = async (opts: any) => {
    created.push(opts.model.params);
    const agent = await cursor.createAgent(opts);
    if (!opts.model.params?.some((p: any) => p.id === "fast" && p.value === "true")) return agent;
    return {
      ...agent,
      send: async () => ({
        stream: async function* () {},
        wait: async () => ({ status: "error", error: { message: 'Invalid parameters for registry model: "claude"' } }),
        cancel: async () => {},
      }),
    };
  };
  const adapter = adapterFor({ createAgent }, { getModelOptions: () => ({ claude: { fast: true } }) });
  const u1 = user("hi");
  const r1 = await call(adapter, [u1], { model: "claude", reasoningEffort: "low", tools: [readTool, webSearchTool, webFetchTool] });
  assert.deepEqual(r1.finish, { kind: "stop" });
  assert.equal(created.length, 2);
  assert.deepEqual(created[0].find((p: any) => p.id === "fast"), { id: "fast", value: "true" });
  assert.deepEqual(created[1].find((p: any) => p.id === "fast"), { id: "fast", value: "false" });

  const r2 = await call(adapter, [u1, r1.assistant, user("again")], { model: "claude", reasoningEffort: "low" });
  assert.deepEqual(r2.finish, { kind: "stop" });
  assert.equal(created.length, 2, "next turn must reuse the fast=false session");
  assert.deepEqual(created[1].find((p: any) => p.id === "fast"), { id: "fast", value: "false" });
  const freshCustom = cursor.created[1]?.local?.customTools ?? {};
  assert.ok(freshCustom.read);
  assert.equal(freshCustom.web_search, undefined);
  assert.equal(freshCustom.web_fetch, undefined);
});

test("catalog params: per-model modelOptions apply context and fast", async () => {
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  const created: any[] = [];
  const createAgent = async (opts: any) => {
    created.push(opts.model.params);
    return cursor.createAgent(opts);
  };
  const adapter = adapterFor({ createAgent }, { getModelOptions: () => ({ claude: { context: "300k", fast: true } }) });
  await call(adapter, [user("hi")], { model: "claude", reasoningEffort: "low" });
  assert.deepEqual(created[0].find((p: any) => p.id === "context"), { id: "context", value: "300k" });
  assert.deepEqual(created[0].find((p: any) => p.id === "fast"), { id: "fast", value: "true" });
});

test("catalog params: effort mapped, Fast off, context stepped down when rejected", async () => {
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  const created: any[] = [];
  const createAgent = async (opts: any) => {
    created.push(opts.model.params);
    const agent = await cursor.createAgent(opts);
    if (!opts.model.params?.some((p: any) => p.value === "1m")) return agent;
    return {
      ...agent,
      send: async () => ({
        stream: async function* () {},
        wait: async () => ({ status: "error", error: { message: 'Invalid parameters for registry model: "claude"' } }),
        cancel: async () => {},
      }),
    };
  };
  process.env.DSH_CURSOR_CONTEXT = "max";
  try {
    const r = await call(adapterFor({ createAgent }), [user("hi")], { model: "claude", reasoningEffort: "low" });
    assert.deepEqual(r.finish, { kind: "stop" });
  } finally {
    delete process.env.DSH_CURSOR_CONTEXT;
  }
  assert.deepEqual(created[0], [
    { id: "thinking", value: "true" },
    { id: "effort", value: "low" },
    { id: "fast", value: "false" },
    { id: "context", value: "1m" },
  ]);
  assert.equal(created[1].at(-1).value, "300k");
});

test("usage: a single-call run is exact, a tool-heavy run fits the context estimate", async () => {
  const first = fakeCursor(async function* () {
    yield say("ok");
  });
  const r1 = await call(adapterFor(first), [user("hello")]);
  assert.deepEqual(r1.usage, { inputTokens: 10, outputTokens: 10, cacheReadTokens: 80, cacheWriteTokens: 10 });
  const overhead = cursorOverhead("m");
  assert.ok(overhead > 0 && overhead < 110);

  closeAllCursorSessions();
  const cursor = fakeCursor(async function* (ctx) {
    await ctx.callTool("read", { path: "a" }, "c-1");
    ctx.setStatus({ status: "finished", usage: { inputTokens: 900_000, outputTokens: 2_000, cacheReadTokens: 890_000 } });
    yield say("done");
  });
  const adapter = adapterFor(cursor);
  const u = user("read a");
  const c1 = await call(adapter, [u]);
  const r2 = await call(adapter, [u, c1.assistant, toolResult("c-1", "x".repeat(400))]);
  const fill = r2.usage.inputTokens + r2.usage.cacheReadTokens + r2.usage.cacheWriteTokens;
  assert.ok(fill > overhead + 100 && fill < 1_000, `context fill ${fill} is the estimate, not the cumulative input`);
  assert.equal(r2.usage.outputTokens, 2_000);
  assert.equal(r2.usage.totalTokens, undefined);
});

test("web tools: DSH web_search and web_fetch are omitted from customTools", async () => {
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  const adapter = adapterFor(cursor);
  await call(adapter, [user("hi")], { tools: [readTool, webSearchTool, webFetchTool] });
  const custom = cursor.sendOpts[0]?.local?.customTools ?? cursor.created[0].local?.customTools ?? {};
  assert.ok(custom.read);
  assert.equal(custom.web_search, undefined);
  assert.equal(custom.web_fetch, undefined);
});

test("web tools: purpose skips host web tool filter", () => {
  const tools = [readTool, webSearchTool];
  const filtered = filterHostWebTools(tools, "session-title");
  assert.equal(filtered.length, 2, "purpose must not strip DSH web_search");
  assert.deepEqual(filterHostWebTools(tools), [readTool]);
});

test("web tools: estimateTranscript uses filtered tool list", () => {
  const full = [readTool, webSearchTool];
  const filtered = [readTool];
  const messages = [{ role: "user", content: "x" }];
  const nFull = estimateTranscript("S", full, messages);
  const nFiltered = estimateTranscript("S", filtered, messages);
  assert.ok(nFull > nFiltered);
  const nTurn = estimateTranscript("S", filterHostWebTools(full), messages);
  assert.equal(nTurn, nFiltered);
});

test("web tools: resumeAgent passes webSearch and webFetch", async () => {
  withResumeEnabled();
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  const adapter = adapterFor(cursor);
  const u1 = user("hello");
  const r1 = await call(adapter, [u1]);
  await flushResumeIO();
  closeAllCursorSessions();
  await call(adapter, [u1, r1.assistant, user("again")]);
  assert.equal(cursor.resumeCalls.length, 1);
  assert.deepEqual(cursor.resumeCalls[0].opts.tools, ["mcp", "webSearch", "webFetch"]);
});

test("web tools: purpose calls get mcp only", async () => {
  const cursor = fakeCursor(async function* () {
    yield say("title");
  });
  const adapter = adapterFor(cursor);
  await call(adapter, [user("Title")], { purpose: "session-title", tools: [readTool, webSearchTool] });
  const created = cursor.created.at(-1);
  assert.deepEqual(created.tools, ["mcp"]);
  assert.doesNotMatch(String(cursor.sends[0]), /webSearch/);
  assert.match(String(cursor.sends[0]), /built-in file, shell and edit tools are disabled/);
  assert.doesNotMatch(String(cursor.sends[0]), /web_search or web_fetch/);
  const custom = cursor.sendOpts[0]?.local?.customTools ?? created.local?.customTools ?? {};
  assert.ok(custom.web_search, "purpose turn does not filter DSH web_search");
});

test("web tools: purpose fallbackOpen keeps mcp only and unfiltered host web customTools", async () => {
  const recorded: any[] = [];
  const base = fakeCursor(async function* () {
    yield say("title");
  });
  const createAgent = async (opts: any) => {
    recorded.push(opts);
    const fast = opts.model?.params?.some((p: any) => p.id === "fast" && p.value === "true");
    if (!fast) return base.createAgent(opts);
    return {
      agentId: `agent-${recorded.length}`,
      send: async () => ({
        stream: async function* () {},
        wait: async () => ({
          status: "error",
          error: { message: 'Invalid parameters for registry model: "claude"' },
        }),
        cancel: async () => {},
      }),
      close: () => {},
    };
  };
  const adapter = adapterFor({ createAgent }, { getModelOptions: () => ({ claude: { fast: true } }) });
  const chunks: any[] = [];
  for await (const c of adapter.stream({
    provider: "cursor",
    model: "claude",
    messages: [user("Title")],
    tools: [readTool, webSearchTool],
    purpose: "session-title",
    reasoningEffort: "low",
  })) {
    chunks.push(c);
  }
  assert.ok(chunks.length);
  assert.ok(recorded.length >= 2, "param fallback must open a fresh agent");
  assert.deepEqual(recorded.at(-1).tools, ["mcp"]);
  const custom = recorded.at(-1).local?.customTools ?? {};
  assert.ok(custom.web_search, "purpose fallbackOpen must not filter DSH web_search");
});

test("web tools: purpose results-fallback tools change keeps mcp only and unfiltered host web customTools", async () => {
  const cursor = fakeCursor(async function* (ctx) {
    if (typeof ctx.msg === "string" && ctx.msg.startsWith("[Tool results")) {
      yield say("reopened");
      return;
    }
    await ctx.callTool("read", { path: "a" }, "c-fallback");
    yield say("hold");
  });
  const baseCreate = cursor.createAgent;
  cursor.createAgent = async (opts: any) => {
    const agent = await baseCreate(opts);
    const baseSend = agent.send.bind(agent);
    agent.send = async (msg: any, sendOpts: any) => {
      const run = await baseSend(msg, sendOpts);
      return {
        ...run,
        cancel: async () => {
          /* stall: continueWithNewTools times out */
        },
      };
    };
    return agent;
  };
  const adapter = adapterFor(cursor, { cancelWaitMs: 80 });
  const s0 = sys("SYS");
  const u1 = user("go");
  const r1 = await call(adapter, [s0, u1], { tools: [readTool, webSearchTool], purpose: "compaction" });
  assert.deepEqual(r1.finish, { kind: "tool-calls" });
  await call(adapter, [s0, u1, r1.assistant, toolResult("c-fallback", "FILE")], {
    tools: [readTool, webSearchTool, webFetchTool],
    purpose: "compaction",
  });
  assert.equal(cursor.created.length, 2, "results-fallback must open second agent");
  assert.deepEqual(cursor.created.at(-1).tools, ["mcp"]);
  const custom = cursor.created.at(-1).local?.customTools ?? {};
  assert.ok(custom.web_search, "purpose results-fallback must not filter DSH web_search");
  assert.ok(custom.web_fetch, "purpose results-fallback must not filter DSH web_fetch");
});

test("web tools: turn without sessionId still gets web tools", async () => {
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  const adapter = adapterFor(cursor);
  const chunks: any[] = [];
  for await (const c of adapter.stream({
    provider: "cursor",
    model: "m",
    messages: [user("hi")],
    tools: [readTool, webSearchTool],
  })) {
    chunks.push(c);
  }
  assert.ok(chunks.length);
  assert.deepEqual(cursor.created[0].tools, ["mcp", "webSearch", "webFetch"]);
  assert.match(String(cursor.sends[0]), /webSearch/);
  const custom = cursor.sendOpts[0]?.local?.customTools ?? cursor.created[0].local?.customTools ?? {};
  assert.equal(custom.web_search, undefined);
});

test("results path: filtered host web tools do not force tool restart", async () => {
  const cursor = fakeCursor(async function* (ctx) {
    yield say("go");
    const r = await ctx.callTool("read", { path: "a" }, "c1");
    yield say(String(r.content[0].text));
  });
  const adapter = adapterFor(cursor);
  const tools = [readTool, webSearchTool, webFetchTool];
  const u = user("read");
  const r1 = await call(adapter, [u], { tools });
  assert.deepEqual(r1.finish, { kind: "tool-calls" });
  const r2 = await call(adapter, [u, r1.assistant, toolResult("c1", "FILE")], { tools });
  assert.deepEqual(r2.finish, { kind: "stop" });
  assert.equal(cursor.sends.length, 1);
});

test("web tools: second send omits web_search from Tool update announcement", async () => {
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  const adapter = adapterFor(cursor);
  const tools = [readTool, webSearchTool, webFetchTool];
  const u1 = user("x");
  const r1 = await call(adapter, [u1], { tools });
  await call(adapter, [u1, r1.assistant, user("y")], { tools });
  assert.equal(cursor.sends[1], "y");
  assert.doesNotMatch(String(cursor.sends[1] ?? ""), /Tool update/);
  assert.doesNotMatch(String(cursor.sends[1] ?? ""), /web_search/);
  const custom2 = cursor.sendOpts[1]?.local?.customTools ?? {};
  assert.ok(custom2.read);
  assert.equal(custom2.web_search, undefined);
  assert.equal(custom2.web_fetch, undefined);
});

test("web tools: runTurn calibrates overhead from filtered tools only", async () => {
  const bulkyWeb = {
    ...webSearchTool,
    description: "w".repeat(8000),
    parameters: { type: "object", properties: { queries: { type: "array", items: { type: "string" } } } },
  };
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  resetCursorOverhead();
  await call(adapterFor(cursor), [user("size-check")], { tools: [readTool, bulkyWeb], sessionId: "sess-cal-web-filter" });
  const withHostWebInRequest = cursorOverhead("m");
  closeAllCursorSessions();
  resetCursorOverhead();
  await call(adapterFor(cursor), [user("size-check")], { tools: [readTool], sessionId: "sess-cal-web-filter-2" });
  const readOnlyRequest = cursorOverhead("m");
  assert.ok(
    Math.abs(withHostWebInRequest - readOnlyRequest) <= 5,
    `filtered runTurn estimate: bulky web_search in request should not change calibration (${withHostWebInRequest} vs ${readOnlyRequest})`,
  );
});

test("web tools: continueWithNewTools omits host web tools from restart customTools", async () => {
  const cursor = fakeCursor(async function* (ctx) {
    if (typeof ctx.msg === "string" && ctx.msg.startsWith("[Tool results")) {
      yield say("restarted");
      return;
    }
    await ctx.callTool("read", { path: "a" }, "c-1");
    yield say("hold");
  });
  const adapter = adapterFor(cursor);
  const s0 = sys("SYS");
  const tools = [readTool, webSearchTool, webFetchTool];
  const u1 = user("go");
  const r1 = await call(adapter, [s0, u1], { tools });
  assert.deepEqual(r1.finish, { kind: "tool-calls" });
  await call(adapter, [s0, u1, r1.assistant, sys("SYS\nadded line"), toolResult("c-1", "FILE")], { tools });
  assert.ok(cursor.sendOpts.length >= 2, "tool restart send expected");
  const custom = cursor.sendOpts[1]?.local?.customTools ?? {};
  assert.ok(custom.read);
  assert.equal(custom.web_search, undefined);
  assert.equal(custom.web_fetch, undefined);
});

test("web tools: resume_fallback openSession keeps filtered customTools", async () => {
  withResumeEnabled();
  let failFirstResumeSend = true;
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  const baseResume = cursor.resumeAgent;
  cursor.resumeAgent = async (agentId: string, opts: any) => {
    const agent = await baseResume(agentId, opts);
    const baseSend = agent.send.bind(agent);
    agent.send = async (msg: any, sendOpts: any) => {
      if (failFirstResumeSend) {
        failFirstResumeSend = false;
        throw new Error("resume send failed");
      }
      return baseSend(msg, sendOpts);
    };
    return agent;
  };
  const adapter = adapterFor(cursor);
  const tools = [readTool, webSearchTool];
  const u1 = user("hi");
  const r1 = await call(adapter, [u1], { tools });
  await flushResumeIO();
  closeAllCursorSessions();
  await call(adapter, [u1, r1.assistant, user("next")], { tools });
  assert.ok(cursor.created.length >= 2, "resume_fallback should create fresh agent");
  const fresh = cursor.created.at(-1);
  assert.ok(fresh?.local?.customTools?.read);
  assert.equal(fresh?.local?.customTools?.web_search, undefined);
});

test("web tools off: create uses mcp only and legacy tools note", async () => {
  process.env.DSH_CURSOR_WEB_TOOLS = "off";
  resetWebToolsModuleStateForTests();
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  const adapter = adapterFor(cursor);
  await call(adapter, [user("hi")], { tools: [readTool, webSearchTool] });
  assert.deepEqual(cursor.created[0].tools, ["mcp"]);
  assert.match(cursor.sends[0], /^Only the tools attached[\s\S]*built-in file, shell and edit tools are disabled/);
  assert.doesNotMatch(String(cursor.sends[0]), /webSearch/);
  const custom = cursor.sendOpts[0]?.local?.customTools ?? cursor.created[0].local?.customTools ?? {};
  assert.ok(custom.web_search);
});

test("web tools off: disabling env values", async () => {
  for (const value of ["0", "false", "OFF", " No "]) {
    process.env.DSH_CURSOR_WEB_TOOLS = value;
    resetWebToolsModuleStateForTests();
    const cursor = fakeCursor(async function* () {
      yield say("ok");
    });
    await call(adapterFor(cursor), [user("hi")], { tools: [readTool, webSearchTool, webFetchTool] });
    assert.deepEqual(cursor.created[0].tools, ["mcp"], `expected off for ${JSON.stringify(value)}`);
    assert.match(String(cursor.sends[0]), /^Only the tools attached[\s\S]*built-in file, shell and edit tools are disabled/);
    assert.doesNotMatch(String(cursor.sends[0]), /webSearch/);
    const custom = cursor.sendOpts[0]?.local?.customTools ?? cursor.created[0]?.local?.customTools ?? {};
    assert.ok(custom.web_search);
    assert.ok(custom.web_fetch);
    closeAllCursorSessions();
  }
});

test("web tools: env flag read once at module load", () => {
  delete process.env.DSH_CURSOR_WEB_TOOLS;
  resetWebToolsModuleStateForTests();
  assert.equal(cursorWebToolsEnabled(), true);
  process.env.DSH_CURSOR_WEB_TOOLS = "off";
  assert.equal(cursorWebToolsEnabled(), true, "toggle without reset must not change mode");
});

test("web tools: results fallback openSession omits host web customTools", async () => {
  const cursor = fakeCursor(async function* (ctx) {
    if (typeof ctx.msg === "string" && ctx.msg.startsWith("[Tool results")) {
      yield say("reopened");
      return;
    }
    await ctx.callTool("read", { path: "a" }, "c-fallback");
    yield say("hold");
  });
  const baseCreate = cursor.createAgent;
  cursor.createAgent = async (opts: any) => {
    const agent = await baseCreate(opts);
    const baseSend = agent.send.bind(agent);
    agent.send = async (msg: any, sendOpts: any) => {
      const run = await baseSend(msg, sendOpts);
      return {
        ...run,
        cancel: async () => {
          /* stall: continueWithNewTools times out */
        },
      };
    };
    return agent;
  };
  const adapter = adapterFor(cursor, { cancelWaitMs: 80 });
  const tools = [readTool, webSearchTool, webFetchTool];
  const s0 = sys("SYS");
  const u1 = user("go");
  const r1 = await call(adapter, [s0, u1], { tools });
  assert.deepEqual(r1.finish, { kind: "tool-calls" });
  await call(adapter, [s0, u1, r1.assistant, sys("SYS\nadded"), toolResult("c-fallback", "FILE")], { tools });
  const fresh = cursor.created.at(-1);
  assert.ok(fresh?.local?.customTools?.read);
  assert.equal(fresh?.local?.customTools?.web_search, undefined);
  assert.equal(fresh?.local?.customTools?.web_fetch, undefined);
});

test("tool-requests-listed: live search sequence skips calibration and scales usage", async () => {
  resetCursorOverhead();
  closeAllCursorSessions();
  const cursor = fakeCursor(async function* (ctx) {
    ctx.emitDelta({ type: "tool-requests-listed", callCount: 1 });
    ctx.emitDelta({ type: "tool-requests-listed", callCount: 1 });
    ctx.emitDelta({ type: "step-completed", stepId: 1, stepDurationMs: 12 });
    ctx.emitDelta({
      type: "turn-ended",
      usage: { inputTokens: 50_000, outputTokens: 2_000, cacheReadTokens: 46_115, cacheWriteTokens: 0 },
    });
    ctx.setStatus({
      status: "finished",
      usage: { inputTokens: 900_000, outputTokens: 2_000, cacheReadTokens: 890_000, cacheWriteTokens: 0 },
    });
    yield say("search");
  });
  const r = await call(adapterFor(cursor), [user("search date")], { sessionId: "listed-search-live" });
  assert.equal(cursorOverhead("m"), 0, "listed events must skip calibrateOverhead");
  const fill = r.usage.inputTokens + r.usage.cacheReadTokens + (r.usage.cacheWriteTokens ?? 0);
  assert.ok(fill > 0 && fill < 5_000, `hidden usage must be context-scaled, got fill ${fill}`);
});

test("tool-requests-listed: one listed event still skips calibration", async () => {
  resetCursorOverhead();
  const cursor = fakeCursor(async function* (ctx) {
    ctx.emitDelta({ type: "tool-requests-listed", callCount: 1 });
    ctx.setStatus({ status: "finished", usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 80, cacheWriteTokens: 10 } });
    yield say("one");
  });
  await call(adapterFor(cursor), [user("one listed")], { sessionId: "listed-one" });
  assert.equal(cursorOverhead("m"), 0);
});

test("tool-requests-listed: callCount zero still counts as hidden", async () => {
  resetCursorOverhead();
  closeAllCursorSessions();
  const cursor = fakeCursor(async function* (ctx) {
    ctx.emitDelta({ type: "tool-requests-listed", callCount: 0 });
    ctx.setStatus({
      status: "finished",
      usage: { inputTokens: 900_000, outputTokens: 10, cacheReadTokens: 80, cacheWriteTokens: 10 },
    });
    yield say("listed-zero");
  });
  const r = await call(adapterFor(cursor), [user("zero count")], { sessionId: "listed-zero" });
  assert.equal(cursorOverhead("m"), 0, "event with callCount 0 must still set hidden");
  const fill = r.usage.inputTokens + r.usage.cacheReadTokens + (r.usage.cacheWriteTokens ?? 0);
  assert.ok(fill > 0 && fill < 500, `hidden callCount 0 must scale usage (${fill})`);
});

test("tool-requests-listed: control without listed events calibrates as before", async () => {
  resetCursorOverhead();
  closeAllCursorSessions();
  const cursor = fakeCursor(async function* (ctx) {
    yield say("ok");
  });
  await call(adapterFor(cursor), [user("plain")], { sessionId: "listed-control" });
  assert.ok(cursorOverhead("m") > 0, "no listed events must calibrate overhead");
});

test("tool-requests-listed: counter resets each send", async () => {
  resetCursorOverhead();
  closeAllCursorSessions();
  const cursor = fakeCursor(async function* (ctx) {
    const m = String(ctx.msg);
    if (m.includes("LISTED")) {
      ctx.emitDelta({ type: "tool-requests-listed", callCount: 1 });
      ctx.emitDelta({ type: "tool-requests-listed", callCount: 2 });
      yield say("listed");
      return;
    }
    yield say("plain");
  });
  const adapter = adapterFor(cursor);
  const sid = "listed-reset";
  const u1 = user("LISTED");
  const r1 = await call(adapter, [u1], { sessionId: sid });
  assert.equal(cursorOverhead("m"), 0);
  await withCursorDebug("1", async () => {
    const { stderr } = await withCapturedStderr(
      () => call(adapter, [u1, r1.assistant, user("plain")], { sessionId: sid }),
      500,
    );
    const line = parseTurnSummaries(stderr)[0];
    assert.deepEqual(line.cursorToolRequestsListed, { events: 0, callCountSum: 0 }, "listed counters reset on next send");
  });
  assert.ok(cursorOverhead("m") > 0, "plain send after listed must calibrate");
});

test("tool-requests-listed: non-listed onDelta does not set hidden", async () => {
  resetCursorOverhead();
  const cursor = fakeCursor(async function* (ctx) {
    ctx.emitDelta({ type: "text-delta" });
    ctx.emitDelta({ type: "turn-ended", usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 80, cacheWriteTokens: 10 } });
    ctx.emitDelta({ type: "step-completed", stepId: 2, stepDurationMs: 3 });
    yield say("ok");
  });
  await call(adapterFor(cursor), [user("control deltas")], { sessionId: "listed-non-listed" });
  assert.ok(cursorOverhead("m") > 0, "turn-ended alone must not skip calibration");
});

test("tool-requests-listed: DSH custom tool mcp delta and handoff", async () => {
  resetCursorOverhead();
  const diagEcho = { name: "diag_echo", description: "Diagnostic echo", parameters: { type: "object", properties: {} } };
  const cursor = fakeCursor(async function* (ctx) {
    ctx.emitDelta({ type: "tool-requests-listed", callCount: 1 });
    ctx.emitDelta({ type: "tool-requests-listed", callCount: 1 });
    ctx.emitDelta({
      type: "tool-call-started",
      callId: "mcp-1",
      toolCall: { type: "mcp", args: { toolName: "diag_echo" } },
    });
    yield say("call");
    await ctx.callTool("diag_echo", {}, "mcp-1");
    ctx.setStatus({
      status: "finished",
      usage: { inputTokens: 900_000, outputTokens: 10, cacheReadTokens: 80, cacheWriteTokens: 10 },
    });
    yield say("done");
  });
  const adapter = adapterFor(cursor);
  const u1 = user("echo");
  const r1 = await call(adapter, [u1], { tools: [diagEcho], sessionId: "listed-dsh" });
  assert.deepEqual(r1.finish, { kind: "tool-calls" });
  assert.equal(cursorOverhead("m"), 0);
  const r2 = await call(adapter, [u1, r1.assistant, toolResult("mcp-1", "ok")], { tools: [diagEcho], sessionId: "listed-dsh" });
  assert.deepEqual(r2.finish, { kind: "stop" });
  assert.equal(cursorOverhead("m"), 0, "listed DSH tool path must not poison overhead");
  const fill = r2.usage.inputTokens + r2.usage.cacheReadTokens + (r2.usage.cacheWriteTokens ?? 0);
  assert.ok(fill > 0 && fill < 500, `listed handoff with modelCalls>=2 must scale usage via usageCalls>1 (${fill})`);
});

test("tool-requests-listed: hidden run scales usage when usageCalls > 1", async () => {
  resetCursorOverhead();
  const cursor = fakeCursor(async function* (ctx) {
    ctx.emitDelta({ type: "tool-requests-listed", callCount: 1 });
    ctx.setStatus({ status: "finished", usage: { inputTokens: 900_000, outputTokens: 10, cacheReadTokens: 80, cacheWriteTokens: 10 } });
    yield say("one");
  });
  const r = await call(adapterFor(cursor), [user("hidden-usage")], { sessionId: "listed-usage-calls" });
  const fill = r.usage.inputTokens + r.usage.cacheReadTokens + (r.usage.cacheWriteTokens ?? 0);
  assert.ok(fill < 500, `usageCalls>1 must scale cumulative usage (${fill})`);
});

test("tool-requests-listed: count in turnSummary when debug on", async () => {
  await withCursorDebug("1", async () => {
    const cursor = fakeCursor(async function* (ctx) {
      ctx.emitDelta({ type: "tool-requests-listed", callCount: 1 });
      ctx.emitDelta({ type: "tool-requests-listed", callCount: 2 });
      yield say("ok");
    });
    const { stderr } = await withCapturedStderr(() => call(adapterFor(cursor), [user("listed")]), 500);
    const line = parseTurnSummaries(stderr)[0];
    assert.deepEqual(line.cursorToolRequestsListed, { events: 2, callCountSum: 3 });
  });
});

test("tool-requests-listed: turnSummary tokens use usageCalls and estimated input on hidden run", async () => {
  await withCursorDebug("1", async () => {
    const cursor = fakeCursor(async function* (ctx) {
      ctx.emitDelta({ type: "tool-requests-listed", callCount: 1 });
      ctx.setStatus({
        status: "finished",
        usage: { inputTokens: 900_000, outputTokens: 5, cacheReadTokens: 890_000, cacheWriteTokens: 0 },
      });
      yield say("hidden tokens");
    });
    const { stderr } = await withCapturedStderr(() => call(adapterFor(cursor), [user("hidden summary")]), 500);
    const line = parseTurnSummaries(stderr)[0];
    assert.ok(line.tokens, "turnSummary must include tokens");
    assert.equal(line.tokens.inputSource, "estimated");
    assert.equal(line.tokens.cacheReadSource, "estimated");
    assert.equal(line.tokens.outputSource, "exact");
  });
});

test("tool-requests-listed: hidden turn does not poison overhead on later turns", async () => {
  const ctxFill = (u: any) => (u ? u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens : undefined);
  for (const searchUsage of [100, 1000] as const) {
    resetCursorOverhead();
    closeAllCursorSessions();
    const cursor = fakeCursor(async function* (ctx) {
      const m = String(ctx.msg);
      if (m.endsWith("b")) {
        ctx.emitDelta({ type: "tool-requests-listed", callCount: 1 });
        ctx.emitDelta({ type: "tool-requests-listed", callCount: 1 });
        ctx.setStatus({ status: "finished", usage: { inputTokens: searchUsage, outputTokens: 10, cacheReadTokens: 80, cacheWriteTokens: 10 } });
        yield say("search turn");
        return;
      }
      if (m.endsWith("c")) {
        const r = await ctx.callTool("read", { path: "a" }, "c9");
        ctx.setStatus({ status: "finished", usage: { inputTokens: 200, outputTokens: 10, cacheReadTokens: 160, cacheWriteTokens: 20 } });
        yield say("done " + String(r.content[0].text));
        return;
      }
      yield say("ok");
    });
    const adapter = adapterFor(cursor);
    const sid = `listed-poison-${searchUsage}`;
    const u1 = user("a");
    const r1 = await call(adapter, [u1], { sessionId: sid });
    const ov1 = cursorOverhead("m");
    assert.ok(ov1 > 0, "clean first turn must calibrate");
    const u2 = user("b");
    const r2 = await call(adapter, [u1, r1.assistant, u2], { sessionId: sid });
    const ov2 = cursorOverhead("m");
    const u3 = user("c");
    const r3 = await call(adapter, [u1, r1.assistant, u2, r2.assistant, u3], { sessionId: sid });
    const r3b = await call(adapter, [u1, r1.assistant, u2, r2.assistant, u3, r3.assistant, toolResult("c9", "FILE")], { sessionId: sid });
    const turn3Ctx = ctxFill(r3b.usage);
    assert.equal(ov1, ov2, "listed hidden turn must not recalibrate overhead");
    assert.ok(turn3Ctx !== undefined && turn3Ctx < 500, `context after listed search stays near transcript (${turn3Ctx})`);
  }
});

test("debug fresh line logs filtered tool count", async () => {
  await withCursorDebug("1", async () => {
    const logPath = path.join(isolatedRoot, "fresh-tools-count.log");
    process.env.DSH_CURSOR_DEBUG_FILE = logPath;
    resetDebugLogForTests();
    const cursor = fakeCursor(async function* () {
      yield say("ok");
    });
    await call(adapterFor(cursor), [user("hi")], {
      tools: [readTool, webSearchTool, webFetchTool],
      sessionId: "fresh-tools-count",
    });
    const text = fs.readFileSync(logPath, "utf8");
    assert.match(text, /fresh key=.* tools=1\b/, "debug fresh line must count filtered turn tools, not raw transcript tools");
    assert.doesNotMatch(text, /tools=3\b/);
  });
});

test("web tools: unknown env value keeps search enabled", async () => {
  process.env.DSH_CURSOR_WEB_TOOLS = "maybe";
  resetWebToolsModuleStateForTests();
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  await call(adapterFor(cursor), [user("hi")]);
  assert.deepEqual(cursor.created[0].tools, ["mcp", "webSearch", "webFetch"]);
});

test("web tools debug: mode line once per process across two agents", async () => {
  const logPath = path.join(isolatedRoot, "web-tools-once.log");
  process.env.DSH_CURSOR_DEBUG = "1";
  process.env.DSH_CURSOR_DEBUG_FILE = logPath;
  delete process.env.DSH_CURSOR_WEB_TOOLS;
  resetWebToolsModuleStateForTests();
  resetDebugLogForTests();
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  const adapter = adapterFor(cursor);
  await call(adapter, [user("a")], { sessionId: "web-tools-once-a" });
  await call(adapter, [user("b")], { sessionId: "web-tools-once-b" });
  const modeLines = fs.readFileSync(logPath, "utf8").split("\n").filter((l) => l.includes("cursor web tools mode="));
  assert.equal(modeLines.length, 1, "lazy mode line must appear only once per process");
});

test("web tools debug: mode line on resumeExistingAgent path", async () => {
  withResumeEnabled();
  delete process.env.DSH_CURSOR_DEBUG;
  delete process.env.DSH_CURSOR_DEBUG_FILE;
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  const adapter = adapterFor(cursor);
  const u1 = user("seed");
  const r1 = await call(adapter, [u1]);
  await flushResumeIO();
  closeAllCursorSessions();
  const logPath = path.join(isolatedRoot, "web-tools-resume-mode.log");
  process.env.DSH_CURSOR_DEBUG = "1";
  process.env.DSH_CURSOR_DEBUG_FILE = logPath;
  resetDebugLogForTests();
  resetWebToolsModuleStateForTests();
  await call(adapter, [u1, r1.assistant, user("resume")]);
  assert.equal(cursor.resumeCalls.length, 1);
  const text = fs.readFileSync(logPath, "utf8");
  assert.match(text, /cursor web tools mode=/);
});

test("web tools debug: mode line omits env value", async () => {
  const logPath = path.join(isolatedRoot, "web-tools-debug.log");
  process.env.DSH_CURSOR_DEBUG = "1";
  process.env.DSH_CURSOR_DEBUG_FILE = logPath;
  process.env.DSH_CURSOR_WEB_TOOLS = "maybe";
  resetWebToolsModuleStateForTests();
  resetDebugLogForTests();
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  await call(adapterFor(cursor), [user("trigger log")]);
  const line = fs.readFileSync(logPath, "utf8");
  assert.match(line, /cursor web tools mode=on/);
  assert.doesNotMatch(line, /DSH_CURSOR_WEB_TOOLS/);
  assert.doesNotMatch(line, /maybe/);
});

test("auxiliary calls (session titles) get their own agent and leave the session alone", async () => {
  const cursor = fakeCursor(async function* (ctx) {
    yield say(typeof ctx.msg === "string" && ctx.msg.includes("Title this") ? "A title" : "ok");
  });
  const adapter = adapterFor(cursor);
  const u1 = user("x");
  const r1 = await call(adapter, [u1]);
  const title = await call(adapter, [user("Title this")], { purpose: "session-title", tools: [] });
  assert.equal(title.text, "A title");
  assert.equal(cursorSessionCount(), 1, "the title agent is closed");
  await call(adapter, [u1, r1.assistant, user("y")]);
  assert.equal(cursor.created.length, 2, "main session kept its agent");
  assert.equal(cursor.sends.at(-1), "y");
});

test("a missing API key fails with MISSING_CREDENTIAL and creates no agent", async () => {
  const cursor = fakeCursor(async function* () {});
  const r = await call(adapterFor(cursor, { resolveApiKey: async () => undefined }), [user("hi")]);
  assert.equal(r.finish.kind, "error");
  assert.equal(r.finish.failure.code, "MISSING_CREDENTIAL");
  assert.equal(cursor.created.length, 0);
});

test("stop sequences are rejected instead of silently dropped", async () => {
  const cursor = fakeCursor(async function* () {});
  await assert.rejects(call(adapterFor(cursor), [user("hi")], { stop: ["END"] }), (err: any) => err.failure?.code === "UNSUPPORTED_OPTION");
});

const imageBlock = (id: string) => ({ type: "image", attachment: { attachmentId: id, mediaType: "image/png", bytes: 3, width: 1, height: 1 } });

test("user images reach Cursor as bytes and each attachment is read once", async () => {
  const cursor = fakeCursor(async function* () {
    yield say("seen");
  });
  const reads: string[] = [];
  const adapter = adapterFor(cursor, {
    readImage: async (ref: any) => {
      reads.push(ref.attachmentId);
      return { data: `B64-${ref.attachmentId}`, mimeType: ref.mediaType };
    },
  });
  const u1 = { id: nextId(), role: "user", content: [{ type: "text", text: "what is this" }, imageBlock("a1")], source: { kind: "user" } };
  const r1 = await call(adapter, [u1]);
  assert.deepEqual(cursor.sends[0].images, [{ data: "B64-a1", mimeType: "image/png" }]);
  assert.match(cursor.sends[0].text, /### user\nwhat is this$/);

  const u2 = { id: nextId(), role: "user", content: [{ type: "text", text: "and this" }, imageBlock("a2")], source: { kind: "user" } };
  await call(adapter, [u1, r1.assistant, u2]);
  assert.deepEqual(cursor.sends[1], { text: "and this", images: [{ data: "B64-a2", mimeType: "image/png" }] });
  assert.deepEqual(reads, ["a1", "a2"], "a1 came from the cache on the second call");
  assert.deepEqual((await adapter.listModels("cursor"))[0].inputModalities, ["text", "image"]);
});

test("tool results carry images to Cursor; unreadable images become a note", async () => {
  let toolGot: any;
  const cursor = fakeCursor(async function* (ctx) {
    toolGot = await ctx.callTool("read", { path: "shot.png" }, "c-img");
    yield say("seen");
  });
  const adapter = adapterFor(cursor, {
    readImage: async (ref: any) => {
      if (ref.attachmentId === "broken") throw new Error("gone");
      return { data: `B64-${ref.attachmentId}`, mimeType: ref.mediaType };
    },
  });
  const u1 = user("look at the screenshot");
  const r1 = await call(adapter, [u1]);
  const shot = { id: nextId(), role: "tool", toolCallId: "c-img", content: [imageBlock("a2"), imageBlock("broken")], source: { kind: "tool", callId: "c-img" } };
  await call(adapter, [u1, r1.assistant, shot]);
  assert.deepEqual(toolGot.content, [
    { type: "image", data: "B64-a2", mimeType: "image/png" },
    { type: "text", text: "[image attachment not forwarded to Cursor]" },
  ]);
});

test("models: without a key the catalog is only default; live catalog is not merged with fallback", async () => {
  const keyless = adapterFor(fakeCursor(async function* () {}), { resolveApiKey: async () => undefined });
  const ids = (await keyless.listModels("cursor")).map((m: any) => m.id);
  assert.deepEqual(ids, ["default"]);
  assert.deepEqual(ids, FALLBACK_MODELS.map((m) => m.id));

  const live = adapterFor(fakeCursor(async function* () {}), {
    listModels: async () => [{ id: "only-live", displayName: "Live only" }],
  });
  assert.deepEqual(
    (await live.listModels("cursor")).map((m: any) => m.id),
    ["only-live"],
    "live list must not append fallback entries",
  );
});

test("models: live catalog with efforts, fallback when the catalog is unavailable", async () => {
  const adapter = adapterFor(fakeCursor(async function* () {}));
  assert.deepEqual((await adapter.listModels("cursor")).map((m: any) => m.id), ["m", "claude"]);
  const claude = await adapter.resolveModel("cursor", "claude");
  assert.equal(claude.name, "Claude");
  assert.equal(claude.context.contextWindow, 1_000_000);
  assert.equal(claude.systemPromptUpdate, "in-history");
  assert.deepEqual(claude.reasoning.efforts.map((e: any) => e.id), ["off", "low", "high"]);
  assert.equal((await adapter.resolveModel("cursor", "m")).reasoning, undefined);
  assert.equal((await adapter.resolveModel("cursor", "unlisted")).name, "unlisted");

  const autos = adapterFor(fakeCursor(async function* () {}), {
    listModels: async () => [...catalog, { id: "auto-smart", displayName: "Auto" }, { id: "default", displayName: "Auto" }],
  });
  assert.deepEqual((await autos.listModels("cursor")).map((m: any) => m.name), ["M", "Claude", "Auto (auto-smart)", "Auto (default)"]);
  assert.equal((await autos.resolveModel("cursor", "default")).name, "Auto (default)");

  const offline = adapterFor(fakeCursor(async function* () {}), {
    listModels: async () => {
      throw new Error("offline");
    },
  });
  assert.deepEqual((await offline.listModels("cursor")).map((m: any) => m.id), FALLBACK_MODELS.map((m) => m.id));
  const keyless = adapterFor(fakeCursor(async function* () {}), { resolveApiKey: async () => undefined });
  assert.equal((await keyless.listModels("cursor")).length, FALLBACK_MODELS.length);
});

test("prewarm runs after a live catalog, not on the fallback catalog", async () => {
  const warmed: any[] = [];
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  await adapterFor(cursor, { prewarm: (o: any) => warmed.push(o) }).listModels("cursor");
  assert.deepEqual(warmed, [{ apiKey: "k", modelId: catalog[0].id }]);
  await adapterFor(cursor, { prewarm: (o: any) => warmed.push(o), resolveApiKey: async () => undefined }).listModels("cursor");
  assert.equal(warmed.length, 1);
});

test("catalog refreshes when a key appears after a keyless fallback load", async () => {
  let key: string | undefined;
  const adapter = adapterFor(fakeCursor(async function* () {}), {
    resolveApiKey: async () => key,
  });
  assert.deepEqual((await adapter.listModels("cursor")).map((m: any) => m.id), ["default"]);
  key = "new-key";
  assert.deepEqual((await adapter.listModels("cursor")).map((m: any) => m.id), ["m", "claude"]);
});

test("enabledModels: empty allowlist lists every live model; non-empty filters Desktop catalog", async () => {
  const adapter = adapterFor(fakeCursor(async function* () {}), {
    getEnabledModels: () => [],
  });
  assert.deepEqual((await adapter.listModels("cursor")).map((m: any) => m.id), ["m", "claude"]);
  assert.deepEqual((await adapter.listSourceModels()).map((m) => m.id), ["m", "claude"]);

  const narrowed = adapterFor(fakeCursor(async function* () {}), {
    getEnabledModels: () => ["m"],
  });
  assert.deepEqual((await narrowed.listModels("cursor")).map((m: any) => m.id), ["m"]);
  assert.deepEqual((await narrowed.listSourceModels()).map((m) => m.id), ["m", "claude"]);
});

test("enabledModels: keyless fallback default model stays available when allowlist is non-empty", async () => {
  const keyless = adapterFor(fakeCursor(async function* () {}), {
    resolveApiKey: async () => undefined,
    getEnabledModels: () => ["m"],
  });
  assert.deepEqual(
    (await keyless.listModels("cursor")).map((m: any) => m.id),
    ["default"],
  );
});

test("resolveModel: auto uses the default catalog entry; unknown ids stay missing", async () => {
  const defaultEntry = {
    id: "default",
    displayName: "Auto",
    parameters: [
      { id: "thinking", values: v("true", "false") },
      { id: "effort", values: v("low", "high") },
      { id: "context", values: v("200k", "1m") },
    ],
  };
  const composer = { id: "composer-2.5", parameters: [{ id: "fast", values: v("true", "false") }] };
  const adapter = adapterFor(fakeCursor(async function* () {}), {
    listModels: async () => [defaultEntry, { id: "auto-smart", displayName: "Auto" }, composer],
  });
  const auto = await adapter.resolveModel("cursor", "auto");
  assert.equal(auto.id, "auto");
  assert.equal(auto.name, "Auto (default)");
  assert.deepEqual(auto.reasoning.efforts.map((e: any) => e.id), ["off", "low", "high"]);
  assert.equal(auto.context.contextWindow, 1_000_000);
  assert.equal((await adapter.resolveModel("cursor", "unlisted-id")).reasoning, undefined);
  assert.equal((await adapter.resolveModel("cursor", "unlisted-id")).name, "unlisted-id");
  assert.equal((await adapter.resolveModel("cursor", "composer-2.5")).reasoning, undefined);
});

test("resolveModel: auto contextWindow follows default catalog modelOptions", async () => {
  const defaultEntry = {
    id: "default",
    displayName: "Auto",
    parameters: [{ id: "context", values: v("200k", "1m") }],
  };
  const adapter = adapterFor(fakeCursor(async function* () {}), {
    listModels: async () => [defaultEntry],
    getModelOptions: () => ({ default: { context: "200k" } }),
  });
  const auto = await adapter.resolveModel("cursor", "auto");
  assert.equal(auto.id, "auto");
  assert.equal(auto.context.contextWindow, 200_000);
  assert.equal((await adapter.resolveModel("cursor", "default")).context.contextWindow, 200_000);
});

test("stream: auto receives default catalog params", async () => {
  const defaultEntry = {
    id: "default",
    displayName: "Auto",
    parameters: [
      { id: "thinking", values: v("true", "false") },
      { id: "effort", values: v("low", "high") },
    ],
  };
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  const created: any[] = [];
  const createAgent = async (opts: any) => {
    created.push(opts.model);
    return cursor.createAgent(opts);
  };
  const adapter = adapterFor({ createAgent }, { listModels: async () => [defaultEntry] });
  await call(adapter, [user("hi")], { model: "auto", reasoningEffort: "low" });
  assert.equal(created[0].id, "default");
  assert.deepEqual(created[0].params, [
    { id: "thinking", value: "true" },
    { id: "effort", value: "low" },
  ]);
});

function parseTurnSummaries(chunks: string[]): any[] {
  return chunks
    .join("")
    .split("\n")
    .filter((line) => line.includes("turnSummary "))
    .map((line) => JSON.parse(line.slice(line.indexOf("turnSummary ") + "turnSummary ".length)));
}

async function withCapturedStderr<T>(fn: () => Promise<T>, waitForSummaryMs = 0): Promise<{ value: T; stderr: string[] }> {
  const stderr: string[] = [];
  const orig = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write;
  try {
    const value = await fn();
    if (waitForSummaryMs > 0) {
      const deadline = Date.now() + waitForSummaryMs;
      while (parseTurnSummaries(stderr).length < 1 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    }
    return { value, stderr };
  } finally {
    process.stderr.write = orig;
  }
}

test("turnSummary: without DSH_CURSOR_DEBUG getUsage is never called", async () => {
  await withCostQuery(() => withCursorDebug(undefined, async () => {
    let getUsageCalls = 0;
    const cursor = fakeCursor(async function* () {
      yield say("ok");
    });
    cursor.createAgent = withGetUsage(cursor, async () => {
      getUsageCalls += 1;
      return { cost: { chargedCents: 1 } };
    });
    const adapter = adapterFor(cursor);
    await call(adapter, [user("hi")]);
    assert.equal(getUsageCalls, 0);
  }));
});

test("turnSummary: absent without DSH_CURSOR_DEBUG", async () => {
  await withCursorDebug(undefined, async () => {
    const cursor = fakeCursor(async function* () {
      yield say("ok");
    });
    const adapter = adapterFor(cursor);
    const { stderr } = await withCapturedStderr(() => call(adapter, [user("hi")]));
    assert.equal(parseTurnSummaries(stderr).length, 0);
  });
});

test("turnSummary: one structured line per turn with reuse and model-change reasons", async () => {
  await withCursorDebug("1", async () => {
    const cursor = fakeCursor(async function* () {
      yield say("ok");
    });
    const adapter = adapterFor(cursor);
    const s = sys("SYS");
    const u1 = user("hello");
    const { value: r1, stderr: e1 } = await withCapturedStderr(() => call(adapter, [s, u1]), 500);
    const lines1 = parseTurnSummaries(e1);
    assert.equal(lines1.length, 1, "one summary per turn");
    assert.equal(lines1[0].reason, "new_session");
    assert.equal(lines1[0].agentReused, false);
    assert.equal(lines1[0].modelId, "m");

    const { stderr: e2 } = await withCapturedStderr(() => call(adapter, [s, u1, r1.assistant, user("again")]), 500);
    const lines2 = parseTurnSummaries(e2);
    assert.equal(lines2.length, 1);
    assert.equal(lines2[0].reason, "reused");
    assert.equal(lines2[0].agentReused, true);

    const { stderr: e3 } = await withCapturedStderr(() => call(adapter, [s, u1, r1.assistant, user("claude")], { model: "claude" }), 500);
    const lines3 = parseTurnSummaries(e3);
    assert.equal(lines3[0].reason, "model_or_params_changed");
    assert.equal(lines3[0].agentReused, false);
    assert.equal(lines3[0].modelId, "claude");
  });
});

test("turnSummary: hanging getUsage does not block turn completion", async () => {
  await withCostQuery(() => withCursorDebug("1", async () => {
    const cursor = fakeCursor(async function* () {
      yield say("ok");
    });
    cursor.createAgent = withGetUsage(cursor, () => new Promise(() => {}));
    const adapter = adapterFor(cursor);
    const started = Date.now();
    await call(adapter, [user("hi")]);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 500, `turn blocked for ${elapsed}ms waiting on getUsage`);
  }));
});

test("turnSummary: chargedCentsTurn is delta from cumulative agent.getUsage()", async () => {
  await withCostQuery(() => withCursorDebug("1", async () => {
    let total = 0;
    const cursor = fakeCursor(async function* () {
      yield say("ok");
    });
    cursor.createAgent = withGetUsage(cursor, async () => {
      total += 1.5;
      return { cost: { chargedCents: total } };
    });
    const adapter = adapterFor(cursor);
    const s = sys("SYS");
    const u1 = user("one");
    const { value: r1, stderr: e1 } = await withCapturedStderr(() => call(adapter, [s, u1]), 500);
    const line1 = parseTurnSummaries(e1)[0];
    assert.equal(line1.chargedCentsAgentTotal, 1.5);
    assert.equal(line1.chargedCentsTurn, 1.5);
    const { stderr: e2 } = await withCapturedStderr(() => call(adapter, [s, u1, r1.assistant, user("two")]), 500);
    const line2 = parseTurnSummaries(e2)[0];
    assert.equal(line2.chargedCentsAgentTotal, 3);
    assert.equal(line2.chargedCentsTurn, 1.5);
  }));
});

test("turnSummary: does not log the API key or transcript prompt text", async () => {
  await withCursorDebug("1", async () => {
    const sentinelKey = "crs-test-sentinel-api-key-000000000001";
    const sentinelPrompt = "SENTINEL_PROMPT_TEXT_DO_NOT_EMIT_IN_DEBUG";
    const cursor = fakeCursor(async function* () {
      yield say("ok");
    });
    const adapter = adapterFor(cursor, { resolveApiKey: async () => sentinelKey });
    const { stderr } = await withCapturedStderr(() => call(adapter, [sys(sentinelPrompt), user("hi")]), 500);
    const blob = stderr.join("");
    assert.doesNotMatch(blob, new RegExp(sentinelKey));
    assert.doesNotMatch(blob, new RegExp(sentinelPrompt));
  });
});

test("debug log: without DSH_CURSOR_DEBUG no file or directory is created", async () => {
  await withCursorDebug(undefined, async (file) => {
    delete process.env.DSH_CURSOR_DEBUG_FILE;
    const root = `${pathDir(file)}-root`;
    setProviderRootForTests(root);
    try {
      writeDebugLine("should-not-land");
      const cursor = fakeCursor(async function* () {
        yield say("ok");
      });
      const adapter = adapterFor(cursor);
      const result = await call(adapter, [user("hi")]);
      assert.deepEqual(result.finish, { kind: "stop" });
      assert.equal(fs.existsSync(root), false);
      assert.equal(fs.existsSync(`${root}/debug.log`), false);
    } finally {
      setProviderRootForTests(undefined);
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

test("debug log: turn and turnSummary land in a 0600 file and a 0644 file is corrected", async () => {
  await withCursorDebug("1", async (file) => {
    const dir = pathDir(file);
    fs.chmodSync(dir, 0o755);
    fs.writeFileSync(file, "", { mode: 0o644 });
    assert.equal(fs.statSync(file).mode & 0o777, 0o644);
    const cursor = fakeCursor(async function* () {
      yield say("ok");
    });
    const adapter = adapterFor(cursor);
    await withCapturedStderr(() => call(adapter, [user("hi")]), 500);
    const text = fs.readFileSync(file, "utf8");
    assert.match(text, /\[cursor-dsh-provider\] turn /);
    assert.match(text, /\[cursor-dsh-provider\] turnSummary /);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.statSync(dir).mode & 0o777, 0o755);
  });
});

test("debug log: ENOTDIR on the log path finishes the turn and warns once", async () => {
  await withCursorDebug("1", async (file) => {
    const plain = `${pathDir(file)}/plainfile`;
    fs.writeFileSync(plain, "not-a-directory");
    process.env.DSH_CURSOR_DEBUG_FILE = `${plain}/debug.log`;
    const cursor = fakeCursor(async function* () {
      yield say("ok");
    });
    const adapter = adapterFor(cursor);
    const { stderr } = await withCapturedStderr(async () => {
      const first = await call(adapter, [user("one")]);
      const second = await call(adapter, [user("two")], { sessionId: "sess-2" });
      assert.deepEqual(first.finish, { kind: "stop" });
      assert.deepEqual(second.finish, { kind: "stop" });
    }, 500);
    const warnings = stderr.filter((chunk) => chunk.includes("debug log file disabled:"));
    assert.equal(warnings.length, 1);
    assert.match(warnings[0] ?? "", /ENOTDIR/);
  });
});

test("debug log: file omits message text and the settings API key", async () => {
  await withCursorDebug("1", async (file) => {
    const settingsApiKey = "crs-settings-fake-key-000000000001";
    const messageText = "USER_MESSAGE_TEXT_DO_NOT_WRITE_TO_DEBUG_LOG";
    const promptText = "SYSTEM_PROMPT_TEXT_DO_NOT_WRITE_TO_DEBUG_LOG";
    const cursor = fakeCursor(async function* () {
      yield say("ok");
    });
    const adapter = adapterFor(cursor, { resolveApiKey: async () => settingsApiKey });
    await withCapturedStderr(() => call(adapter, [sys(promptText), user(messageText)]), 500);
    const text = fs.readFileSync(file, "utf8");
    assert.equal(text.includes(settingsApiKey), false);
    assert.equal(text.includes(messageText), false);
    assert.equal(text.includes(promptText), false);
    assert.match(text, /turnSummary /);
  });
});

function pathDir(file: string): string {
  const slash = file.lastIndexOf("/");
  return slash === -1 ? "." : file.slice(0, slash);
}

test("resume disabled: runTurn does not create state dir or purge timer", async () => {
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  const adapter = adapterFor(cursor);
  await call(adapter, [user("hi")]);
  assert.equal(resumeStateDirInitializedForTests(), false);
  assert.equal(resumePurgeTimerActiveForTests(), false);
});

test("resume: persist only on stop; toolUse deletes record", async () => {
  withResumeEnabled();
  let toolTurn = false;
  const cursor = fakeCursor(async function* (ctx) {
    if (!toolTurn) {
      yield say("ok");
      return;
    }
    yield say("tool");
    await ctx.callTool("read", { path: "a" }, "c1");
  });
  const adapter = adapterFor(cursor);
  const sig = requestedSignatureFor();
  const r1 = await call(adapter, [user("stop-first")]);
  assert.deepEqual(r1.finish, { kind: "stop" });
  await flushResumeIO();
  assert.equal(fs.existsSync(resumeSessionFilePathForTests("sess-1", sig)), true);
  toolTurn = true;
  const r2 = await call(adapter, [user("stop-first"), r1.assistant, user("tool-next")]);
  assert.deepEqual(r2.finish, { kind: "tool-calls" });
  await flushResumeIO();
  assert.equal(fs.existsSync(resumeSessionFilePathForTests("sess-1", sig)), false);
});

test("resume after idle: closeAll then incremental send via resumeAgent", async () => {
  withResumeEnabled();
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  const adapter = adapterFor(cursor);
  const sig = requestedSignatureFor();
  const u1 = user("hello");
  const r1 = await call(adapter, [u1]);
  assert.deepEqual(r1.finish, { kind: "stop" });
  await flushResumeIO();
  closeAllCursorSessions();
  const r2 = await call(adapter, [u1, r1.assistant, user("again")]);
  assert.deepEqual(r2.finish, { kind: "stop" });
  assert.equal(cursor.resumeCalls.length, 1);
  assert.equal(cursor.resumeCalls.length, 1);
  assert.equal(cursor.sends.length, 2);
  assert.match(cursor.sends[1], /again/);
  await flushResumeIO();
  assert.equal(fs.existsSync(resumeSessionFilePathForTests("sess-1", sig)), true);
});

test("resume race: parallel starts call resumeAgent once", async () => {
  withResumeEnabled();
  let resumeGate: (() => void) | undefined;
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  const baseResume = cursor.resumeAgent;
  let resumeInFlight = 0;
  cursor.resumeAgent = async (agentId: string, opts: any) => {
    resumeInFlight += 1;
    await new Promise<void>((resolve) => {
      resumeGate = resolve;
    });
    resumeInFlight -= 1;
    return baseResume(agentId, opts);
  };
  const adapter = adapterFor(cursor);
  const u1 = user("hi");
  const r1 = await call(adapter, [u1]);
  await flushResumeIO();
  closeAllCursorSessions();
  const p1 = call(adapter, [u1, r1.assistant, user("a")]);
  const p2 = call(adapter, [u1, r1.assistant, user("b")]);
  await new Promise((r) => setTimeout(r, 5));
  resumeGate?.();
  resumeGate = undefined;
  await Promise.all([p1, p2]);
  assert.equal(cursor.resumeCalls.length, 1);
});

test("resume: resumeAgent throw deletes record and uses fresh", async () => {
  withResumeEnabled();
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  cursor.resumeAgent = async () => {
    throw new Error("resume failed");
  };
  const adapter = adapterFor(cursor);
  const sig = requestedSignatureFor();
  const u1 = user("hi");
  const r1 = await call(adapter, [u1]);
  await flushResumeIO();
  closeAllCursorSessions();
  await withCursorDebug("1", async () => {
    const { stderr } = await withCapturedStderr(() => call(adapter, [u1, r1.assistant, user("next")]), 500);
    assert.equal(cursor.created.length, 2);
    const summaries = parseTurnSummaries(stderr);
    assert.equal(summaries.at(-1)?.reason, "resume_fallback");
  });
  await flushResumeIO();
  const file = resumeSessionFilePathForTests("sess-1", sig);
  if (fs.existsSync(file)) {
    const saved = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(saved.agentId, "agent-2", "fallback opens a new agent and persists on stop");
  }
});

test("resume: cwd change deletes record and creates fresh", async () => {
  withResumeEnabled();
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  const adapter = adapterFor(cursor, { cwdFor: () => "/work" });
  const u1 = user("hi");
  await call(adapter, [u1]);
  await flushResumeIO();
  closeAllCursorSessions();
  const adapterB = adapterFor(cursor, { cwdFor: () => "/other" });
  const r2 = await call(adapterB, [u1, user("next")], { sessionId: "sess-1" });
  assert.equal(cursor.created.length, 2);
  assert.equal(cursor.resumeCalls.length, 0);
  assert.deepEqual(r2.finish, { kind: "stop" });
});

test("resume: tools added during idle get tool update note", async () => {
  withResumeEnabled();
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  const adapter = adapterFor(cursor);
  const u1 = user("start");
  const r1 = await call(adapter, [u1], { tools: [readTool] });
  await flushResumeIO();
  closeAllCursorSessions();
  const r2 = await call(adapter, [u1, r1.assistant, user("more")], { tools: [readTool, xTool] });
  assert.match(cursor.sends.at(-1) ?? "", /Tool update.*x_doctor/);
  assert.deepEqual(r2.finish, { kind: "stop" });
});

test("resume: busy concurrent session does not resume", async () => {
  withResumeEnabled();
  const cursor = fakeCursor(async function* (ctx) {
    if (typeof ctx.msg === "string" && ctx.msg.includes("stall")) {
      await new Promise((r) => setTimeout(r, 300));
    }
    yield say("ok");
  });
  const adapter = adapterFor(cursor);
  const u1 = user("hi");
  const r1 = await call(adapter, [u1]);
  await flushResumeIO();
  closeAllCursorSessions();
  const initialCreates = cursor.created.length;
  const slow = call(adapter, [u1, r1.assistant, user("stall")]);
  await new Promise((r) => setTimeout(r, 20));
  const fast = await call(adapter, [u1, r1.assistant, user("fast")]);
  const rSlow = await slow;
  const rFast = await fast;
  assert.deepEqual(rSlow.finish, { kind: "stop" });
  assert.deepEqual(rFast.finish, { kind: "stop" });
  assert.equal(cursor.resumeCalls.length, 1);
  assert.equal(cursor.created.length, initialCreates + 3, "busy slot forces fresh create on the overlapping turn");
});

test("resume: first send fail before emitted uses fresh fallback", async () => {
  withResumeEnabled();
  await withCursorDebug("1", async () => {
    const cursor = fakeCursor(async function* () {
      yield say("ok");
    });
    const baseResume = cursor.resumeAgent;
    let rejectNextSend = false;
    cursor.resumeAgent = async (agentId: string, opts: any) => {
      const agent = await baseResume(agentId, opts);
      const baseSend = agent.send.bind(agent);
      agent.send = async (msg: any, options?: any) => {
        if (rejectNextSend) {
          rejectNextSend = false;
          throw new Error("send rejected");
        }
        return baseSend(msg, options);
      };
      return agent;
    };
    const adapter = adapterFor(cursor);
    const u1 = user("seed");
    const r1 = await call(adapter, [u1]);
    await flushResumeIO();
    closeAllCursorSessions();
    rejectNextSend = true;
    const { value: r2, stderr } = await withCapturedStderr(() => call(adapter, [u1, r1.assistant, user("after-idle")]), 500);
    assert.deepEqual(r2.finish, { kind: "stop" });
    assert.equal(cursor.resumeCalls.length, 1);
    assert.ok(cursor.sends.length >= 2);
    assert.match(String(cursor.sends.at(-1) ?? ""), /after-idle/);
    const line = parseTurnSummaries(stderr).at(-1);
    assert.equal(line?.reason, "resume_fallback");
  });
});

test("resume: run error after emitted does not fresh fallback", async () => {
  withResumeEnabled();
  let failOnResume = false;
  const cursor = fakeCursor(async function* (ctx) {
    if (failOnResume) {
      yield say("partial");
      ctx.setStatus({ status: "error", error: { message: "boom" } });
      return;
    }
    yield say("ok");
  });
  const adapter = adapterFor(cursor);
  const u1 = user("seed");
  const r1 = await call(adapter, [u1]);
  await flushResumeIO();
  closeAllCursorSessions();
  failOnResume = true;
  const r2 = await call(adapter, [u1, r1.assistant, user("fail")]);
  assert.equal(r2.finish.kind, "error");
  assert.equal(r2.text, "partial");
  assert.equal(cursor.created.length, 3, "initial create plus resume harness createAgent calls only");
  assert.equal(cursor.resumeCalls.length, 1);
  await flushResumeIO();
});

function installCreateAgentGate(cursor: { createAgent: any; created: any[] }): {
  armForNextCreate(createdBefore: number): Promise<void>;
} {
  const state = { armed: false, target: 0, resolve: undefined as (() => void) | undefined };
  const baseCreate = cursor.createAgent;
  cursor.createAgent = async (opts: any) => {
    if (state.armed && cursor.created.length + 1 === state.target) {
      state.armed = false;
      state.resolve?.();
    }
    return baseCreate(opts);
  };
  return {
    armForNextCreate(createdBefore: number): Promise<void> {
      state.target = createdBefore + 1;
      state.armed = true;
      return new Promise<void>((r) => {
        state.resolve = r;
      });
    },
  };
}

test("resume: load while save pending skips resume", async () => {
  withResumeEnabled();
  armResumeQueueHoldForTests();
  try {
    const cursor = fakeCursor(async function* () {
      yield say("ok");
    });
    const gate = installCreateAgentGate(cursor);
    const adapter = adapterFor(cursor);
    const sig = requestedSignatureFor();
    const u1 = user("seed");
    const r1 = await call(adapter, [u1]);
    closeAllCursorSessions();
    const createdBeforeR2 = cursor.created.length;
    const pastLoad = gate.armForNextCreate(createdBeforeR2);
    const r2p = call(adapter, [u1, r1.assistant, user("next")]);
    await pastLoad;
    assert.equal(cursor.created.length, createdBeforeR2 + 1);
    assert.equal(loadResumeRecord("sess-1", sig), undefined);
    releaseResumeQueueHoldForTests();
    const r2 = await r2p;
    assert.equal(cursor.resumeCalls.length, 0);
    assert.deepEqual(r2.finish, { kind: "stop" });
    assert.equal(cursor.created.length, 2);
    releaseResumeQueueHoldForTests();
    await flushResumeIO();
  } finally {
    releaseResumeQueueHoldForTests();
    await flushResumeIO();
  }
});

test("resume: load while delete pending after abort", async () => {
  withResumeEnabled();
  const cursor = fakeCursor(async function* () {
    await new Promise((r) => setTimeout(r, 80));
    yield say("late");
  });
  const gate = installCreateAgentGate(cursor);
  const adapter = adapterFor(cursor);
  const sig = requestedSignatureFor();
  const u1 = user("seed");
  const r1 = await call(adapter, [u1]);
  await flushResumeIO();
  const checkpoint = resumeSessionFilePathForTests("sess-1", sig);
  assert.equal(fs.existsSync(checkpoint), true);
  const onDiskAfterStop = loadResumeRecord("sess-1", sig);
  assert.ok(onDiskAfterStop?.agentId);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 5);
  await call(adapter, [u1, r1.assistant, user("abort-me")], { signal: controller.signal });
  armResumeQueueHoldForTests();
  deleteResumeRecord("sess-1", sig);
  try {
    const createdBeforeR3 = cursor.created.length;
    const pastLoad = gate.armForNextCreate(createdBeforeR3);
    const r3p = call(adapter, [u1, r1.assistant, user("after-abort")]);
    await pastLoad;
    assert.equal(cursor.created.length, createdBeforeR3 + 1);
    assert.equal(loadResumeRecord("sess-1", sig), undefined);
    releaseResumeQueueHoldForTests();
    const r3 = await r3p;
    assert.equal(cursor.resumeCalls.length, 0);
    assert.deepEqual(r3.finish, { kind: "stop" });
  } finally {
    releaseResumeQueueHoldForTests();
    await flushResumeIO();
  }
});

test("resume: I/O queue double save yields one valid JSON", async () => {
  withResumeEnabled();
  armResumeQueueHoldForTests();
  try {
    const cursor = fakeCursor(async function* () {
      yield say("ok");
    });
    const adapter = adapterFor(cursor);
    const sig = requestedSignatureFor();
    const u1 = user("one");
    const r1 = await call(adapter, [u1]);
    const r2p = call(adapter, [u1, r1.assistant, user("two")]);
    releaseResumeQueueHoldForTests();
    await r2p;
    await flushResumeIO();
    const file = resumeSessionFilePathForTests("sess-1", sig);
    assert.equal(fs.existsSync(file), true);
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(parsed.agentId, "agent-1");
    assert.ok(Array.isArray(parsed.seen) && parsed.seen.length >= 2);
  } finally {
    releaseResumeQueueHoldForTests();
  }
});

test("resume: DSH_CURSOR_COST=1 late patch after toolUse leaves no file", async () => {
  await withCostQuery(async () => {
    withResumeEnabled();
    let toolTurn = false;
    const cursor = fakeCursor(async function* (ctx) {
      if (!toolTurn) {
        yield say("ok");
        return;
      }
      yield say("t");
      await ctx.callTool("read", { path: "a" }, "c-late");
    });
    cursor.createAgent = withGetUsage(cursor, async () => ({ cost: { chargedCents: 1.25 } }));
    const adapter = adapterFor(cursor);
    await withCursorDebug("1", async () => {
      const sig = requestedSignatureFor();
      const r1 = await call(adapter, [user("cost-stop")]);
      assert.deepEqual(r1.finish, { kind: "stop" });
      toolTurn = true;
      await call(adapter, [user("cost-stop"), r1.assistant, user("tool")]);
      await flushResumeIO();
      assert.equal(fs.existsSync(resumeSessionFilePathForTests("sess-1", sig)), false);
    });
  });
});

test("resume: load after in-memory module reset", async () => {
  withResumeEnabled();
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  const adapter = adapterFor(cursor);
  const sig = requestedSignatureFor();
  const u1 = user("one");
  const r1 = await call(adapter, [u1]);
  await flushResumeIO();
  closeAllCursorSessions();
  assert.equal(fs.existsSync(resumeSessionFilePathForTests("sess-1", sig)), true);
  resetResumeModuleStateForTests();
  const r2 = await call(adapter, [u1, r1.assistant, user("two")]);
  assert.equal(cursor.resumeCalls.length, 1);
  assert.deepEqual(r2.finish, { kind: "stop" });
});

test("resume: effectiveParams mismatch deletes record", async () => {
  withResumeEnabled();
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  const adapter = adapterFor(cursor);
  const sig = requestedSignatureFor();
  await call(adapter, [user("hi")]);
  await flushResumeIO();
  const file = resumeSessionFilePathForTests("sess-1", sig);
  const record = JSON.parse(fs.readFileSync(file, "utf8"));
  record.effectiveParams = [{ id: "fast", value: "true" }];
  fs.writeFileSync(file, JSON.stringify(record), { mode: 0o600 });
  closeAllCursorSessions();
  assert.equal(cursor.resumeCalls.length, 0);
  await call(adapter, [user("hi"), user("more")]);
  assert.equal(cursor.created.length, 2);
});

test("resume: empty agentId skips persist", async () => {
  withResumeEnabled();
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  const base = cursor.createAgent;
  cursor.createAgent = async (opts: any) => {
    const agent = await base(opts);
    return { ...agent, agentId: "" };
  };
  const adapter = adapterFor(cursor);
  const sig = requestedSignatureFor();
  await call(adapter, [user("hi")]);
  await flushResumeIO();
  assert.equal(fs.existsSync(resumeSessionFilePathForTests("sess-1", sig)), false);
});

test("resume: I/O queue stop then immediate toolUse leaves no file", async () => {
  withResumeEnabled();
  let toolTurn = false;
  const cursor = fakeCursor(async function* (ctx) {
    if (!toolTurn) {
      yield say("ok");
      return;
    }
    yield say("t");
    await ctx.callTool("read", { path: "a" }, "c1");
  });
  const adapter = adapterFor(cursor);
  const sig = requestedSignatureFor();
  const r1 = await call(adapter, [user("one")]);
  assert.deepEqual(r1.finish, { kind: "stop" });
  toolTurn = true;
  await call(adapter, [user("one"), r1.assistant, user("tool")]);
  await flushResumeIO();
  assert.equal(fs.existsSync(resumeSessionFilePathForTests("sess-1", sig)), false);
});

test("resume: DSH_CURSOR_COST=1 cost patch after stop", async () => {
  await withCostQuery(async () => {
    withResumeEnabled();
    await withCursorDebug("1", async () => {
      const cursor = fakeCursor(async function* () {
        yield say("ok");
      });
      cursor.createAgent = withGetUsage(cursor, async () => ({ cost: { chargedCents: 2.5 } }));
      const adapter = adapterFor(cursor);
      const sig = requestedSignatureFor();
      await withCapturedStderr(() => call(adapter, [user("hi")]), 500);
      await flushResumeIO();
      const record = JSON.parse(fs.readFileSync(resumeSessionFilePathForTests("sess-1", sig), "utf8"));
      assert.equal(record.lastChargedCentsTotal, 2.5);
    });
  });
});

test("resume: DSH_CURSOR_COST=1 toolUse turn keeps no resume file", async () => {
  await withCostQuery(async () => {
    withResumeEnabled();
    let toolTurn = false;
    const cursor = fakeCursor(async function* (ctx) {
      if (!toolTurn) {
        yield say("ok");
        return;
      }
      yield say("t");
      await ctx.callTool("read", { path: "a" }, "c-cost");
    });
    let getUsageCalls = 0;
    cursor.createAgent = withGetUsage(cursor, async () => {
      getUsageCalls += 1;
      return { cost: { chargedCents: 3 } };
    });
    const adapter = adapterFor(cursor);
    const sig = requestedSignatureFor();
    await withCursorDebug("1", async () => {
      const r1 = await call(adapter, [user("stop")]);
      assert.deepEqual(r1.finish, { kind: "stop" });
      toolTurn = true;
      await flushResumeIO();
      const r2 = await call(adapter, [user("stop"), r1.assistant, user("tool")]);
      assert.deepEqual(r2.finish, { kind: "tool-calls" });
      assert.equal(fs.existsSync(resumeSessionFilePathForTests("sess-1", sig)), false);
      await flushResumeIO();
      await new Promise((r) => setTimeout(r, 550));
      assert.equal(fs.existsSync(resumeSessionFilePathForTests("sess-1", sig)), false);
      assert.ok(getUsageCalls >= 1);
    });
  });
});

test("resume: clears checkpoint before in-memory incremental send", async () => {
  withResumeEnabled();
  const sig = requestedSignatureFor();
  let sendChecked = false;
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  const baseCreate = cursor.createAgent;
  cursor.createAgent = async (opts: any) => {
    const agent = await baseCreate(opts);
    const baseSend = agent.send.bind(agent);
    let sendCount = 0;
    agent.send = async (msg: any, options?: any) => {
      sendCount += 1;
      if (sendCount >= 2) {
        assert.equal(fs.existsSync(resumeSessionFilePathForTests("sess-1", sig)), false);
        assert.equal(loadResumeRecord("sess-1", sig), undefined);
        sendChecked = true;
      }
      return baseSend(msg, options);
    };
    return agent;
  };
  const adapter = adapterFor(cursor);
  const u1 = user("one");
  const r1 = await call(adapter, [u1]);
  await flushResumeIO();
  assert.equal(fs.existsSync(resumeSessionFilePathForTests("sess-1", sig)), true);
  await call(adapter, [u1, r1.assistant, user("two")]);
  assert.ok(sendChecked);
});

test("resume: clear awaits in-flight stop save overlap before send", async () => {
  withResumeEnabled();
  armAtomicWriteHoldForTests();
  try {
    const sig = requestedSignatureFor();
    let sendChecked = false;
    const cursor = fakeCursor(async function* () {
      yield say("ok");
    });
    const baseCreate = cursor.createAgent;
    cursor.createAgent = async (opts: any) => {
      const agent = await baseCreate(opts);
      const baseSend = agent.send.bind(agent);
      agent.send = async (msg: any, options?: any) => {
        if (typeof msg === "string" && msg.includes("two")) {
          assert.equal(fs.existsSync(resumeSessionFilePathForTests("sess-1", sig)), false);
          assert.equal(loadResumeRecord("sess-1", sig), undefined);
          sendChecked = true;
        }
        return baseSend(msg, options);
      };
      return agent;
    };
    const adapter = adapterFor(cursor);
    const u1 = user("one");
    const r1 = await call(adapter, [u1]);
    closeAllCursorSessions();
    const r2p = call(adapter, [u1, r1.assistant, user("two")]);
    releaseAtomicWriteHoldForTests();
    const r2 = await r2p;
    assert.deepEqual(r2.finish, { kind: "stop" });
    assert.ok(sendChecked);
    await flushResumeIO();
    assert.equal(fs.existsSync(resumeSessionFilePathForTests("sess-1", sig)), true);
  } finally {
    releaseAtomicWriteHoldForTests();
  }
});

test("resume: clears checkpoint before resumeAgent on disk resume", async () => {
  withResumeEnabled();
  const sig = requestedSignatureFor();
  let resumeChecked = false;
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  const baseResume = cursor.resumeAgent;
  cursor.resumeAgent = async (agentId: string, opts: any) => {
    assert.equal(fs.existsSync(resumeSessionFilePathForTests("sess-1", sig)), false);
    assert.equal(loadResumeRecord("sess-1", sig), undefined);
    resumeChecked = true;
    return baseResume(agentId, opts);
  };
  const adapter = adapterFor(cursor);
  const u1 = user("seed");
  const r1 = await call(adapter, [u1]);
  await flushResumeIO();
  assert.equal(fs.existsSync(resumeSessionFilePathForTests("sess-1", sig)), true);
  closeAllCursorSessions();
  await call(adapter, [u1, r1.assistant, user("after-idle")]);
  assert.ok(resumeChecked);
});

test("resume: omitted resumeAgent or env off performs no disk IO", async () => {
  const cursor = fakeCursor(async function* () {
    yield say("ok");
  });
  const adapterNoResume = new CursorAdapter({
    createAgent: cursor.createAgent,
    listModels: async () => catalog,
    resolveApiKey: async () => "k",
    cwdFor: () => "/work",
  });
  process.env.DSH_CURSOR_STATE_DIR = resumeStateRoot;
  await call(adapterNoResume, [user("hi")]);
  assert.equal(resumeStateDirInitializedForTests(), false);
});

// A provider reload (profile edit, model switch, plugin toggle) replaces the plugin instance while
// a turn may still be live. Losing the agent is acceptable; killing a paid run and telling the user
// "Cursor run cancelled" is not.

async function waitUntil(cond: () => boolean, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("condition not reached in time");
    await new Promise((r) => setTimeout(r, 2));
  }
}

/** Fake Cursor agent whose runs stall until `release` is called; counts cancels the provider issues. */
function gatedCursor(end: "say" | "cancelled" = "say") {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let started = false;
  let cancelCalls = 0;
  const cursor = fakeCursor(async function* (ctx) {
    started = true;
    await gate;
    if (end === "cancelled") {
      ctx.setStatus({ status: "cancelled" });
      return;
    }
    yield say("late");
  });
  const baseCreate = cursor.createAgent;
  cursor.createAgent = async (opts: any) => {
    const agent = await baseCreate(opts);
    const baseSend = agent.send.bind(agent);
    agent.send = async (msg: any, sendOpts: any) => {
      const run = await baseSend(msg, sendOpts);
      return {
        ...run,
        cancel: async () => {
          cancelCalls += 1;
          await run.cancel();
        },
      };
    };
    return agent;
  };
  return { cursor, release: () => release(), started: () => started, cancelCalls: () => cancelCalls };
}

test("reload: a cancelled run says the provider was reloaded, not that the user cancelled", async () => {
  const g = gatedCursor("cancelled");
  const pending = call(adapterFor(g.cursor), [user("hi")]);
  await waitUntil(g.started);
  releaseCursorSessionsForReload();
  g.release();
  const r = await pending;
  assert.equal(r.finish.kind, "aborted");
  assert.equal(r.finish.failure.code, "ABORTED", "DSH must not retry it, so the code stays");
  assert.match(r.finish.failure.message, /provider was reloaded/);
  assert.doesNotMatch(r.finish.failure.message, /Cursor run cancelled/);
  assert.equal(cursorSessionCount(), 0);
});

test("reload: a live turn keeps its run and the session dies when the turn ends", async () => {
  const g = gatedCursor();
  const pending = call(adapterFor(g.cursor), [user("hi")]);
  await waitUntil(g.started);
  releaseCursorSessionsForReload();
  assert.equal(g.cancelCalls(), 0, "a reload must not cut a run that is already paid for");
  assert.equal(cursorSessionCount(), 1, "the busy session stays until its own turn ends");
  g.release();
  const r = await pending;
  assert.deepEqual(r.finish, { kind: "stop" });
  assert.equal(r.text, "late");
  assert.equal(cursorSessionCount(), 0, "the session belonged to the replaced plugin instance");
});

test("reload: a host abort during a reload tells the user the reload interrupted the turn", async () => {
  const g = gatedCursor();
  const controller = new AbortController();
  const pending = call(adapterFor(g.cursor), [user("hi")], { signal: controller.signal });
  await waitUntil(g.started);
  releaseCursorSessionsForReload();
  controller.abort();
  const r = await pending;
  assert.equal(r.finish.kind, "aborted");
  assert.match(r.finish.failure.message, /provider was reloaded/);
  assert.equal(cursorSessionCount(), 0);
});

test("closeAllCursorSessions still cancels a live turn at once", async () => {
  const g = gatedCursor();
  const pending = call(adapterFor(g.cursor), [user("hi")]);
  await waitUntil(g.started);
  closeAllCursorSessions();
  assert.equal(g.cancelCalls(), 1);
  assert.equal(cursorSessionCount(), 0);
  const r = await pending;
  assert.equal(r.finish.kind, "aborted");
  assert.equal(r.finish.failure.message, "Cursor run cancelled", "no reload happened, so the generic text stays");
});

test("catalog: with a key, fetch failure is cached until CATALOG_RETRY_MS", async () => {
  let listCalls = 0;
  const adapter = adapterFor(fakeCursor(async function* () {}), {
    listModels: async () => {
      listCalls += 1;
      throw new Error("offline");
    },
  });
  await adapter.listModels("cursor");
  await adapter.listModels("cursor");
  await adapter.resolveModel("cursor", "default");
  assert.equal(listCalls, 1, "must not refetch on every listModels/resolveModel while retry TTL applies");
});
