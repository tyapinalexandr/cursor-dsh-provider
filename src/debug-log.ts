/**
 * Debug lines for `DSH_CURSOR_DEBUG`.
 *
 * Stderr keeps the existing `[cursor-dsh-provider] …` line. The same text is appended to a
 * file with an ISO-8601 timestamp in front. Both the flag and `process.stderr.write` are
 * read on every call (tests toggle the flag and replace stderr). Filesystem failures are
 * swallowed: one stderr warning, then file writes stay off for the rest of the process.
 * The turn must not fail because the log could not be written.
 *
 * `providerRoot()` is the shared `~/.cursor-dsh-provider` directory (session persistence
 * will use it later).
 *
 * POSIX mode bits are ignored on Windows; the user profile ACL is the boundary.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const STDERR_PREFIX = "[cursor-dsh-provider] ";
const MAX_LINE_CHARS = 2000;
const ROTATE_BYTES = 5 * 1024 * 1024;

interface FileState {
  bytes: number;
  sized: boolean;
  chmodded: boolean;
}

let rootForTests: string | undefined;
let rotateBytesForTests: number | undefined;
let fileWritesDisabled = false;
let fsErrorReported = false;
let defaultDirChmodded = false;
let usedRealRoot = false;
const ignoredValues = new Set<string>();
const files = new Map<string, FileState>();

/** `~/.cursor-dsh-provider`. One root for the debug log and, later, session persistence. */
export function providerRoot(): string {
  if (rootForTests !== undefined) return rootForTests;
  return path.join(os.homedir(), ".cursor-dsh-provider");
}

/** Test hook. `undefined` restores `os.homedir()/.cursor-dsh-provider`. */
export function setProviderRootForTests(root: string | undefined): void {
  rootForTests = root;
}

/** Test hook. `undefined` restores the 5 MiB rotation threshold. Not a mutable constant. */
export function setDebugLogRotateBytesForTests(bytes: number | undefined): void {
  rotateBytesForTests = bytes;
}

/** Test hook. Clears per-process file state so cases do not leak. Does not clear the real-root guard. */
export function resetDebugLogForTests(): void {
  rootForTests = undefined;
  rotateBytesForTests = undefined;
  fileWritesDisabled = false;
  fsErrorReported = false;
  defaultDirChmodded = false;
  ignoredValues.clear();
  files.clear();
}

/** True if a debug write resolved the default log without `setProviderRootForTests`. */
export function debugLogUsedRealRoot(): boolean {
  return usedRealRoot;
}

export function writeDebugLine(line: string): void {
  if (!process.env.DSH_CURSOR_DEBUG) return;
  const body = clip(`${STDERR_PREFIX}${line}`);
  process.stderr.write(`${body}\n`);
  if (fileWritesDisabled) return;
  try {
    const target = resolveTarget();
    if (target.ignoredValue !== undefined) warnIgnoredPath(target.ignoredValue, target.file);
    if (fileWritesDisabled) return;
    appendBody(target.file, body, target.defaultDir);
  } catch (err) {
    noteFsFailure(err);
  }
}

function clip(text: string): string {
  if (text.length <= MAX_LINE_CHARS) return text;
  let end = MAX_LINE_CHARS;
  const tail = text.charCodeAt(end - 1);
  const next = text.charCodeAt(end);
  if (tail >= 0xd800 && tail <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end -= 1;
  return text.slice(0, end);
}

function rotateLimit(): number {
  return rotateBytesForTests ?? ROTATE_BYTES;
}

function acceptedDebugPath(value: string): boolean {
  if (value.startsWith("~")) return false;
  return path.isAbsolute(value);
}

function resolveTarget(): { file: string; defaultDir: boolean; ignoredValue?: string } {
  const configured = process.env.DSH_CURSOR_DEBUG_FILE;
  if (configured && acceptedDebugPath(configured)) return { file: configured, defaultDir: false };
  if (rootForTests === undefined) usedRealRoot = true;
  return {
    file: path.join(providerRoot(), "debug.log"),
    defaultDir: true,
    ignoredValue: configured ? configured : undefined,
  };
}

function warnIgnoredPath(value: string, file: string): void {
  if (ignoredValues.has(value)) return;
  ignoredValues.add(value);
  const body = clip(
    `${STDERR_PREFIX}DSH_CURSOR_DEBUG_FILE=${JSON.stringify(value)} is not an absolute path; ~ is not expanded; writing to the default debug log`,
  );
  process.stderr.write(`${body}\n`);
  appendBody(file, body, true);
}

function appendBody(file: string, body: string, defaultDir: boolean): void {
  const dir = defaultDir ? providerRoot() : path.dirname(file);
  ensureLogDir(dir);
  const state = stateFor(file);
  ensureSized(file, state);
  maybeRotate(file, state);
  const stamped = `${new Date().toISOString()} ${body}\n`;
  fs.appendFileSync(file, stamped, { mode: 0o600 });
  state.bytes += Buffer.byteLength(stamped);
  if (!state.chmodded) {
    fs.chmodSync(file, 0o600);
    state.chmodded = true;
  }
  if (defaultDir && !defaultDirChmodded) {
    fs.chmodSync(dir, 0o700);
    defaultDirChmodded = true;
  }
}

function ensureLogDir(dir: string): void {
  try {
    // Exists as a directory, or as a file (append then fails with ENOTDIR instead of mkdir's EEXIST).
    fs.statSync(dir);
    return;
  } catch (err) {
    if (errorCode(err) !== "ENOENT") throw err;
  }
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function stateFor(file: string): FileState {
  let state = files.get(file);
  if (!state) {
    state = { bytes: 0, sized: false, chmodded: false };
    files.set(file, state);
  }
  return state;
}

function ensureSized(file: string, state: FileState): void {
  if (state.sized) return;
  state.sized = true;
  try {
    state.bytes = fs.statSync(file).size;
  } catch (err) {
    if (errorCode(err) === "ENOENT") {
      state.bytes = 0;
      return;
    }
    throw err;
  }
}

function maybeRotate(file: string, state: FileState): void {
  if (state.bytes < rotateLimit()) return;
  let real: number;
  try {
    real = fs.statSync(file).size;
  } catch (err) {
    if (errorCode(err) === "ENOENT") {
      state.bytes = 0;
      return;
    }
    throw err;
  }
  if (real < rotateLimit()) {
    state.bytes = real;
    return;
  }
  try {
    fs.renameSync(file, `${file}.1`);
  } catch (err) {
    if (errorCode(err) === "ENOENT") {
      state.bytes = 0;
      return;
    }
    throw err;
  }
  state.bytes = 0;
}

function noteFsFailure(err: unknown): void {
  fileWritesDisabled = true;
  if (fsErrorReported) return;
  fsErrorReported = true;
  const code = errorCode(err) ?? "unknown";
  try {
    process.stderr.write(`${STDERR_PREFIX}debug log file disabled: ${code}\n`);
  } catch {
    // The turn still finishes when stderr itself cannot be written.
  }
}

function errorCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string") return code;
  }
  return undefined;
}
