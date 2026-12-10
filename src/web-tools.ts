/**
 * Cursor built-in webSearch/webFetch vs DSH `web_search` / `web_fetch`.
 *
 * `DSH_CURSOR_WEB_TOOLS` is read once at module load (`off`/`0`/`false`/`no` disables).
 * Auxiliary model calls (`purpose` set) never get web tools, filtering, or web TOOLS_NOTE.
 * Tests reset via `resetWebToolsModuleStateForTests()`.
 */
import { writeDebugLine } from "./debug-log.ts";

const HOST_WEB_TOOL_NAMES = new Set(["web_search", "web_fetch"]);
const WEB_TOOLS_OFF = new Set(["0", "false", "off", "no"]);

let webToolsEnabledFlag = isWebToolsOnFromEnv(process.env.DSH_CURSOR_WEB_TOOLS);
let webToolsModeLogged = false;

function isWebToolsOnFromEnv(raw: string | undefined): boolean {
  const normalized = (raw ?? "").trim().toLowerCase();
  return !WEB_TOOLS_OFF.has(normalized);
}

export function cursorWebToolsEnabled(): boolean {
  return webToolsEnabledFlag;
}

/** True when this turn uses Cursor webSearch/webFetch (not auxiliary/purpose calls). */
export function cursorWebToolsActiveForTurn(purpose: unknown): boolean {
  return cursorWebToolsEnabled() && !(typeof purpose === "string" && purpose.length > 0);
}

/** Test hook: simulate a new process (re-read env flag). */
export function resetWebToolsModuleStateForTests(): void {
  webToolsEnabledFlag = isWebToolsOnFromEnv(process.env.DSH_CURSOR_WEB_TOOLS);
  webToolsModeLogged = false;
}

/** Lazy debug line once per process (first agent open); never logs the env value itself. */
export function logWebToolsModeOnceForDebug(): void {
  if (webToolsModeLogged || !process.env.DSH_CURSOR_DEBUG) return;
  webToolsModeLogged = true;
  writeDebugLine(`cursor web tools mode=${cursorWebToolsEnabled() ? "on" : "off"}`);
}

export function filterHostWebTools(tools: any[], purpose?: unknown): any[] {
  if (!cursorWebToolsActiveForTurn(purpose)) return tools;
  return tools.filter((t) => !HOST_WEB_TOOL_NAMES.has(t?.name));
}

export type AgentBuiltinTool = "mcp" | "webSearch" | "webFetch";

/** Builtin tools passed to Agent.create / Agent.resume (not DSH custom tools). */
export function agentBuiltinTools(purpose?: unknown): AgentBuiltinTool[] {
  if (!cursorWebToolsActiveForTurn(purpose)) return ["mcp"];
  return ["mcp", "webSearch", "webFetch"];
}
