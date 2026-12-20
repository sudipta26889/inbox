import { createHash } from "node:crypto";

/**
 * Goes into tool args for executed values the args do not list: the gate key
 * is built from the args, so two different calls must not share one approval.
 */
export function paramsHash(params: unknown) {
  // Through JSON first, so a Date counts by its value
  const json = canonicalJson(JSON.parse(JSON.stringify(params)));
  return createHash("sha256").update(json).digest("hex").slice(0, 16);
}

/** Key order, `undefined` and `null` entries ignored; array order kept. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value));
}

function canonicalize(value: unknown): unknown {
  if (value === undefined || value === null) return null;
  if (Array.isArray(value)) return value.map(canonicalize);
  if (typeof value === "object")
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, entry]) => entry !== undefined && entry !== null)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, entry]) => [key, canonicalize(entry)]),
    );
  return value;
}
