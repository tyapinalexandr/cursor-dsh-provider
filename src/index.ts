/**
 * DSH plugin entry: registers Cursor as the `cursor` LLM provider route.
 *
 * The Cursor API key is resolved per call: optional volatile plugin field `apiKey` first, then
 * DSH credentials for `apiKeyEnv` (default `CURSOR_API_KEY`), then the launch environment.
 * The plugin page key is `role('secret')` + `.volatile()`: export/redacted form views only expose
 * presence (`snapshot.secrets`), not the value; this bundle patch ships `apiKeyEnv` only.
 * The Cursor agent works in the session's working directory unless `DSH_CURSOR_CWD` or `cwd` overrides it.
 */
import type { Context, Volatile } from "@deepseek-ai/cordis";
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { launchEnvironmentOf } from "@deepseek-ai/dsh-launch-environment";
import Schema from "@deepseek-ai/schemastery";

import { CursorAdapter } from "./adapter.ts";
import {
  publishLiveCatalogIfChanged,
  type LiveCatalogStatus,
  type PublishedCatalogRow,
} from "./catalog-publish.ts";
import { sanitizeDiagnosticMessage } from "./diagnostic-sanitize.ts";
import {
  FALLBACK_MODELS,
  PROVIDER_ID,
  modelDiscoveryExtras,
  modelNames,
  normalizeModelOptions,
  setContextPreference,
  type CatalogModel,
  type ModelOptionsMap,
} from "./models.ts";
import { createCursorAgent, listCursorModels, prewarmCursor, resumeCursorAgent } from "./sdk.ts";
import { debug, releaseCursorSessionsForReload } from "./session.ts";

export const name = "cursor-dsh-provider";
export const inject = ["llm"];

/** Profile row id (`cordis.patch.yml` `id:`); same ns as `settings.describe()` and `configForms.get(...)`. */
export const PLUGIN_FORM_ENTRY_ID = "llm-cursor";

function readEnabledModels(enabledModels: string[] | Volatile<string[]> | undefined): string[] {
  const raw = Array.isArray(enabledModels) ? enabledModels : enabledModels?.get?.();
  if (!Array.isArray(raw)) return [];
  return raw.map((id) => String(id).trim()).filter(Boolean);
}

function readModelOptions(modelOptions: ModelOptionsMap | Volatile<ModelOptionsMap> | undefined): ModelOptionsMap {
  if (modelOptions === undefined) return {};
  const wrapped = modelOptions as Volatile<ModelOptionsMap>;
  const raw = typeof wrapped.get === "function" ? wrapped.get() : modelOptions;
  return normalizeModelOptions(raw);
}

export interface Config {
  /** Optional volatile Cursor API key from the plugin form (`.get()` when wrapped). */
  apiKey?: Volatile<string> | string;
  apiKeyEnv: string;
  /** Model ids shown in Desktop pickers; empty means the full live catalog. */
  enabledModels: Volatile<string[]> | string[];
  /** Sparse per-model context tier and fast flag overrides keyed by catalog model id. */
  modelOptions?: Volatile<ModelOptionsMap> | ModelOptionsMap;
  /** Ephemeral full catalog for the plugin page; volatile-only, not profile-persisted. */
  liveCatalog?: Volatile<PublishedCatalogRow[]>;
  /** Ephemeral plugin-page catalog status (`loading` / `ready` / `error`). */
  liveCatalogStatus?: Volatile<LiveCatalogStatus>;
  /** Ephemeral sanitized reason of the last failed catalog fetch. */
  liveCatalogError?: Volatile<string>;
  context: string;
  cwd?: string;
}

export const Config: Schema<Config> = Schema.object({
  apiKey: Schema.string()
    .role("secret")
    .description("Cursor API key. If set, used immediately; otherwise credentials / env apply.")
    .required(false)
    .volatile(),
  apiKeyEnv: Schema.string().role("credential-ref").default("CURSOR_API_KEY").description("Credential / environment variable that holds the Cursor API key."),
  enabledModels: Schema.array(Schema.string())
    .default([])
    .volatile()
    .description("Model ids shown in Desktop catalog pickers; empty lists every live model."),
  modelOptions: Schema.dict(
    Schema.object({
      context: Schema.string().required(false).description("Context tier for this model id."),
      fast: Schema.boolean().required(false).description("Use Cursor Fast (priority) for this model."),
    }),
  )
    .default({})
    .volatile()
    .description("Per-model context tier and fast overrides; omit keys to use defaults."),
  liveCatalog: Schema.array(
    Schema.object({
      id: Schema.string(),
      name: Schema.string(),
      contextTiers: Schema.array(Schema.string()).required(false),
      hasFast: Schema.boolean().required(false),
    }),
  )
    .default([])
    .volatile()
    .description("Ephemeral node-published model catalog for the plugin settings page."),
  liveCatalogStatus: Schema.union([
    Schema.const("loading"),
    Schema.const("ready"),
    Schema.const("error"),
  ])
    .default("loading")
    .volatile()
    .description("Ephemeral plugin-page catalog readiness."),
  liveCatalogError: Schema.string()
    .default("")
    .volatile()
    .description("Ephemeral plugin-page catalog failure reason (sanitized, never contains the key)."),
  context: Schema.string().default("max").description("Cursor context tier: min, max, or an offered value such as 300k."),
  cwd: Schema.string().description("Cursor agent working directory; default is the session's directory."),
}) as any;

export function apply(ctx: Context, config: Config): void {
  setContextPreference(config?.context);
  const readVolatileString = (value: Volatile<string> | string | undefined): string | undefined => {
    const current = typeof value === "string" ? value : value?.get?.();
    return typeof current === "string" && current.trim() ? current.trim() : undefined;
  };

  const keyRef = (): string => {
    const current = readVolatileString(config?.apiKeyEnv as Volatile<string> | string | undefined);
    return current || "CURSOR_API_KEY";
  };

  const resolveApiKey = async (): Promise<string | undefined> => {
    const fromPlugin = readVolatileString(config?.apiKey);
    if (fromPlugin) return fromPlugin;

    const ref = keyRef();
    const credentials: any = (ctx as any).get("credentials");
    if (credentials) {
      try {
        const hit = await credentials.resolve(credentialRef(ref));
        if (hit?.value?.trim()) return hit.value.trim();
      } catch (err) {
        debug(`credentials lookup failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    const ambient = launchEnvironmentOf(ctx).get(ref)?.value?.trim();
    return ambient || undefined;
  };

  const cwdFor = (sessionId: string | undefined): string => {
    const override = process.env.DSH_CURSOR_CWD?.trim() || config?.cwd?.trim();
    if (override) return override;
    try {
      const session = sessionId ? (ctx as any).get("sessions")?.get?.(sessionId) : undefined;
      const dir = session ? (ctx as any).get("workingDirectory")?.get?.(session) : undefined;
      if (typeof dir === "string" && dir) return dir;
    } catch (err) {
      debug(`working directory lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return process.cwd();
  };

  const readImage = async (ref: any, signal?: AbortSignal) => {
    const attachments: any = (ctx as any).get("attachments");
    if (!attachments?.readImage) return undefined;
    const stored = await attachments.readImage(ref, signal);
    return { data: Buffer.from(stored.data).toString("base64"), mimeType: stored.ref?.mediaType ?? ref.mediaType };
  };

  const prewarmEnabled = /^(1|true|yes|on)$/i.test(process.env.DSH_CURSOR_PREWARM ?? "");
  const prewarm = prewarmEnabled ? (opts: { apiKey: string; modelId: string }) => void prewarmCursor(opts) : undefined;

  const getEnabledModels = () => readEnabledModels(config?.enabledModels as string[] | Volatile<string[]> | undefined);
  const getModelOptions = () => readModelOptions(config?.modelOptions as ModelOptionsMap | Volatile<ModelOptionsMap> | undefined);
  const formConfigRoot = (): unknown =>
    (ctx as any).fiber?.effectiveConfig ?? (ctx as any).fiber?.config ?? config;
  const formEntryId = (): string =>
    (ctx as any).fiber?.entry?.options?.id ?? PLUGIN_FORM_ENTRY_ID;
  const notifyPluginFormCatalog = (): void => {
    const entryId = formEntryId();
    const settings: any = (ctx as any).get("settings");
    let revision = 0;
    if (settings && typeof settings.describe === "function") {
      try {
        const row = settings.describe().find((d: { ns: string }) => d.ns === entryId);
        if (row && typeof row.revision === "number") revision = row.revision;
      } catch (err) {
        debug(`settings describe failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // Cordis dispatches every context through the root-owned event bus, so emitting from
    // this plugin context reaches listeners registered on the root. Do not read `ctx.root`:
    // Cordis 4.2 removed that property and reading it throws without an `inject` declaration.
    if (typeof (ctx as any).emit === "function") {
      (ctx as any).emit("settings/document-updated", entryId, revision);
    }
  };
  const publishCatalog = (models: readonly CatalogModel[], status: LiveCatalogStatus, error = "") => {
    publishLiveCatalogIfChanged(formConfigRoot(), models, status, error, notifyPluginFormCatalog);
  };
  publishLiveCatalogIfChanged(formConfigRoot(), FALLBACK_MODELS, "loading", "", notifyPluginFormCatalog);
  const adapter = new CursorAdapter({
    createAgent: createCursorAgent,
    resumeAgent: resumeCursorAgent,
    listModels: listCursorModels,
    resolveApiKey,
    cwdFor,
    readImage,
    prewarm,
    getEnabledModels,
    getModelOptions,
    onCatalogRefreshed: (models, error) => publishCatalog(models, error ? "error" : "ready", error ?? ""),
  });
  const settingsNs = (ctx as any).fiber?.entry?.options.id ?? name;
  (ctx as any).llm.registerConfigurableProviders([
    { provider: PROVIDER_ID, displayName: "Grok Build", settingsNs, settingsPath: [] },
  ]);
  (ctx as any).llm.registerAdapter([PROVIDER_ID], adapter);
  ctx.effect(
    () =>
      (ctx as any).llm.registerModelDiscovery(settingsNs, async (request: { provider?: string }) => {
        if (request.provider !== PROVIDER_ID) return [];
        const models: CatalogModel[] = await adapter.listSourceModels();
        const names = modelNames(models);
        return models.map((m) => {
          const extra = modelDiscoveryExtras(m);
          const inputModalities: string[] = [];
          if (extra.hasFast) inputModalities.push("cursor/fast");
          if (extra.contextTiers.length > 1) {
            inputModalities.push(`cursor/context-tiers:${extra.contextTiers.join(",")}`);
          }
          return {
            id: m.id,
            name: names.get(m.id) ?? m.displayName ?? m.id,
            ...(inputModalities.length ? { inputModalities } : {}),
          };
        });
      }),
    "cursor-dsh-provider: plugin catalog discovery",
  );
  ctx.effect(() => () => releaseCursorSessionsForReload(), "cursor sessions");
  const warmCatalog = () => {
    // Publish "loading" before the fetch so a saved key visibly refetches instead of leaving
    // the stale fallback on screen. The adapter reports a rejected key through catalogError().
    publishCatalog(FALLBACK_MODELS, "loading");
    void adapter
      .listSourceModels()
      .then((models) => {
        const error = adapter.catalogError();
        publishCatalog(models, error ? "error" : "ready", error ?? "");
      })
      .catch((err) => {
        const message = sanitizeDiagnosticMessage(err instanceof Error ? err.message : String(err));
        publishCatalog(FALLBACK_MODELS, "error", message);
      });
  };
  (ctx as any).on("loader/volatile-update", warmCatalog);
  warmCatalog();
}
