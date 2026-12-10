/**
 * Catalog cache: a replaced API key must refetch, and a rejected key must leave a reason
 * for the plugin page instead of an unexplained fallback.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { CursorAdapter } from "../src/adapter.ts";

function statusError(message: string, status: number): Error {
  const err = new Error(message) as Error & { status: number };
  err.status = status;
  return err;
}

function makeAdapter(opts: {
  apiKey: () => string | undefined;
  fetchModels: (apiKey: string) => Promise<Array<{ id: string; displayName: string }>>;
}): CursorAdapter {
  return new CursorAdapter({
    createAgent: async () => ({}),
    listModels: (request) => opts.fetchModels(request.apiKey),
    resolveApiKey: async () => opts.apiKey(),
    cwdFor: () => "/work",
    getEnabledModels: () => [],
  });
}

test("catalog cache is reused for the same key and refetched when the key is replaced", async () => {
  let key = "key-a";
  let calls = 0;
  const adapter = makeAdapter({
    apiKey: () => key,
    fetchModels: async (apiKey) => {
      calls += 1;
      return apiKey === "key-a"
        ? [{ id: "a", displayName: "A" }]
        : [{ id: "b", displayName: "B" }];
    },
  });

  assert.deepEqual((await adapter.listModels("cursor")).map((m) => m.id), ["a"]);
  assert.deepEqual((await adapter.listModels("cursor")).map((m) => m.id), ["a"]);
  assert.equal(calls, 1);

  key = "key-b";
  assert.deepEqual((await adapter.listModels("cursor")).map((m) => m.id), ["b"]);
  assert.equal(calls, 2);
});

test("failed fetch keeps the fallback, exposes the reason, and clears it after a working key", async () => {
  let key = "bad";
  const adapter = makeAdapter({
    apiKey: () => key,
    fetchModels: async (apiKey) => {
      if (apiKey === "bad") throw statusError("Invalid User API Key", 401);
      return [{ id: "composer", displayName: "Composer 2.5" }];
    },
  });

  assert.deepEqual((await adapter.listModels("cursor")).map((m) => m.id), ["default"]);
  assert.equal(adapter.catalogError(), "Invalid User API Key (HTTP 401)");

  key = "good";
  assert.deepEqual((await adapter.listModels("cursor")).map((m) => m.id), ["composer"]);
  assert.equal(adapter.catalogError(), undefined);
});

test("catalog failure reason never contains the key", async () => {
  const secret = "crsr_secret_value";
  const adapter = makeAdapter({
    apiKey: () => secret,
    fetchModels: async () => {
      throw statusError(`Invalid User API Key ${secret}`, 401);
    },
  });
  await adapter.listModels("cursor");
  const reason = adapter.catalogError() ?? "";
  assert.ok(reason.includes("Invalid User API Key"));
  assert.ok(!reason.includes(secret));
});
