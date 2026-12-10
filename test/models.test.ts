import { test } from "node:test";
import assert from "node:assert/strict";

import {
  contextTierValues,
  contextWindow,
  effortFor,
  filterCatalogByAllowlist,
  isRejectedParams,
  modelAdvertisesFast,
  modelDiscoveryExtras,
  modelOptionsForCatalog,
  modelParams,
  normalizeModelOptions,
  preferredContext,
  reasoningInfo,
  resolveModelId,
  applyWorkingOverrides,
  recordParamFallback,
  resolvedContext,
  resetWorkingContext,
  setContextPreference,
  smallerContext,
  withoutFast,
  workingContext,
  workingFast,
} from "../src/models.ts";

const v = (...values: string[]) => values.map((value) => ({ value }));
const claude = [
  { id: "thinking", values: v("true", "false") },
  { id: "effort", values: v("low", "medium", "high", "extra-high", "max") },
  { id: "fast", values: v("true", "false") },
  { id: "context", values: v("200k", "1m") },
];

test("only auto is aliased", () => {
  assert.equal(resolveModelId("auto"), "default");
  assert.equal(resolveModelId("claude-opus-5-5"), "claude-opus-5-5");
});

test("Claude: thinking switch on, effort mapped, Fast off, maximum context", () => {
  assert.deepEqual(modelParams({ cursorParameters: claude }, "extra-high"), [
    { id: "thinking", value: "true" },
    { id: "effort", value: "extra-high" },
    { id: "fast", value: "false" },
    { id: "context", value: "1m" },
  ]);
  assert.deepEqual(modelParams({ cursorParameters: claude }, "off"), [
    { id: "thinking", value: "false" },
    { id: "fast", value: "false" },
    { id: "context", value: "1m" },
  ]);
});

test("effort-only models map off to none and missing levels to the nearest lower", () => {
  const gpt = [{ id: "reasoning_effort", values: v("none", "low", "medium", "high") }];
  assert.deepEqual(modelParams({ cursorParameters: gpt }, "off"), [{ id: "reasoning_effort", value: "none" }]);
  assert.deepEqual(modelParams({ cursorParameters: gpt }, "xhigh"), [{ id: "reasoning_effort", value: "high" }]);
  assert.equal(effortFor(["medium", "high"], "minimal"), "medium");
  assert.equal(effortFor([], "high"), undefined);
  assert.equal(modelParams({ cursorParameters: [] }, "high"), undefined);
});

test("context preference: config default, env override, step-down", () => {
  const def = { id: "context", values: v("200k", "300k", "1m") };
  assert.equal(preferredContext(def, "max")?.value, "1m");
  assert.equal(preferredContext(def, "300K")?.value, "300k");
  assert.equal(preferredContext(def, "bogus")?.value, "200k");
  assert.equal(preferredContext(def)?.value, "1m");
  setContextPreference("min");
  try {
    assert.equal(preferredContext(def)?.value, "200k");
    process.env.DSH_CURSOR_CONTEXT = "300k";
    assert.equal(preferredContext(def)?.value, "300k");
  } finally {
    delete process.env.DSH_CURSOR_CONTEXT;
    setContextPreference(undefined);
  }
  const model = { cursorParameters: [def] };
  assert.equal(contextWindow(model), 1_000_000);
  assert.equal(contextWindow({}), 200_000);
  assert.deepEqual(smallerContext(model, [{ id: "fast", value: "false" }, { id: "context", value: "1m" }]), [
    { id: "fast", value: "false" },
    { id: "context", value: "300k" },
  ]);
  assert.equal(smallerContext(model, [{ id: "context", value: "200k" }]), undefined);
  assert.ok(isRejectedParams('Invalid parameters for registry model: "m"'));
});

test("DSH reasoning efforts follow Cursor's offered values, least to greatest", () => {
  const ids = (m: any) => reasoningInfo(m)?.efforts.map((e) => e.id);
  assert.deepEqual(ids({ parameters: claude }), ["off", "low", "medium", "high", "extra-high", "max"]);
  assert.equal(reasoningInfo({ parameters: claude })?.defaultEffort, "high");
  assert.deepEqual(ids({ parameters: [{ id: "reasoning_effort", values: v("high", "none", "low") }] }), ["off", "low", "high"]);
  assert.deepEqual(ids({ parameters: [{ id: "effort", values: v("medium", "xhigh") }] }), ["medium", "xhigh"]);
  assert.equal(reasoningInfo({ parameters: [{ id: "effort", values: v("medium", "xhigh") }] })?.defaultEffort, "xhigh");
  assert.deepEqual(ids({ parameters: [{ id: "thinking", values: v("true", "false") }] }), ["off", "on"]);
  assert.equal(reasoningInfo({ parameters: [{ id: "fast", values: v("false") }] }), undefined);
  assert.equal(reasoningInfo({ id: "default" }), undefined);
});

test("the `on` effort turns a thinking-only model's switch on", () => {
  const defs = [{ id: "thinking", values: v("true", "false") }];
  assert.deepEqual(modelParams({ cursorParameters: defs }, "on"), [{ id: "thinking", value: "true" }]);
});

test("context tiers: hide when absent or singular; fast only when advertised", () => {
  const single = [{ id: "context", values: v("200k") }];
  assert.deepEqual(contextTierValues({ cursorParameters: single }), ["200k"]);
  assert.deepEqual(contextTierValues({ cursorParameters: [] }), []);
  assert.equal(modelAdvertisesFast({ cursorParameters: claude }), true);
  assert.equal(modelAdvertisesFast({ cursorParameters: [{ id: "fast", values: v("false") }] }), false);
  const extra = modelDiscoveryExtras({ id: "m", parameters: claude });
  assert.deepEqual(extra.contextTiers, ["200k", "1m"]);
  assert.equal(extra.hasFast, true);
});

test("modelOptions: sparse apply, stale context ignored, missing catalog id not applied", () => {
  const model = { id: "claude", cursorParameters: claude };
  assert.deepEqual(
    modelParams(model, "off", "claude", { claude: { context: "200k", fast: true } }),
    [
      { id: "thinking", value: "false" },
      { id: "fast", value: "true" },
      { id: "context", value: "200k" },
    ],
  );
  assert.equal(modelParams(model, "off", "claude", { claude: { context: "bogus" } })?.find((p) => p.id === "context")?.value, "1m");
  assert.equal(
    modelParams(model, "off", "claude", { "gone-id": { context: "200k" } })?.find((p) => p.id === "context")?.value,
    "1m",
  );
  assert.deepEqual(modelOptionsForCatalog({ "gone-id": { context: "200k" }, claude: { fast: true } }, [{ id: "claude" }]), {
    claude: { fast: true },
  });
  assert.deepEqual(normalizeModelOptions({ x: { context: " 300k ", fast: false }, y: { fast: true } }), {
    x: { context: "300k" },
    y: { fast: true },
  });
  assert.equal(resolvedContext(model, "claude", { claude: { context: "1m" } })?.value, "1m");
  assert.equal(contextWindow(model, "claude", { claude: { context: "200k" } }), 200_000);
});

test("workingContext: not pinned on Fast-only retry; user context beats cache", () => {
  resetWorkingContext();
  const prev = [
    { id: "fast", value: "true" },
    { id: "context", value: "1m" },
  ];
  const lower = withoutFast(prev);
  recordParamFallback("claude", prev, lower);
  assert.equal(workingContext.has("claude"), false);
  assert.equal(workingFast.get("claude"), false);

  workingContext.set("claude", "1m");
  const model = { cursorParameters: claude };
  const opts = { claude: { context: "200k" } };
  const raw = modelParams(model, "off", "claude", opts);
  const applied = applyWorkingOverrides("claude", raw, opts);
  assert.equal(applied?.find((p) => p.id === "context")?.value, "200k");
  assert.equal(applied?.find((p) => p.id === "fast")?.value, "false");
  resetWorkingContext();
});

test("withoutFast steps rejected fast=true down once", () => {
  const p = [
    { id: "fast", value: "true" },
    { id: "context", value: "1m" },
  ];
  assert.deepEqual(withoutFast(p), [
    { id: "fast", value: "false" },
    { id: "context", value: "1m" },
  ]);
  assert.equal(withoutFast([{ id: "fast", value: "false" }]), undefined);
});

test("optimize_for: sent for Router models, balanced default, never default, page override", () => {
  const router = [{ id: "optimize_for", values: v("cost", "balanced", "intelligence") }];
  const autoSmart = { id: "auto-smart", cursorParameters: router };
  const params = modelParams(autoSmart, undefined, "auto-smart");
  assert.ok(params?.some((p) => p.id === "optimize_for" && p.value === "balanced"));
  assert.ok(!params?.some((p) => p.id === "optimize_for" && p.value === "default"));

  const withOverride = modelParams(autoSmart, undefined, "auto-smart", {
    "auto-smart": { optimize_for: "intelligence" },
  });
  assert.equal(withOverride?.find((p) => p.id === "optimize_for")?.value, "intelligence");

  const ignoreDefaultOverride = modelParams(autoSmart, undefined, "auto-smart", {
    "auto-smart": { optimize_for: "default" },
  });
  assert.equal(ignoreDefaultOverride?.find((p) => p.id === "optimize_for")?.value, "balanced");

  const noBalanced = modelParams(
    { id: "auto-smart", cursorParameters: [{ id: "optimize_for", values: v("cost", "intelligence") }] },
    undefined,
    "auto-smart",
  );
  assert.equal(noBalanced?.find((p) => p.id === "optimize_for"), undefined);

  assert.equal(modelParams({ cursorParameters: claude }, "off")?.find((p) => p.id === "optimize_for"), undefined);
  assert.equal(resolveModelId("auto"), "default");
});

test("enabledModels allowlist: empty keeps full catalog; non-empty filters ids", () => {
  const models = [{ id: "a" }, { id: "b" }, { id: "c" }];
  assert.deepEqual(filterCatalogByAllowlist(models, []), models);
  assert.deepEqual(filterCatalogByAllowlist(models, undefined), models);
  assert.deepEqual(
    filterCatalogByAllowlist(models, ["b"]),
    [{ id: "b" }],
  );
});
