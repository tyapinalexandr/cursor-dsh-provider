/**
 * Keeps debug output in a temp file. Restores both env vars in `finally`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export async function withCursorDebug<T>(debug: string | undefined, fn: (file: string) => Promise<T>): Promise<T> {
  const prevDebug = process.env.DSH_CURSOR_DEBUG;
  const prevFile = process.env.DSH_CURSOR_DEBUG_FILE;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-dsh-debug-"));
  const file = path.join(dir, "debug.log");
  process.env.DSH_CURSOR_DEBUG_FILE = file;
  if (debug === undefined) delete process.env.DSH_CURSOR_DEBUG;
  else process.env.DSH_CURSOR_DEBUG = debug;
  try {
    return await fn(file);
  } finally {
    if (prevDebug === undefined) delete process.env.DSH_CURSOR_DEBUG;
    else process.env.DSH_CURSOR_DEBUG = prevDebug;
    if (prevFile === undefined) delete process.env.DSH_CURSOR_DEBUG_FILE;
    else process.env.DSH_CURSOR_DEBUG_FILE = prevFile;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
