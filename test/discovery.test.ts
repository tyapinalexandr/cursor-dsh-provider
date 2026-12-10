import { test } from "node:test";
import assert from "node:assert/strict";

import { Context } from "@deepseek-ai/cordis";
import LlmRuntime from "@deepseek-ai/dsh-llm";

import { CursorAdapter } from "../src/adapter.ts";
import { modelDiscoveryExtras, PROVIDER_ID } from "../src/models.ts";

const SETTINGS_NS = "cursor-dsh-provider";
const v = (...values: string[]) => values.map((value) => ({ value }));
const catalog = [
  { id: "m", displayName: "M" },
  {
    id: "claude",
    displayName: "Claude",
    parameters: [
      { id: "fast", values: v("true", "false") },
      { id: "context", values: v("200k", "1m") },
    ],
  },
];

test("llm.registerModelDiscovery serves unfiltered catalog while listModels respects the allowlist", async () => {
  const ctx = new Context();
  await ctx.plugin(LlmRuntime as any);

  const adapter = new CursorAdapter({
    createAgent: async () => ({}),
    listModels: async () => catalog,
    resolveApiKey: async () => "k",
    cwdFor: () => "/work",
    getEnabledModels: () => ["m"],
  });

  ctx.llm.registerModelDiscovery(
    SETTINGS_NS,
    (async (request: { provider?: string }) => {
      if (request.provider !== PROVIDER_ID) return [];
      const models = await adapter.listSourceModels();
      return models.map((m) => {
        const extra = modelDiscoveryExtras(m);
        const inputModalities: string[] = [];
        if (extra.hasFast) inputModalities.push("cursor/fast");
        if (extra.contextTiers.length > 1) inputModalities.push(`cursor/context-tiers:${extra.contextTiers.join(",")}`);
        return {
          id: m.id,
          name: m.displayName ?? m.id,
          ...(inputModalities.length ? { inputModalities: inputModalities as any } : {}),
        };
      });
    }) as any,
  );
  ctx.llm.registerAdapter([PROVIDER_ID], adapter);

  const discovered = await ctx.llm.discoverModels(SETTINGS_NS, { provider: PROVIDER_ID });
  assert.deepEqual(
    discovered.map((m) => m.id),
    ["m", "claude"],
    "discovery must expose the full source catalog for the plugin page",
  );
  const claudeMods = (discovered.find((m) => m.id === "claude")?.inputModalities ?? []) as string[];
  assert.ok(claudeMods.includes("cursor/fast"));
  assert.ok(claudeMods.some((tag) => tag === "cursor/context-tiers:200k,1m"));
  const plainMods = discovered.find((m) => m.id === "m")?.inputModalities;
  assert.equal(plainMods, undefined);

  const listed = await ctx.llm.listModels(PROVIDER_ID);
  assert.deepEqual(
    listed.map((m) => m.id),
    ["m"],
    "listModels must still filter the Desktop catalog",
  );
});
