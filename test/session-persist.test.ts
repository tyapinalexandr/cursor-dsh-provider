import { test, beforeEach, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  deleteResumeRecord,
  flushResumeIO,
  loadResumeRecord,
  resetResumeModuleStateForTests,
  resumeSessionFilePathForTests,
  saveResumeRecord,
  type SessionResumeV1,
} from "../src/session-persist.ts";

const savedResume = process.env.DSH_CURSOR_RESUME;
const stateRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-dsh-persist-"));

function enableResume(): void {
  process.env.DSH_CURSOR_RESUME = "1";
  process.env.DSH_CURSOR_STATE_DIR = stateRoot;
  resetResumeModuleStateForTests();
  fs.rmSync(stateRoot, { recursive: true, force: true });
  fs.mkdirSync(stateRoot, { recursive: true });
}

function restoreResumeEnv(): void {
  if (savedResume === undefined) delete process.env.DSH_CURSOR_RESUME;
  else process.env.DSH_CURSOR_RESUME = savedResume;
  delete process.env.DSH_CURSOR_STATE_DIR;
  resetResumeModuleStateForTests();
}

beforeEach(() => {
  enableResume();
});

afterEach(() => {
  restoreResumeEnv();
});

after(() => {
  fs.rmSync(stateRoot, { recursive: true, force: true });
});

function sampleRecord(overrides: Partial<SessionResumeV1> = {}): SessionResumeV1 {
  return {
    requestedSignature: "sig-a",
    sessionKey: "sess",
    agentId: "agent-1",
    cwd: "/work",
    effectiveParams: undefined,
    systemPrompt: "SYS",
    toolsKey: "tk",
    toolNames: ["read"],
    seen: ["fp1"],
    sentFirst: true,
    updatedAt: Date.now(),
    apiKeyFingerprint: "fp-key",
    ...overrides,
  };
}

test("persist roundtrip and atomic write leaves no tmp files", async () => {
  const record = sampleRecord();
  saveResumeRecord("sess", "sig-a", record);
  await flushResumeIO();
  const file = resumeSessionFilePathForTests("sess", "sig-a");
  assert.equal(fs.existsSync(file), true);
  const loaded = loadResumeRecord("sess", "sig-a");
  assert.deepEqual(loaded?.agentId, "agent-1");
  const dir = path.dirname(file);
  const names = fs.readdirSync(dir);
  assert.equal(names.some((n) => n.includes(".tmp")), false);
});

test("TTL expiry deletes on load", async () => {
  process.env.DSH_CURSOR_RESUME_TTL_HOURS = "0.0001";
  resetResumeModuleStateForTests();
  const record = sampleRecord({ updatedAt: Date.now() - 3_600_000 });
  saveResumeRecord("sess", "sig-a", record);
  await flushResumeIO();
  await new Promise((r) => setTimeout(r, 400));
  const loaded = loadResumeRecord("sess", "sig-a");
  assert.equal(loaded, undefined);
  delete process.env.DSH_CURSOR_RESUME_TTL_HOURS;
  resetResumeModuleStateForTests();
});

test("corrupt JSON file is removed and load returns undefined", async () => {
  const record = sampleRecord();
  saveResumeRecord("sess", "sig-a", record);
  await flushResumeIO();
  const file = resumeSessionFilePathForTests("sess", "sig-a");
  fs.writeFileSync(file, "{not json", { encoding: "utf8" });
  assert.equal(loadResumeRecord("sess", "sig-a"), undefined);
  assert.equal(fs.existsSync(file), false);
});

test("file mode 0600 on POSIX", async () => {
  if (process.platform === "win32") return;
  const record = sampleRecord();
  saveResumeRecord("sess", "sig-a", record);
  await flushResumeIO();
  const file = resumeSessionFilePathForTests("sess", "sig-a");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test("delete bumps generation and removes file", async () => {
  const record = sampleRecord();
  saveResumeRecord("sess", "sig-a", record);
  await flushResumeIO();
  deleteResumeRecord("sess", "sig-a");
  await flushResumeIO();
  assert.equal(fs.existsSync(resumeSessionFilePathForTests("sess", "sig-a")), false);
});
