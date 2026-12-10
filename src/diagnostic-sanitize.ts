/**
 * Redact secrets and shrink paths in diagnostic strings (debug lines, harness errors).
 * Never serialise whole Error objects — pass messages through here only.
 */
import os from "node:os";
import path from "node:path";

const MESSAGE_MAX = 300;
const TITLE_HTTP_STATUS = /<title>[^<]*?\b(\d{3})\b/i;

const SK_TOKEN = /\bsk-[A-Za-z0-9_-]+/g;
const BEARER_TOKEN = /\bBearer\s+\S+/gi;
const KEY_EQ_TOKEN = /\b(?:key|api_key|apikey|apiKey)=[^\s&'"`]+/gi;
const QUERY_SECRET =
  /([?&])(token|access_token|signature|key|api_key|apiKey|client_secret|password)=([^&\s#'"]+)/gi;

export interface SanitizeDiagnosticOptions {
  apiKey?: string;
  cwd?: string;
  home?: string;
}

function basenamePath(abs: string): string {
  const base = path.basename(abs);
  return base.length ? base : abs;
}

function absPath(root: string): boolean {
  return root.startsWith("/") || /^[A-Za-z]:\\/.test(root);
}

function shortenPaths(text: string, cwd: string | undefined, home: string | undefined): string {
  let out = text;
  if (cwd && absPath(cwd)) {
    const escaped = cwd.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(escaped, "g"), basenamePath(cwd));
  }
  if (home && absPath(home)) {
    const escaped = home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(new RegExp(escaped, "g"), "~");
  }
  return out;
}

function errStatusHint(err: unknown): number | undefined {
  if (typeof err !== "object" || err === null || !("status" in err)) return undefined;
  const status = (err as { status?: unknown }).status;
  return typeof status === "number" && Number.isFinite(status) ? status : undefined;
}

function splitSdkErrorPrefix(text: string): { leading: string; codePrefix: string; body: string } {
  const leading = text.match(/^\s*/)?.[0] ?? "";
  const rest = text.slice(leading.length);
  const codeMatch = /^(\[[^\]]+\])\s*/.exec(rest);
  if (codeMatch) {
    return { leading, codePrefix: `${codeMatch[1]} `, body: rest.slice(codeMatch[0].length) };
  }
  return { leading, codePrefix: "", body: rest };
}

function tagOpenStartsBody(lower: string, tag: string): boolean {
  if (!lower.startsWith(tag)) return false;
  const next = lower.charAt(tag.length);
  return next === "" || next === ">" || /\s/.test(next);
}

function looksLikeHtmlErrorPage(text: string): boolean {
  const { body } = splitSdkErrorPrefix(text);
  const lower = body.toLowerCase();
  if (tagOpenStartsBody(lower, "<html") || lower.startsWith("<!doctype") || tagOpenStartsBody(lower, "<head"))
    return true;
  if (/<html\b/i.test(body) && /<title>[\s\S]*?<\/title>/i.test(body)) return true;
  return false;
}

function statusFromHtmlText(text: string, hint?: number): string {
  if (hint !== undefined && Number.isFinite(hint)) return String(hint);
  const title = TITLE_HTTP_STATUS.exec(text);
  if (title) return title[1];
  return "gateway";
}

/**
 * When `text` looks like an HTML error page, keep an SDK-style `[code]` prefix and replace
 * the body with `HTTP <status> html body omitted`. Plain text is unchanged.
 */
export function compactHtmlErrorBody(text: string, statusHint?: number): string {
  if (!text || !looksLikeHtmlErrorPage(text)) return text;
  const { leading, codePrefix, body } = splitSdkErrorPrefix(text);
  const status = statusFromHtmlText(body, statusHint);
  return `${leading}${codePrefix}HTTP ${status} html body omitted`;
}

/** User-visible finish text: HTML compaction only (debug logs use {@link sanitizeDiagnosticMessage}). */
export function compactFinishErrorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : err !== undefined && err !== null ? String(err) : "";
  return compactHtmlErrorBody(raw, errStatusHint(err));
}

/** Single-line diagnostic text with secrets and long paths masked. */
export function sanitizeDiagnosticMessage(text: string, options: SanitizeDiagnosticOptions = {}): string {
  if (!text) return "";
  const home = options.home ?? os.homedir();
  const cwd = options.cwd ?? process.cwd();
  let out = compactHtmlErrorBody(text);
  const apiKey = options.apiKey;
  if (apiKey && apiKey.length > 0) out = out.split(apiKey).join("[REDACTED]");
  out = out.replace(QUERY_SECRET, "$1$2=[REDACTED]");
  out = out.replace(SK_TOKEN, "sk-[REDACTED]");
  out = out.replace(BEARER_TOKEN, "Bearer [REDACTED]");
  out = out.replace(KEY_EQ_TOKEN, (m) => {
    const eq = m.indexOf("=");
    return eq >= 0 ? `${m.slice(0, eq + 1)}[REDACTED]` : "[REDACTED]";
  });
  out = shortenPaths(out, cwd, home);
  out = out.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  if (out.length > MESSAGE_MAX) out = out.slice(0, MESSAGE_MAX);
  return out;
}

export interface SanitizedCauseLink {
  name?: string;
  code?: string;
  message?: string;
}

function errCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null || !("code" in err)) return undefined;
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function errName(err: unknown): string | undefined {
  if (err instanceof Error) return err.name;
  return undefined;
}

function errMessage(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  if (err === undefined || err === null) return "";
  return String(err);
}

/** Up to `depth` cause links after `err` (i.e. `err.cause`, not `err` itself). */
export function sanitizeErrorCauseChain(
  err: unknown,
  options: SanitizeDiagnosticOptions = {},
  depth = 3,
): SanitizedCauseLink[] {
  const chain: SanitizedCauseLink[] = [];
  let current: unknown =
    typeof err === "object" && err !== null && "cause" in err ? (err as { cause?: unknown }).cause : undefined;
  for (let i = 0; i < depth && current !== undefined && current !== null; i++) {
    const link: SanitizedCauseLink = {};
    const name = errName(current);
    const code = errCode(current);
    const message = sanitizeDiagnosticMessage(errMessage(current), options);
    if (name) link.name = name;
    if (code) link.code = code;
    if (message) link.message = message;
    if (Object.keys(link).length) chain.push(link);
    if (typeof current !== "object" || current === null || !("cause" in current)) break;
    current = (current as { cause?: unknown }).cause;
  }
  return chain;
}
