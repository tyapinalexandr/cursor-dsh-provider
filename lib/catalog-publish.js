import { createVolatile, deepEqual, isVolatile, updateVolatile, volatileEntries } from "@deepseek-ai/cosmokit";
import { modelDiscoveryExtras, modelNames, } from "./models.js";
export function catalogRowsFromModels(models) {
    const names = modelNames([...models]);
    return models.map((model) => {
        const extra = modelDiscoveryExtras(model);
        const row = {
            id: model.id,
            name: names.get(model.id) ?? model.displayName ?? model.id,
        };
        if (extra.contextTiers.length > 1)
            row.contextTiers = [...extra.contextTiers];
        if (extra.hasFast)
            row.hasFast = true;
        return row;
    });
}
/** Volatile refs bound to the plugin row config the settings form reads (`effectiveConfig`). */
export function liveCatalogVolatileRefs(configRoot) {
    const out = {};
    if (configRoot === undefined || configRoot === null)
        return out;
    for (const { path, ref } of volatileEntries(configRoot)) {
        if (path.length === 1 && path[0] === "liveCatalog") {
            out.liveCatalog = ref;
        }
        else if (path.length === 1 && path[0] === "liveCatalogStatus") {
            out.liveCatalogStatus = ref;
        }
        else if (path.length === 1 && path[0] === "liveCatalogError") {
            out.liveCatalogError = ref;
        }
    }
    return out;
}
/** Match settings `plainConfig`: unwrap volatile refs for form snapshots. */
export function plainConfigForFormSnapshot(value) {
    if (isVolatile(value))
        return plainConfigForFormSnapshot(value.get());
    if (Array.isArray(value))
        return value.map((item) => plainConfigForFormSnapshot(item));
    if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
        return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, plainConfigForFormSnapshot(child)]));
    }
    return value;
}
/** Shape of `form.getSnapshot().value` fields the plugin page reads for the catalog. */
export function formCatalogSnapshotValue(configRoot) {
    const plain = plainConfigForFormSnapshot(configRoot);
    if (plain === null || typeof plain !== "object" || Array.isArray(plain))
        return {};
    const record = plain;
    const liveCatalog = record.liveCatalog;
    const liveCatalogStatus = record.liveCatalogStatus;
    const liveCatalogError = record.liveCatalogError;
    return {
        ...(Array.isArray(liveCatalog) ? { liveCatalog: liveCatalog } : {}),
        ...(liveCatalogStatus === "loading" || liveCatalogStatus === "ready" || liveCatalogStatus === "error"
            ? { liveCatalogStatus }
            : {}),
        ...(typeof liveCatalogError === "string" && liveCatalogError ? { liveCatalogError } : {}),
    };
}
function writeVolatile(ref, value) {
    if (!isVolatile(ref))
        return;
    updateVolatile(ref, createVolatile(value));
}
/** Whether volatile snapshots already match the catalog publish candidate. */
export function liveCatalogPublishNeeded(configRoot, models, status, error = "") {
    const { liveCatalog, liveCatalogStatus, liveCatalogError } = liveCatalogVolatileRefs(configRoot);
    const rows = catalogRowsFromModels(models);
    if (isVolatile(liveCatalogStatus) && liveCatalogStatus.get() !== status)
        return true;
    if (isVolatile(liveCatalog) && !deepEqual(liveCatalog.get(), rows, true))
        return true;
    if (isVolatile(liveCatalogError) && (liveCatalogError.get() ?? "") !== error)
        return true;
    return false;
}
/**
 * Commit catalog rows and status into volatile refs on `configRoot` when they differ.
 * @returns whether any volatile reference was updated.
 */
export function publishLiveCatalogState(configRoot, models, status, error = "") {
    if (!liveCatalogPublishNeeded(configRoot, models, status, error))
        return false;
    const { liveCatalog, liveCatalogStatus, liveCatalogError } = liveCatalogVolatileRefs(configRoot);
    const rows = catalogRowsFromModels(models);
    writeVolatile(liveCatalog, rows);
    writeVolatile(liveCatalogStatus, status);
    writeVolatile(liveCatalogError, error);
    return true;
}
/**
 * Publish only when the live snapshot would change; invoke `onPublished` after a write.
 * @returns whether volatile state was committed (and `onPublished` ran).
 */
export function publishLiveCatalogIfChanged(configRoot, models, status, error = "", onPublished) {
    if (!publishLiveCatalogState(configRoot, models, status, error))
        return false;
    onPublished?.();
    return true;
}
