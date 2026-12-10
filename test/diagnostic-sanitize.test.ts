import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";

import {
  compactHtmlErrorBody,
  sanitizeDiagnosticMessage,
  sanitizeErrorCauseChain,
} from "../src/diagnostic-sanitize.ts";

test("sanitizeDiagnosticMessage masks apiKey without sk- prefix", () => {
  const key = "my-plain-cursor-key-99";
  const out = sanitizeDiagnosticMessage(`auth failed: ${key}`, { apiKey: key, home: os.homedir(), cwd: process.cwd() });
  assert.equal(out, "auth failed: [REDACTED]");
});

test("sanitizeDiagnosticMessage: nginx 502 HTML page", () => {
  const html =
    '[unknown] <html> <head><title>502 Bad Gateway</title></head><body><center><h1>502 Bad Gateway</h1></center></body></html>';
  const out = sanitizeDiagnosticMessage(html);
  assert.equal(out, "[unknown] HTTP 502 html body omitted");
  assert.equal(out.includes("<html>"), false);
});

test("sanitizeDiagnosticMessage: Cloudflare-style HTML page", () => {
  const html =
    '[unknown] <!DOCTYPE html><html><head><title>api.cursor.com | 502: Bad gateway</title></head><body><div>cloudflare</div></body></html>';
  const out = sanitizeDiagnosticMessage(html);
  assert.equal(out, "[unknown] HTTP 502 html body omitted");
});

test("sanitizeDiagnosticMessage: HTML 500 page compacts but plain 503 phrase unchanged", () => {
  const html500 = "[unknown] <html><head><title>500 Internal Server Error</title></head></html>";
  assert.equal(sanitizeDiagnosticMessage(html500), "[unknown] HTTP 500 html body omitted");
  const plain = "[unavailable] upstream returned 503 Service Unavailable after 3 retries; request id abc";
  assert.equal(sanitizeDiagnosticMessage(plain), plain);
});

test("compactHtmlErrorBody: <header after prefix is not treated as HTML", () => {
  const plain = "[unknown] <header>Cache miss</header>";
  assert.equal(compactHtmlErrorBody(plain), plain);
});

test("compactHtmlErrorBody: bare <title in plain text is unchanged", () => {
  const plain = "see docs at <title section of the manual";
  assert.equal(compactHtmlErrorBody(plain), plain);
  assert.equal(sanitizeDiagnosticMessage(plain), plain);
});

test("compactHtmlErrorBody preserves leading whitespace and [code] prefix", () => {
  const html = "  [unknown] <!DOCTYPE html><html><head><title>504 Gateway Timeout</title></head></html>";
  assert.equal(compactHtmlErrorBody(html), "  [unknown] HTTP 504 html body omitted");
});

test("compactHtmlErrorBody uses status hint when title is missing", () => {
  const out = compactHtmlErrorBody("[code] <html><body>x</body></html>", 503);
  assert.equal(out, "[code] HTTP 503 html body omitted");
});

test("sanitizeDiagnosticMessage collapses multiline text", () => {
  const out = sanitizeDiagnosticMessage("line1\nline2\r\nline3");
  assert.equal(out, "line1 line2 line3");
});

test("sanitizeErrorCauseChain emits masked cause links after the top error", () => {
  const key = "nested-key";
  const err = new Error(`outer ${key}`, { cause: new Error(`inner Bearer secret-token`) });
  const chain = sanitizeErrorCauseChain(err, { apiKey: key, home: os.homedir(), cwd: process.cwd() });
  assert.equal(chain.length, 1);
  assert.match(chain[0].message ?? "", /Bearer \[REDACTED\]/);
  assert.doesNotMatch(chain[0].message ?? "", /outer/);
});

test("sanitizeErrorCauseChain returns at most three cause links", () => {
  let nested: Error = new Error("depth-4");
  nested = new Error("depth-3", { cause: nested });
  nested = new Error("depth-2", { cause: nested });
  nested = new Error("depth-1", { cause: nested });
  const top = new Error("depth-0", { cause: nested });
  const chain = sanitizeErrorCauseChain(top);
  assert.equal(chain.length, 3);
  assert.equal(chain[0].message, "depth-1");
  assert.equal(chain[1].message, "depth-2");
  assert.equal(chain[2].message, "depth-3");
});

test("sanitizeDiagnosticMessage shortens home to tilde and cwd to basename", () => {
  const home = path.join("/home", "tester");
  const cwd = path.join(home, "proj", "repo");
  const out = sanitizeDiagnosticMessage(`open ${cwd}/src/session.ts from ${home}`, { cwd, home });
  assert.match(out, /from ~/);
  assert.match(out, /open repo\/src/);
  assert.doesNotMatch(out, /\/home\/tester/);
});

test("sanitizeDiagnosticMessage masks api_key, apiKey and apikey query forms", () => {
  const out = sanitizeDiagnosticMessage("api_key=sekrit apiKey=also apikey=third key=legacy");
  assert.equal(out, "api_key=[REDACTED] apiKey=[REDACTED] apikey=[REDACTED] key=[REDACTED]");
});

test("sanitizeDiagnosticMessage masks extended URL query secrets", () => {
  const out = sanitizeDiagnosticMessage("https://x.test/?client_secret=cs&password=pw&token=tok");
  assert.match(out, /client_secret=\[REDACTED\]/);
  assert.match(out, /password=\[REDACTED\]/);
  assert.match(out, /token=\[REDACTED\]/);
  assert.doesNotMatch(out, /\bcs\b/);
  assert.doesNotMatch(out, /password=pw/);
});
