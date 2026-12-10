/**
 * Child-process canary: importing web-tools must not emit the lazy mode line (L4).
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function runWebToolsImportChild(logPath: string): Promise<{ code: number | null; stderr: string }> {
  const childSource = [
    "process.env.DSH_CURSOR_DEBUG = '1';",
    `process.env.DSH_CURSOR_DEBUG_FILE = ${JSON.stringify(logPath)};`,
    "await import('./src/web-tools.ts');",
  ].join("\n");
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.DSH_CURSOR_DEBUG;
    delete env.DSH_CURSOR_DEBUG_FILE;
    env.DSH_CURSOR_DEBUG = "1";
    env.DSH_CURSOR_DEBUG_FILE = logPath;
    const proc = spawn(
      process.execPath,
      ["--experimental-strip-types", "--input-type=module", "-e", childSource],
      { cwd: repoRoot, env, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stderr = "";
    proc.stderr?.on("data", (c) => (stderr += String(c)));
    proc.on("error", reject);
    proc.on("close", (code) => resolve({ code, stderr }));
  });
}

test("web tools debug: mode line not written at module import", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-web-tools-import-"));
  const logPath = path.join(dir, "debug.log");
  try {
    const { code, stderr } = await runWebToolsImportChild(logPath);
    assert.equal(code, 0, stderr);
    const fileText = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8") : "";
    const combined = `${fileText}\n${stderr}`;
    assert.doesNotMatch(combined, /cursor web tools mode=/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
