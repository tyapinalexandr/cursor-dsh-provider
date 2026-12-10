import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, beforeEach, test } from "node:test";

import {
  debugLogUsedRealRoot,
  resetDebugLogForTests,
  setDebugLogRotateBytesForTests,
  setProviderRootForTests,
  writeDebugLine,
} from "../src/debug-log.ts";
import { withCursorDebug } from "./debug-env.ts";

const savedDebug = process.env.DSH_CURSOR_DEBUG;
const savedDebugFile = process.env.DSH_CURSOR_DEBUG_FILE;
const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-dsh-debug-root-"));

function clearDebugEnv(): void {
  delete process.env.DSH_CURSOR_DEBUG;
  delete process.env.DSH_CURSOR_DEBUG_FILE;
}

function restoreDebugEnv(): void {
  if (savedDebug === undefined) delete process.env.DSH_CURSOR_DEBUG;
  else process.env.DSH_CURSOR_DEBUG = savedDebug;
  if (savedDebugFile === undefined) delete process.env.DSH_CURSOR_DEBUG_FILE;
  else process.env.DSH_CURSOR_DEBUG_FILE = savedDebugFile;
}

before(() => {
  clearDebugEnv();
  setProviderRootForTests(isolatedRoot);
});

beforeEach(() => {
  resetDebugLogForTests();
  clearDebugEnv();
  setProviderRootForTests(isolatedRoot);
});

afterEach(() => {
  restoreDebugEnv();
  setProviderRootForTests(isolatedRoot);
});

after(() => {
  assert.equal(debugLogUsedRealRoot(), false);
  restoreDebugEnv();
  setProviderRootForTests(undefined);
  fs.rmSync(isolatedRoot, { recursive: true, force: true });
});

function captureStderr(fn: () => void): string[] {
  const stderr: string[] = [];
  const orig = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write;
  try {
    fn();
    return stderr;
  } finally {
    process.stderr.write = orig;
  }
}

function mode(file: string): number {
  return fs.statSync(file).mode & 0o777;
}

test("debug log: DSH_CURSOR_DEBUG=0 still writes", async () => {
  await withCursorDebug("0", async (file) => {
    writeDebugLine("zero-enables");
    assert.match(fs.readFileSync(file, "utf8"), /zero-enables/);
  });
});

test("debug log: a line longer than 2000 characters is truncated the same way on stderr and in the file", async () => {
  await withCursorDebug("1", async (file) => {
    const stderr = captureStderr(() => writeDebugLine("P".repeat(4000)));
    const stderrBody = stderr.join("").replace(/\n$/, "");
    assert.equal(stderr.length, 1);
    assert.equal(stderrBody.length, 2000);
    assert.equal(stderrBody.startsWith("[cursor-dsh-provider] "), true);
    assert.equal(stderrBody.includes("P".repeat(2000)), false);
    const fileLine = fs.readFileSync(file, "utf8").trimEnd();
    const logged = fileLine.slice(fileLine.indexOf(" ") + 1);
    assert.match(fileLine, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z /);
    assert.equal(logged, stderrBody);
  });
});

test("debug log: truncation does not split an emoji across the 2000-character boundary", async () => {
  await withCursorDebug("1", async (file) => {
    const emoji = "😀";
    assert.equal(emoji.length, 2);
    const prefix = "[cursor-dsh-provider] ";
    const line = `${"a".repeat(2000 - prefix.length - 1)}${emoji}${"z".repeat(40)}`;
    assert.equal((prefix + line).charCodeAt(1999), emoji.charCodeAt(0));
    assert.equal((prefix + line).charCodeAt(2000), emoji.charCodeAt(1));
    const stderr = captureStderr(() => writeDebugLine(line));
    const text = fs.readFileSync(file, "utf8");
    assert.equal(text.includes("\uFFFD"), false);
    assert.equal(stderr.join("").includes("\uFFFD"), false);
  });
});

test("debug log: relative path or ~ uses the hooked default root and warns once per value", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-dsh-root-"));
  const prevDebug = process.env.DSH_CURSOR_DEBUG;
  const prevFile = process.env.DSH_CURSOR_DEBUG_FILE;
  setProviderRootForTests(root);
  fs.chmodSync(root, 0o755);
  process.env.DSH_CURSOR_DEBUG = "1";
  try {
    process.env.DSH_CURSOR_DEBUG_FILE = "relative/debug.log";
    const first = captureStderr(() => {
      writeDebugLine("from-relative");
      writeDebugLine("from-relative-again");
    });
    process.env.DSH_CURSOR_DEBUG_FILE = "~/cursor-dsh-debug.log";
    const second = captureStderr(() => {
      writeDebugLine("from-tilde");
      writeDebugLine("from-tilde-again");
    });
    const text = fs.readFileSync(path.join(root, "debug.log"), "utf8");
    assert.match(text, /from-relative/);
    assert.match(text, /from-relative-again/);
    assert.match(text, /from-tilde/);
    assert.match(text, /from-tilde-again/);
    assert.equal(text.split("is not an absolute path").length - 1, 2);
    assert.equal(fs.existsSync(path.join(process.cwd(), "relative", "debug.log")), false);
    assert.equal(fs.existsSync(path.join(process.cwd(), "~")), false);
    const warnings = [...first, ...second].filter((line) => line.includes("is not an absolute path"));
    assert.equal(warnings.length, 2);
    assert.match(warnings[0] ?? "", /relative\/debug\.log/);
    assert.match(warnings[1] ?? "", /~\/cursor-dsh-debug\.log/);
    assert.equal(mode(root), 0o700);
    assert.equal(mode(path.join(root, "debug.log")), 0o600);
  } finally {
    setProviderRootForTests(undefined);
    if (prevDebug === undefined) delete process.env.DSH_CURSOR_DEBUG;
    else process.env.DSH_CURSOR_DEBUG = prevDebug;
    if (prevFile === undefined) delete process.env.DSH_CURSOR_DEBUG_FILE;
    else process.env.DSH_CURSOR_DEBUG_FILE = prevFile;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("debug log: rotates at the test-hook threshold and replaces debug.log.1", async () => {
  await withCursorDebug("1", async (file) => {
    setDebugLogRotateBytesForTests(50);
    fs.writeFileSync(`${file}.1`, "stale-rotated\n");
    writeDebugLine(`first-marker-${"a".repeat(80)}`);
    writeDebugLine("second-marker");
    const rotated = fs.readFileSync(`${file}.1`, "utf8");
    const current = fs.readFileSync(file, "utf8");
    assert.equal(rotated.includes("stale-rotated"), false);
    assert.match(rotated, /first-marker/);
    assert.equal(rotated.includes("second-marker"), false);
    assert.match(current, /second-marker/);
    assert.equal(current.includes("first-marker"), false);
  });
});

test("debug log: does not rename again when another process already rotated the file", async () => {
  await withCursorDebug("1", async (file) => {
    setDebugLogRotateBytesForTests(50);
    writeDebugLine(`first-marker-${"b".repeat(80)}`);
    const original = fs.readFileSync(file);
    fs.renameSync(file, `${file}.1`);
    fs.writeFileSync(file, "SMALL\n");
    writeDebugLine("after-other-process");
    assert.deepEqual(fs.readFileSync(`${file}.1`), original);
    const current = fs.readFileSync(file, "utf8");
    assert.match(current, /^SMALL\n/);
    assert.match(current, /after-other-process/);
    assert.equal(current.includes("first-marker"), false);
  });
});

test("debug log: ENOENT while rotating resets the counter and keeps writing", async () => {
  await withCursorDebug("1", async (file) => {
    setDebugLogRotateBytesForTests(500);
    const stderr = captureStderr(() => {
      writeDebugLine(`first-marker-${"c".repeat(600)}`);
      fs.rmSync(file);
      writeDebugLine("after-enoent");
      writeDebugLine("still-writing");
    });
    const text = fs.readFileSync(file, "utf8");
    assert.match(text, /after-enoent/);
    assert.match(text, /still-writing/);
    assert.equal(stderr.some((line) => line.includes("debug log file disabled:")), false);
  });
});
