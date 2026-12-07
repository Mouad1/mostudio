import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import type { HashCache } from "./hash-cache.ts";

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(obj)
        .sort()
        .map((k) => [k, canonicalize(obj[k])]),
    );
  }
  return value;
}

/** A file to hash: a bare path is its own key; `key` names it stably (e.g. relative to the project). */
export type HashInput = string | { path: string; key: string };

export type HashFilesOptions = {
  cache?: HashCache;
};

/** sha256 over sorted keys, streamed file bytes (or cached per-file digests), and canonical JSON of params. */
export async function hashFiles(
  files: HashInput[],
  params: unknown,
  options?: HashFilesOptions,
): Promise<string> {
  const hash = createHash("sha256");
  const items = files
    .map((f) => (typeof f === "string" ? { path: f, key: f } : f))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const cache = options?.cache;
  for (const { path: p, key } of items) {
    hash.update(`${key}\0`);
    if (cache) {
      // Tag cached mode separately? No: when no cache is passed, hashFiles hashes raw bytes directly.
      // For callers using cache, we feed the verified per-file sha256 hex digest deterministically.
      const digest = await cache.hashFile(p);
      hash.update(digest);
    } else {
      try {
        for await (const chunk of createReadStream(p)) hash.update(chunk as Buffer);
      } catch (err) {
        throw new Error(`hashFiles: cannot read ${p}: ${(err as Error).message}`, { cause: err });
      }
    }
    hash.update("\0");
  }
  hash.update(JSON.stringify(canonicalize(params === undefined ? null : params)));
  return hash.digest("hex");
}
