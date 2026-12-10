/**
 * Storage and export expectations for the volatile plugin apiKey field.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { isVolatile } from "@deepseek-ai/cosmokit";

import { Config } from "../src/index.ts";
import { redactSecrets } from "../src/secret-redact.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const patchPath = path.join(__dirname, "..", "cordis.patch.yml");

test("enabledModels and modelOptions are volatile for form.mutate writes", () => {
	const parsed = Config({
		apiKeyEnv: "CURSOR_API_KEY",
		enabledModels: ["claude"],
		modelOptions: { claude: { fast: true } },
		context: "max",
	}) as ReturnType<typeof Config>;
	assert.ok(isVolatile(parsed.enabledModels));
	assert.ok(isVolatile(parsed.modelOptions));
});

test("cordis.patch.yml names apiKeyEnv only; no apiKey value in the bundle patch", () => {
	const text = fs.readFileSync(patchPath, "utf8");
	assert.match(text, /apiKeyEnv:\s*CURSOR_API_KEY/);
	assert.doesNotMatch(text, /^\s*apiKey:/m);
	assert.doesNotMatch(text, /CURSOR_API_KEY:\s*['"]?[A-Za-z0-9_-]{8,}/);
	assert.doesNotMatch(text, /^\s*liveCatalog:/m);
	assert.doesNotMatch(text, /^\s*liveCatalogStatus:/m);
});

test("export-style redaction: apiKey secret value is omitted; presence markers only", () => {
	const sample = { apiKey: "sample-value", apiKeyEnv: "CURSOR_API_KEY", context: "min" };
	const redacted = redactSecrets(Config as never, sample);
	assert.equal(typeof redacted.value, "object");
	const value = redacted.value as Record<string, unknown>;
	assert.ok(!Object.hasOwn(value, "apiKey"));
	assert.equal(value.apiKeyEnv, "CURSOR_API_KEY");
	assert.equal(value.context, "min");
	const slot = redacted.secrets.find((entry) => entry.path.length === 1 && entry.path[0] === "apiKey");
	assert.ok(slot);
	assert.equal(slot.set, true);
	assert.equal(redacted.secrets.some((entry) => entry.path.join(".") === "apiKeyEnv"), false);
});

test("unset apiKey: redacted export lists apiKey slot without set", () => {
	const redacted = redactSecrets(Config as never, { apiKeyEnv: "CURSOR_API_KEY", context: "min" });
	const slot = redacted.secrets.find((entry) => entry.path[0] === "apiKey");
	assert.ok(slot);
	assert.equal(slot.set, false);
});
