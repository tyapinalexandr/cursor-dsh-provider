/**
 * Ephemeral plugin-page catalog published through volatile Config fields (not persisted in profile/export).
 */
import type { Volatile } from "@deepseek-ai/cordis";
import { createVolatile, deepEqual, isVolatile, updateVolatile, volatileEntries } from "@deepseek-ai/cosmokit";

import {
  modelDiscoveryExtras,
  modelNames,
  type CatalogModel,
} from "./models.ts";

export type LiveCatalogStatus = "loading" | "ready" | "error";

export interface PublishedCatalogRow {
  id: string;
  name: string;
  contextTiers?: string[];
  hasFast?: boolean;
}

export interface LiveCatalogVolatileRefs {
  liveCatalog?: Volatile<PublishedCatalogRow[]>;
  liveCatalogStatus?: Volatile<LiveCatalogStatus>;
  /** Sanitized reason of the newest failed fetch; empty when the last fetch succeeded. */
  liveCatalogError?: Volatile<string>;
}

export function catalogRowsFromModels(models: readonly CatalogModel[]): PublishedCatalogRow[] {
  const names = modelNames([...models]);
  return models.map((model) => {
    const extra = modelDiscoveryExtras(model);
    const row: PublishedCatalogRow = {
      id: model.id,
      name: names.get(model.id) ?? model.displayName ?? model.id,
    };
    if (extra.contextTiers.length > 1) row.contextTiers = [...extra.contextTiers];
    if (extra.hasFast) row.hasFast = true;
    return row;
  });
}

/** Volatile refs bound to the plugin row config the settings form reads (`effectiveConfig`). */
export function liveCatalogVolatileRefs(configRoot: unknown): LiveCatalogVolatileRefs {
  const out: LiveCatalogVolatileRefs = {};
  if (configRoot === undefined || configRoot === null) return out;
  for (const { path, ref } of volatileEntries(configRoot)) {
    if (path.length === 1 && path[0] === "liveCatalog") {
      out.liveCatalog = ref as Volatile<PublishedCatalogRow[]>;
    } else if (path.length === 1 && path[0] === "liveCatalogStatus") {
      out.liveCatalogStatus = ref as Volatile<LiveCatalogStatus>;
    } else if (path.length === 1 && path[0] === "liveCatalogError") {
      out.liveCatalogError = ref as Volatile<string>;
    }
  }
  return out;
}

/** Match settings `plainConfig`: unwrap volatile refs for form snapshots. */
export function plainConfigForFormSnapshot(value: unknown): unknown {
  if (isVolatile(value)) return plainConfigForFormSnapshot(value.get());
  if (Array.isArray(value)) return value.map((item) => plainConfigForFormSnapshot(item));
  if (value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, plainConfigForFormSnapshot(child)]),
    );
  }
  return value;
}

/** Shape of `form.getSnapshot().value` fields the plugin page reads for the catalog. */
export function formCatalogSnapshotValue(configRoot: unknown): {
  liveCatalog?: PublishedCatalogRow[];
  liveCatalogStatus?: LiveCatalogStatus;
  liveCatalogError?: string;
} {
  const plain = plainConfigForFormSnapshot(configRoot);
  if (plain === null || typeof plain !== "object" || Array.isArray(plain)) return {};
  const record = plain as Record<string, unknown>;
  const liveCatalog = record.liveCatalog;
  const liveCatalogStatus = record.liveCatalogStatus;
  const liveCatalogError = record.liveCatalogError;
  return {
    ...(Array.isArray(liveCatalog) ? { liveCatalog: liveCatalog as PublishedCatalogRow[] } : {}),
    ...(liveCatalogStatus === "loading" || liveCatalogStatus === "ready" || liveCatalogStatus === "error"
      ? { liveCatalogStatus }
      : {}),
    ...(typeof liveCatalogError === "string" && liveCatalogError ? { liveCatalogError } : {}),
  };
}

function writeVolatile<T>(ref: Volatile<T> | undefined, value: T): void {
  if (!isVolatile(ref)) return;
  updateVolatile(ref, createVolatile(value));
}

/** Whether volatile snapshots already match the catalog publish candidate. */
export function liveCatalogPublishNeeded(
  configRoot: unknown,
  models: readonly CatalogModel[],
  status: LiveCatalogStatus,
  error = "",
): boolean {
  const { liveCatalog, liveCatalogStatus, liveCatalogError } = liveCatalogVolatileRefs(configRoot);
  const rows = catalogRowsFromModels(models);
  if (isVolatile(liveCatalogStatus) && liveCatalogStatus.get() !== status) return true;
  if (isVolatile(liveCatalog) && !deepEqual(liveCatalog.get(), rows, true)) return true;
  if (isVolatile(liveCatalogError) && (liveCatalogError.get() ?? "") !== error) return true;
  return false;
}

/**
 * Commit catalog rows and status into volatile refs on `configRoot` when they differ.
 * @returns whether any volatile reference was updated.
 */
export function publishLiveCatalogState(
  configRoot: unknown,
  models: readonly CatalogModel[],
  status: LiveCatalogStatus,
  error = "",
): boolean {
  if (!liveCatalogPublishNeeded(configRoot, models, status, error)) return false;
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
export function publishLiveCatalogIfChanged(
  configRoot: unknown,
  models: readonly CatalogModel[],
  status: LiveCatalogStatus,
  error = "",
  onPublished?: () => void,
): boolean {
  if (!publishLiveCatalogState(configRoot, models, status, error)) return false;
  onPublished?.();
  return true;
}
