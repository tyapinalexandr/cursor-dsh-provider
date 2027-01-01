/**
 * Map Cursor overflow wording onto DSH's canonical context-overflow code.
 *
 * DSH and DS Bot recover by routing on `CONTEXT_WINDOW_EXCEEDED`, never on provider text.
 * Cursor reports a full window as a generic run error ("Conversation Too Long..."), so the
 * adapter has to classify that text before the finish chunk is emitted.
 */
import { isContextWindowExceededError } from "@deepseek-ai/dsh-llm";

export const CONTEXT_WINDOW_EXCEEDED = "CONTEXT_WINDOW_EXCEEDED";
const CURSOR_RUN_FAILED = "CURSOR_RUN_FAILED";
const ABORTED = "ABORTED";

const CURSOR_OVERFLOW_PATTERNS = [
  /\bconversation too long\b/i,
  /\bno longer fits in (?:the )?model(?:'s)? context window\b/i,
];

/** True when Cursor (or DSH's own helper) says the request no longer fits the model window. */
export function isCursorContextOverflow(message: string | undefined): boolean {
  const text = String(message ?? "").trim();
  if (text === "") return false;
  if (isContextWindowExceededError(text)) return true;
  return CURSOR_OVERFLOW_PATTERNS.some((pattern) => pattern.test(text));
}

/**
 * Failure code for a finished Cursor call.
 * Explicit non-generic codes (missing key, rate limit) stay as they are.
 */
export function cursorFailureCode(
  reason: "error" | "aborted",
  message: string | undefined,
  code?: string,
): string {
  if (reason === "aborted") return code ?? ABORTED;
  if (code !== undefined && code !== CURSOR_RUN_FAILED) return code;
  if (isCursorContextOverflow(message)) return CONTEXT_WINDOW_EXCEEDED;
  return code ?? CURSOR_RUN_FAILED;
}
