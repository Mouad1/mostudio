import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { copyReflink, HashCache } from "./hash-cache.ts";
import { hashFiles } from "./hash.ts";

describe("HashCache & copyReflink (P3)", () => {
  let dir: string;

  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "mostudio-p3-"));
  });

  after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("caches sha256 across scans using stat+inode and persists atomically", async () => {
    const file = join(dir, "clip.bin");
    const cacheFile = join(dir, "cache", "hashcache.json");
    await writeFile(file, "footage-bytes-v1");
    // Backdate mtime by 10s so the file is clearly older than the disk clock (non-racy)
    const past = new Date(Date.now() - 10_000);
    await utimes(file, past, past);

    const cache1 = await HashCache.open(cacheFile);
    const d1 = await cache1.hashFile(file);
    assert.equal(cache1.stats.misses, 1);
    assert.equal(cache1.stats.hits, 0);
    await cache1.save();

    // Reloading from disk hits immediately without re-hashing
    const cache2 = await HashCache.open(cacheFile);
    const d2 = await cache2.hashFile(file);
    assert.equal(d2, d1);
    assert.equal(cache2.stats.hits, 1);
    assert.equal(cache2.stats.misses, 0);

    // Same-size overwrite changes ctime/mtime and invalidates the cache
    await writeFile(file, "footage-bytes-v2");
    await utimes(file, past, past); // even with restored mtime, ctime changes on POSIX!
    const d3 = await cache2.hashFile(file);
    assert.notEqual(d3, d1);
    assert.equal(cache2.stats.misses, 1);
  });

  it("re-checks racily-clean files whose mtime is at or after the disk clock", async () => {
    const file = join(dir, "fresh.bin");
    const cacheFile = join(dir, "cache", "racy.json");
    await writeFile(file, "initial");
    // Set mtime slightly in the future so it is guaranteed >= diskClockNs
    const future = new Date(Date.now() + 60_000);
    await utimes(file, future, future);

    const cache = await HashCache.open(cacheFile);
    const d1 = await cache.hashFile(file);
    assert.equal(cache.stats.misses, 1);

    // Second scan sees racy entry -> rechecks rather than trusting cached hash
    const d2 = await cache.hashFile(file);
    assert.equal(d2, d1);
    assert.equal(cache.stats.racyRechecks, 1);
    assert.equal(cache.stats.hits, 0);
  });

  it("integrates cleanly with hashFiles() and produces deterministic composite digests", async () => {
    const a = join(dir, "a.txt");
    const b = join(dir, "b.txt");
    await writeFile(a, "alpha");
    await writeFile(b, "beta");
    const past = new Date(Date.now() - 10_000);
    await utimes(a, past, past);
    await utimes(b, past, past);

    const cache = await HashCache.open(join(dir, "cache", "composite.json"));
    const h1 = await hashFiles([b, a], { pace: "tight" }, { cache });
    const h2 = await hashFiles([a, b], { pace: "tight" }, { cache });
    assert.equal(h1, h2);
    assert.equal(cache.stats.hits, 2);

    // Changing params changes the digest without re-reading files
    const h3 = await hashFiles([a, b], { pace: "loose" }, { cache });
    assert.notEqual(h3, h1);
    assert.equal(cache.stats.hits, 4);
  });

  it("copyReflink produces byte-identical output and reports reflink or copy mode", async () => {
    const src = join(dir, "master.mp4");
    const dst = join(dir, "nested", "copy.mp4");
    const payload = Buffer.from("synthetic-media-payload-1234567890");
    await writeFile(src, payload);

    const { mode } = await copyReflink(src, dst);
    assert.ok(mode === "reflink" || mode === "copy");
    assert.deepEqual(await readFile(dst), payload);
  });
});
