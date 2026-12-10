/**
 * The DSH `LlmAdapter` for the `cursor` route.
 *
 * `stream()` converts the request, runs one call on the session's Cursor agent and yields
 * its chunks. The model catalog comes from the Cursor SDK and is cached; without a key the
 * fallback list is offered so the route stays selectable.
 */
import { createHash } from "node:crypto";
import { LlmAdapter, LlmError } from "@deepseek-ai/dsh-llm";
import { sanitizeDiagnosticMessage } from "./diagnostic-sanitize.js";
import { FALLBACK_MODELS, PROVIDER_ID, contextWindow, filterCatalogByAllowlist, modelNames, modelOptionsForCatalog, reasoningInfo, resolveModelId, } from "./models.js";
import { ChunkQueue, Reply } from "./reply.js";
import { debug, runTurn, sessionKeyFor } from "./session.js";
import { imageRefs, readRequest } from "./transcript.js";
const CATALOG_TTL_MS = 10 * 60_000;
const CATALOG_RETRY_MS = 60_000;
/** Attachments are immutable, and every request carries the whole history: read each once. */
const IMAGE_CACHE_SIZE = 64;
/** Key presence alone is not enough: a replaced key must invalidate the cached catalog. */
function keyFingerprint(apiKey) {
    return apiKey ? createHash("sha256").update(apiKey).digest("hex") : "";
}
/** One-line, secret-free reason for the plugin page; HTTP status is kept when the SDK exposes it. */
function describeCatalogError(err, apiKey) {
    const status = typeof err === "object" && err !== null && typeof err.status === "number"
        ? err.status
        : undefined;
    const message = sanitizeDiagnosticMessage(err instanceof Error ? err.message : String(err), { apiKey });
    if (!message)
        return status === undefined ? "" : `HTTP ${status}`;
    return status !== undefined && !message.includes(`HTTP ${status}`) ? `${message} (HTTP ${status})` : message;
}
export class CursorAdapter extends LlmAdapter {
    deps;
    /** `keyFingerprint` ties the cached answer to the key it was fetched with; `live` marks a network result. */
    catalog;
    loading;
    lastCatalogError;
    images = new Map();
    constructor(deps) {
        super();
        this.deps = deps;
    }
    providerInfo(provider) {
        return { id: provider, name: "Grok Build" };
    }
    async listModels(provider) {
        const raw = await this.models();
        const allowlist = this.deps.getEnabledModels?.();
        const models = this.catalog?.live === false ? raw : filterCatalogByAllowlist(raw, allowlist);
        const names = modelNames(models);
        return models.map((m) => ({ provider, id: m.id, name: names.get(m.id), inputModalities: this.modalities() }));
    }
    /** Unfiltered live (or fallback) catalog; for the plugin-page model allowlist UI only. */
    async listSourceModels() {
        return this.models();
    }
    async resolveModel(provider, model) {
        const models = await this.models();
        const catalogId = resolveModelId(model);
        const m = models.find((c) => c.id === catalogId);
        const names = modelNames(models);
        const modelOptions = modelOptionsForCatalog(this.deps.getModelOptions?.() ?? {}, models);
        const info = {
            provider,
            id: model,
            name: names.get(model) ?? names.get(catalogId) ?? model,
            inputModalities: this.modalities(),
            context: { contextWindow: contextWindow(m, catalogId, modelOptions) },
            systemPromptUpdate: "in-history",
        };
        const reasoning = reasoningInfo(m);
        if (reasoning)
            info.reasoning = reasoning;
        return info;
    }
    async *stream(options) {
        if (options?.stop?.length)
            throw new LlmError("Cursor does not support stop sequences", "UNSUPPORTED_OPTION");
        const [model, apiKey, images, catalog] = await Promise.all([
            this.find(options.model),
            this.deps.resolveApiKey(),
            this.loadImages(options),
            this.models(),
        ]);
        const transcript = readRequest(options, images);
        const sessionId = typeof options.sessionId === "string" ? options.sessionId : undefined;
        const queue = new ChunkQueue();
        const modelOptions = modelOptionsForCatalog(this.deps.getModelOptions?.() ?? {}, catalog);
        void runTurn({
            model: { id: options.model, cursorParameters: model?.parameters },
            transcript,
            reasoning: options.reasoningEffort,
            signal: options.signal,
            apiKey,
            sessionKey: sessionKeyFor(sessionId, transcript, options.purpose),
            cwd: this.deps.cwdFor(sessionId),
            modelOptions,
            deps: {
                createAgent: this.deps.createAgent,
                resumeAgent: this.deps.resumeAgent,
                cancelWaitMs: this.deps.cancelWaitMs,
            },
            reply: new Reply(queue),
            purpose: options.purpose,
        });
        yield* queue;
    }
    modalities() {
        return this.deps.readImage ? ["text", "image"] : ["text"];
    }
    async loadImages(options) {
        const out = new Map();
        const read = this.deps.readImage;
        if (!read)
            return out;
        await Promise.all(imageRefs(options).map(async (ref) => {
            const id = String(ref.attachmentId);
            let image = this.images.get(id);
            if (!image) {
                try {
                    image = await read(ref, options.signal);
                }
                catch (err) {
                    debug(`image ${id} unreadable: ${err instanceof Error ? err.message : String(err)}`);
                }
                if (image) {
                    this.images.set(id, image);
                    if (this.images.size > IMAGE_CACHE_SIZE) {
                        const oldest = this.images.keys().next().value;
                        if (oldest !== undefined)
                            this.images.delete(oldest);
                    }
                }
            }
            if (image)
                out.set(id, image);
        }));
        return out;
    }
    /** Catalog entry for a model id; unknown ids still route, without Cursor params. */
    async find(id) {
        const catalogId = resolveModelId(id);
        return (await this.models()).find((m) => m.id === catalogId);
    }
    /**
     * Message of the newest failed catalog fetch, already sanitized. The plugin page shows it
     * instead of the keyless fallback so a rejected key is never mistaken for an empty catalog.
     */
    catalogError() {
        return this.lastCatalogError;
    }
    async models() {
        const apiKey = await this.deps.resolveApiKey();
        const fingerprint = keyFingerprint(apiKey);
        const c = this.catalog;
        if (c && fingerprint === c.keyFingerprint) {
            const ttl = c.live ? CATALOG_TTL_MS : CATALOG_RETRY_MS;
            if (Date.now() - c.at < ttl)
                return c.models;
        }
        this.loading ??= this.load().finally(() => (this.loading = undefined));
        return this.loading;
    }
    async load() {
        let models = [];
        let apiKey;
        let error;
        try {
            apiKey = await this.deps.resolveApiKey();
            if (apiKey)
                models = (await this.deps.listModels({ apiKey })) ?? [];
        }
        catch (err) {
            error = describeCatalogError(err, apiKey);
            debug(`catalog failed: ${error || (err instanceof Error ? err.message : String(err))}`);
        }
        const live = models.length > 0;
        if (live && apiKey) {
            const modelId = models.find((m) => m.id === "default")?.id ?? models[0].id;
            this.deps.prewarm?.({ apiKey, modelId });
        }
        this.lastCatalogError = error;
        this.catalog = {
            models: live ? models : FALLBACK_MODELS,
            live,
            keyFingerprint: keyFingerprint(apiKey),
            at: Date.now(),
        };
        try {
            this.deps.onCatalogRefreshed?.(this.catalog.models, error);
        }
        catch (err) {
            debug(`catalog publish failed: ${err instanceof Error ? err.message : String(err)}`);
        }
        return this.catalog.models;
    }
}
export { PROVIDER_ID };
