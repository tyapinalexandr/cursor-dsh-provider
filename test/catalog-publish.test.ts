/**
 * Node-published ephemeral catalog through volatile Config fields.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createVolatile, isVolatile } from "@deepseek-ai/cosmokit";

import {
  catalogRowsFromModels,
  formCatalogSnapshotValue,
  liveCatalogVolatileRefs,
  publishLiveCatalogIfChanged,
  publishLiveCatalogState,
  type PublishedCatalogRow,
} from "../src/catalog-publish.ts";
import { Config, PLUGIN_FORM_ENTRY_ID } from "../src/index.ts";
import { FALLBACK_MODELS } from "../src/models.ts";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const v = (...values: string[]) => values.map((value) => ({ value }));

const LIVE_MODELS = [
  {
    id: "composer",
    displayName: "Composer 2.5",
    parameters: [{ id: "fast", values: v("true", "false") }],
  },
  { id: "grok", displayName: "Grok 4.7" },
] as const;

function makeFormHarness(configRoot: unknown) {
  const listeners: Array<() => void> = [];
  return {
    getSnapshot: () => ({
      status: "ready" as const,
      writable: true,
      revision: 1,
      secrets: [] as unknown[],
      value: formCatalogSnapshotValue(configRoot),
    }),
    subscribe(cb: () => void) {
      listeners.push(cb);
      cb();
      return () => {};
    },
    notify() {
      for (const cb of listeners) cb();
    },
    listeners,
  };
}

test("catalogRowsFromModels keeps non-secret fields only", () => {
  const rows = catalogRowsFromModels([
    {
      id: "claude",
      displayName: "Claude",
      parameters: [
        { id: "context", values: v("200k", "1m") },
        { id: "fast", values: v("true", "false") },
      ],
    },
  ]);
  assert.deepEqual(rows, [{ id: "claude", name: "Claude", contextTiers: ["200k", "1m"], hasFast: true }]);
});

test("publishLiveCatalogState updates volatile refs read by the plugin-page snapshot", () => {
  const parsed = Config({
    apiKeyEnv: "CURSOR_API_KEY",
    enabledModels: [],
    context: "max",
  }) as ReturnType<typeof Config>;
  assert.ok(isVolatile(parsed.liveCatalog));
  assert.ok(isVolatile(parsed.liveCatalogStatus));
  publishLiveCatalogState(parsed, FALLBACK_MODELS, "ready");
  assert.deepEqual(parsed.liveCatalog!.get(), [{ id: "default", name: "Cursor Default" }]);
  assert.equal(parsed.liveCatalogStatus!.get(), "ready");
  assert.deepEqual(formCatalogSnapshotValue(parsed), {
    liveCatalog: [{ id: "default", name: "Cursor Default" }],
    liveCatalogStatus: "ready",
  });
});

test("picker cache live → page does not stay in loading via getSnapshot / subscribe", () => {
  const parsed = Config({
    apiKeyEnv: "CURSOR_API_KEY",
    enabledModels: [],
    context: "max",
  }) as ReturnType<typeof Config>;
  const stableRef = createVolatile({ marker: "fiber-effective" });
  const effectiveConfig = {
    marker: stableRef,
    ...parsed,
  };
  assert.equal(liveCatalogVolatileRefs(effectiveConfig).liveCatalog, parsed.liveCatalog);
  const form = makeFormHarness(effectiveConfig);
  assert.equal(form.getSnapshot().value.liveCatalogStatus, "loading");
  publishLiveCatalogState(effectiveConfig, LIVE_MODELS as any, "ready");
  form.notify();
  const snap = form.getSnapshot();
  assert.equal(snap.value.liveCatalogStatus, "ready");
  assert.deepEqual(
    (snap.value.liveCatalog as PublishedCatalogRow[]).map((row) => row.id),
    ["composer", "grok"],
  );
});

test("catalog error reason is published to the form and cleared by the next success", () => {
  const parsed = Config({
    apiKeyEnv: "CURSOR_API_KEY",
    enabledModels: [],
    context: "max",
  }) as ReturnType<typeof Config>;
  publishLiveCatalogState(parsed, FALLBACK_MODELS, "error", "Invalid User API Key (HTTP 401)");
  assert.equal(parsed.liveCatalogStatus!.get(), "error");
  assert.equal(parsed.liveCatalogError!.get(), "Invalid User API Key (HTTP 401)");
  assert.equal(formCatalogSnapshotValue(parsed).liveCatalogError, "Invalid User API Key (HTTP 401)");

  publishLiveCatalogState(parsed, FALLBACK_MODELS, "loading");
  assert.equal(parsed.liveCatalogStatus!.get(), "loading");
  assert.equal(parsed.liveCatalogError!.get(), "");

  publishLiveCatalogState(parsed, LIVE_MODELS as any, "ready");
  assert.equal(formCatalogSnapshotValue(parsed).liveCatalogError, undefined);
});

test("published catalog rows never include secret-shaped keys", () => {
  const poisoned = [{ id: "default", displayName: "Cursor Default", apiKey: "must-not-leak" }] as any[];
  const rows = catalogRowsFromModels(poisoned);
  assert.deepEqual(rows, [{ id: "default", name: "Cursor Default" } satisfies PublishedCatalogRow]);
});

test("republishing the same ready catalog does not write or notify", () => {
  const parsed = Config({
    apiKeyEnv: "CURSOR_API_KEY",
    enabledModels: [],
    context: "max",
  }) as ReturnType<typeof Config>;
  const models = LIVE_MODELS as any;
  let emits = 0;
  assert.equal(
    publishLiveCatalogIfChanged(parsed, models, "ready", "", () => {
      emits += 1;
    }),
    true,
  );
  const frozenCatalog = parsed.liveCatalog!.get();
  assert.equal(
    publishLiveCatalogIfChanged(parsed, models, "ready", "", () => {
      emits += 1;
    }),
    false,
  );
  assert.equal(emits, 1);
  assert.equal(parsed.liveCatalog!.get(), frozenCatalog);
  assert.equal(publishLiveCatalogState(parsed, models, "ready"), false);
});

test("settings/configForms namespace is the profile row id llm-cursor, not the plugin package name", () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const patch = fs.readFileSync(path.join(testDir, "..", "cordis.patch.yml"), "utf8");
  assert.match(patch, /^\s*-\s*id:\s*llm-cursor\s*$/m);
  assert.match(patch, /name:\s*cursor-dsh-provider/);
  assert.equal(PLUGIN_FORM_ENTRY_ID, "llm-cursor");
  assert.notEqual(PLUGIN_FORM_ENTRY_ID, "cursor-dsh-provider");
});
