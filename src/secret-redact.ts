/**
 * Minimal structural secret redaction for tests (mirrors DSH settings redact.ts).
 * `role('secret')` fields drop out of the value; presence is recorded separately.
 */
import type Schema from "@deepseek-ai/schemastery";

export interface RedactedSecret {
  path: string[];
  set: boolean;
}

export interface RedactedValue {
  value: unknown;
  secrets: RedactedSecret[];
}

interface SchemaNode {
  type?: string;
  meta?: { role?: unknown };
  dict?: Record<string, SchemaNode>;
  inner?: SchemaNode;
  list?: SchemaNode[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function walk(node: SchemaNode | undefined, value: unknown, path: string[], secrets: RedactedSecret[]): unknown {
  if (node === undefined) return value;
  if (node.meta?.role === "secret") {
    secrets.push({ path, set: value !== undefined });
    return undefined;
  }
  switch (node.type) {
    case "object": {
      const properties = node.dict ?? {};
      const source = isRecord(value) ? value : undefined;
      const rebuilt: Record<string, unknown> = {};
      if (source !== undefined) {
        for (const [key, entry] of Object.entries(source)) {
          if (key in properties) continue;
          rebuilt[key] = entry;
        }
      }
      for (const [key, child] of Object.entries(properties)) {
        const stripped = walk(child, source?.[key], [...path, key], secrets);
        if (stripped !== undefined) rebuilt[key] = stripped;
      }
      return source === undefined && Object.keys(rebuilt).length === 0 ? value : rebuilt;
    }
    case "dict": {
      if (!isRecord(value)) return value;
      const rebuilt: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value)) {
        const stripped = walk(node.inner, entry, [...path, key], secrets);
        if (stripped !== undefined) rebuilt[key] = stripped;
      }
      return rebuilt;
    }
    case "array": {
      if (!Array.isArray(value)) return value;
      return value.map((entry, index) => walk(node.inner, entry, [...path, String(index)], secrets));
    }
    case "union":
    case "intersect":
      return (node.list ?? []).reduce((current, child) => walk(child, current, path, secrets), value);
    case "transform":
      return walk(node.inner, value, path, secrets);
    default:
      return value;
  }
}

/** Remove schema-declared secrets from a detached config value. */
export function redactSecrets(schema: Schema<unknown>, value: unknown): RedactedValue {
  const secrets: RedactedSecret[] = [];
  const stripped = walk(schema as unknown as SchemaNode, value, [], secrets);
  const positions = new Map<string, RedactedSecret>();
  for (const secret of secrets) {
    const key = JSON.stringify(secret.path);
    const previous = positions.get(key);
    positions.set(key, { ...secret, set: secret.set || previous?.set === true });
  }
  return { value: stripped, secrets: [...positions.values()] };
}
