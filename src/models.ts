/**
 * Cursor catalog -> DSH model info, and DSH reasoning efforts -> Cursor model params.
 *
 * Cursor describes each model with parameter definitions (`thinking`, `effort`, `fast`,
 * `context`, ...) whose allowed values differ per model. Everything here works from those
 * definitions, so a new model or value needs no code change.
 */
export const PROVIDER_ID = "cursor";

export interface ParamDef {
  id: string;
  values?: ({ value: string } | string)[];
}
export interface Param {
  id: string;
  value: string;
}
export interface CatalogModel {
  id: string;
  displayName?: string;
  parameters?: ParamDef[];
  variants?: unknown[];
}

export interface ModelOptionEntry {
  context?: string;
  fast?: boolean;
  optimize_for?: string;
}

export type ModelOptionsMap = Record<string, ModelOptionEntry>;

const LEVEL_RANK: Record<string, number> = {
  none: 0,
  minimal: 1,
  low: 2,
  medium: 3,
  high: 4,
  xhigh: 5,
  "extra-high": 5,
  max: 6,
};

function values(def: ParamDef | undefined): string[] {
  return (def?.values ?? []).map((v) => String(typeof v === "object" ? v.value : v));
}

function find(defs: ParamDef[], ...ids: string[]): ParamDef | undefined {
  return defs.find((d) => ids.includes(d?.id));
}

// `thinking` is Claude's on/off switch and must not be mistaken for the effort param.
const effortDef = (defs: ParamDef[]) => find(defs, "effort", "reasoning_effort", "reasoning");

function defsOf(model: any): ParamDef[] {
  const defs = model?.cursorParameters ?? model?.parameters;
  return Array.isArray(defs) ? defs : [];
}

/** Only `auto` is an alias; every other id goes to Cursor unchanged. */
export function resolveModelId(id: string): string {
  return id === "auto" ? "default" : id;
}

function tokens(value: string): number | undefined {
  const m = /^(\d+(?:\.\d+)?)([km])$/i.exec(value.trim());
  return m ? Math.round(Number(m[1]) * (m[2].toLowerCase() === "m" ? 1e6 : 1e3)) : undefined;
}

function tiers(def: ParamDef | undefined): { value: string; tokens: number }[] {
  return values(def)
    .map((value) => ({ value, tokens: tokens(value) ?? 0 }))
    .filter((t) => t.tokens > 0)
    .sort((a, b) => a.tokens - b.tokens);
}

/** Context tier values advertised for a model; empty when the catalog has none. */
export function contextTierValues(model: any): string[] {
  return tiers(find(defsOf(model), "context")).map((t) => t.value);
}

/** Whether the model's parameter defs include an offered `fast=true`. */
export function modelAdvertisesFast(model: any): boolean {
  const fast = find(defsOf(model), "fast");
  return Boolean(fast && values(fast).includes("true"));
}

/** Plugin-page / discovery metadata derived from live catalog defs (no secrets). */
export function modelDiscoveryExtras(model: CatalogModel): { contextTiers: string[]; hasFast: boolean } {
  return { contextTiers: contextTierValues(model), hasFast: modelAdvertisesFast(model) };
}

/** Plugin `context` config; `DSH_CURSOR_CONTEXT` overrides it. */
let contextPreference = "max";

export function setContextPreference(value: string | undefined): void {
  contextPreference = value?.trim() || "max";
}

/** `max` (default), `min`, or an offered value such as `300k`. Unknown values pick the smallest tier. */
export function preferredContext(
  def: ParamDef | undefined,
  pref = process.env.DSH_CURSOR_CONTEXT ?? contextPreference,
): { value: string; tokens: number } | undefined {
  const all = tiers(def);
  if (!all.length) return undefined;
  const want = pref.trim().toLowerCase();
  if (want === "max") return all[all.length - 1];
  return all.find((t) => t.value.toLowerCase() === want) ?? all[0];
}

/**
 * Resolved context tier for one model: per-model override when still in the live tier list,
 * otherwise global preference clamped to current tiers (stale saved values fall back).
 */
export function resolvedContext(
  model: any,
  modelId: string,
  modelOptions: ModelOptionsMap | undefined,
): { value: string; tokens: number } | undefined {
  const def = find(defsOf(model), "context");
  const all = tiers(def);
  if (!all.length) return undefined;
  const saved = modelOptions?.[modelId]?.context?.trim();
  if (saved) {
    const hit = all.find((t) => t.value === saved);
    if (hit) return hit;
  }
  return preferredContext(def);
}

/**
 * Cursor lists context tiers some accounts cannot use (`1m` on several Claude models) and
 * rejects the run. Returns `params` with the next smaller offered tier, or undefined.
 */
export function smallerContext(model: any, params: Param[] | undefined): Param[] | undefined {
  const current = params?.find((p) => p.id === "context");
  const size = current && tokens(current.value);
  if (!size) return undefined;
  const next = tiers(find(defsOf(model), "context"))
    .filter((t) => t.tokens < size)
    .pop();
  return next && params ? params.map((p) => (p.id === "context" ? { id: p.id, value: next.value } : p)) : undefined;
}

/** Step a rejected `fast=true` request down to `fast=false` once. */
export function withoutFast(params: Param[] | undefined): Param[] | undefined {
  const fast = params?.find((p) => p.id === "fast");
  if (!fast || fast.value !== "true" || !params) return undefined;
  return params.map((p) => (p.id === "fast" ? { id: p.id, value: "false" } : p));
}

export function isRejectedParams(message: unknown): boolean {
  return typeof message === "string" && /invalid parameters for registry model/i.test(message);
}

/** Context tier that worked after a rejection, per model id, for the life of the process. */
export const workingContext = new Map<string, string>();

/** Remember `fast=false` after a rejected `fast=true` so later turns reuse the same session signature. */
export const workingFast = new Map<string, boolean>();

/** @internal test hook */
export function resetWorkingContext(): void {
  workingContext.clear();
  workingFast.clear();
}

/** Apply step-down caches; explicit per-model `context` in settings always wins over `workingContext`. */
export function applyWorkingOverrides(
  modelId: string,
  params: Param[] | undefined,
  modelOptions?: ModelOptionsMap,
): Param[] | undefined {
  if (!params) return params;
  let out = params;
  const userCtx = modelOptions?.[modelId]?.context?.trim();
  const cachedCtx = workingContext.get(modelId);
  if (cachedCtx && !userCtx) {
    out = out.map((p) => (p.id === "context" ? { id: p.id, value: cachedCtx } : p));
  }
  if (modelOptions?.[modelId]?.fast !== true) {
    workingFast.delete(modelId);
  } else if (workingFast.get(modelId) === false) {
    out = out.map((p) => (p.id === "fast" ? { id: p.id, value: "false" } : p));
  }
  return out;
}

/** Persist proven parameter fallbacks after a single rejected run (context tier and/or Fast). */
export function recordParamFallback(modelId: string, previous: Param[] | undefined, lower: Param[] | undefined): void {
  if (!lower) return;
  const prevCtx = previous?.find((p) => p.id === "context")?.value;
  const nextCtx = lower.find((p) => p.id === "context")?.value;
  if (nextCtx && nextCtx !== prevCtx) workingContext.set(modelId, nextCtx);
  const prevFast = previous?.find((p) => p.id === "fast")?.value;
  const nextFast = lower.find((p) => p.id === "fast")?.value;
  if (prevFast === "true" && nextFast === "false") workingFast.set(modelId, false);
}

/** Cursor effort value for a level: exact match, else the nearest lower, else the lowest. */
export function effortFor(offered: string[], level: string): string | undefined {
  const target = LEVEL_RANK[level];
  if (target === undefined) return undefined;
  const ranked = offered.filter((v) => v in LEVEL_RANK).sort((a, b) => LEVEL_RANK[a] - LEVEL_RANK[b]);
  const exact = ranked.find((v) => LEVEL_RANK[v] === target);
  if (exact) return exact;
  const usable = ranked.filter((v) => v !== "none");
  return usable.filter((v) => LEVEL_RANK[v] < target).pop() ?? usable[0] ?? ranked[0];
}

/**
 * Explicit Cursor params for one request. Without them Cursor picks its own defaults,
 * including Fast (priority pricing) and a smaller context than the catalog offers.
 */
export function modelParams(
  model: any,
  reasoning: string | undefined,
  modelId?: string,
  modelOptions?: ModelOptionsMap,
): Param[] | undefined {
  const defs = defsOf(model);
  const params: Param[] = [];
  const off = !reasoning || reasoning === "off";
  if (reasoning === ON) reasoning = "high";
  const id = modelId?.trim() || String(model?.id ?? "").trim();

  const thinking = find(defs, "thinking");
  if (thinking && values(thinking).includes(off ? "false" : "true")) {
    params.push({ id: thinking.id, value: off ? "false" : "true" });
  }

  const effort = effortDef(defs);
  if (effort) {
    const offered = values(effort);
    let value: string | undefined;
    if (!off) value = effortFor(offered, reasoning!);
    else if (!thinking) value = offered.includes("none") ? "none" : effortFor(offered, "minimal");
    if (value) params.push({ id: effort.id, value });
  }

  const fastDef = find(defs, "fast");
  if (fastDef) {
    const offered = values(fastDef);
    const wantFast = id && modelOptions?.[id]?.fast === true;
    if (wantFast && offered.includes("true")) params.push({ id: fastDef.id, value: "true" });
    else if (offered.includes("false")) params.push({ id: fastDef.id, value: "false" });
  }

  const context = id ? resolvedContext(model, id, modelOptions) : preferredContext(find(defs, "context"));
  if (context) params.push({ id: "context", value: context.value });

  const optimizeForDef = find(defs, "optimize_for");
  if (optimizeForDef) {
    const offered = values(optimizeForDef);
    const saved = id ? modelOptions?.[id]?.optimize_for?.trim() : undefined;
    let value: string | undefined;
    if (saved && saved !== "default" && offered.includes(saved)) value = saved;
    else if (offered.includes("balanced")) value = "balanced";
    if (value) params.push({ id: optimizeForDef.id, value });
  }

  return params.length ? params : undefined;
}

/** Effort id for models whose only reasoning switch is `thinking` on/off. */
export const ON = "on";

const EFFORT_NAMES: Record<string, string> = { off: "Off", on: "On", xhigh: "Extra high", "extra-high": "Extra high" };

function effortName(id: string): string {
  return EFFORT_NAMES[id] ?? id.charAt(0).toUpperCase() + id.slice(1);
}

/**
 * DSH reasoning efforts for a model, least to greatest: Cursor's own effort values, with
 * `off` when the model can turn reasoning off. Undefined for models without reasoning params.
 */
export function reasoningInfo(model: any): { efforts: { id: string; name: string }[]; defaultEffort?: string } | undefined {
  const defs = defsOf(model);
  const thinking = find(defs, "thinking");
  const offered = values(effortDef(defs))
    .filter((v) => v in LEVEL_RANK)
    .sort((a, b) => LEVEL_RANK[a] - LEVEL_RANK[b]);
  const canOff = offered.includes("none") || values(thinking).includes("false");
  const ids = offered.filter((v) => v !== "none");
  if (!ids.length && thinking) ids.push(ON);
  if (!ids.length) return undefined;
  if (canOff) ids.unshift("off");
  const defaultEffort = ids.includes("high") ? "high" : ids[ids.length - 1];
  return { efforts: ids.map((id) => ({ id, name: effortName(id) })), defaultEffort };
}

/** Display name per model id; names Cursor shares across models (`default` and `auto-smart` are both "Auto") get the id appended. */
export function modelNames(models: CatalogModel[]): Map<string, string> {
  const base = (m: CatalogModel) => m.displayName || m.id;
  const count = new Map<string, number>();
  for (const m of models) count.set(base(m), (count.get(base(m)) ?? 0) + 1);
  return new Map(models.map((m) => [m.id, count.get(base(m))! > 1 ? `${base(m)} (${m.id})` : base(m)]));
}

export function contextWindow(model: any, modelId?: string, modelOptions?: ModelOptionsMap): number {
  const id = modelId?.trim() || String(model?.id ?? "").trim();
  const tier = id ? resolvedContext(model, id, modelOptions) : preferredContext(find(defsOf(model), "context"));
  return tier?.tokens ?? 200_000;
}

/** Normalize plugin config `modelOptions`; unknown ids are kept for persistence but not applied at runtime. */
/** Drop overrides for ids that are not in the current live catalog (persisted keys stay in config). */
export function modelOptionsForCatalog(modelOptions: ModelOptionsMap, catalog: readonly { id: string }[]): ModelOptionsMap {
  const allowed = new Set(catalog.map((m) => m.id));
  const out: ModelOptionsMap = {};
  for (const [id, entry] of Object.entries(modelOptions)) {
    if (allowed.has(id)) out[id] = entry;
  }
  return out;
}

export function normalizeModelOptions(raw: unknown): ModelOptionsMap {
  if (!raw || typeof raw !== "object") return {};
  const out: ModelOptionsMap = {};
  for (const [key, entry] of Object.entries(raw as Record<string, unknown>)) {
    const id = String(key).trim();
    if (!id || !entry || typeof entry !== "object") continue;
    const row: ModelOptionEntry = {};
    const ctx = (entry as ModelOptionEntry).context;
    if (typeof ctx === "string" && ctx.trim()) row.context = ctx.trim();
    if ((entry as ModelOptionEntry).fast === true) row.fast = true;
    const optimizeFor = (entry as ModelOptionEntry).optimize_for;
    if (typeof optimizeFor === "string" && optimizeFor.trim()) row.optimize_for = optimizeFor.trim();
    if (row.context || row.fast || row.optimize_for) out[id] = row;
  }
  return out;
}

/** Shown until the live catalog loads (no key yet, or offline). */
export const FALLBACK_MODELS: CatalogModel[] = [{ id: "default", displayName: "Cursor Default" }];

/**
 * Desktop catalog filter: an empty allowlist keeps every model; otherwise only listed ids remain.
 */
export function filterCatalogByAllowlist(
  models: CatalogModel[],
  enabledModels: readonly string[] | undefined,
): CatalogModel[] {
  if (!enabledModels?.length) return models;
  const allowed = new Set(enabledModels);
  return models.filter((m) => allowed.has(m.id));
}
