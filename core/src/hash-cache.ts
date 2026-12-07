/**
 * Stat+inode+racily-clean SHA-256 hash cache and zero-copy reflink file copy.
 * Design inspired by agentnativeinc/v2 (MIT); clean-room Node 22 TypeScript with zero deps.
 */
import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { readJson, writeJsonAtomic } from "./fs/atomic.ts";

export type HashCacheEntry = {
  sha256: string;
  size: number;
  mtimeNs: string;
  ctimeNs: string;
  ino: string;
  racy: boolean;
};

type CacheDisk = {
  version: 1;
  entries: Record<string, HashCacheEntry>;
};

export type HashCacheStats = {
  hits: number;
  misses: number;
  racyRechecks: number;
};

/**
 * Probe the target filesystem's own current timestamp (nanoseconds) by touching a scratch file.
 * Avoids relying on wall-clock vs filesystem precision mismatches (e.g. FAT 2s steps or NFS skew).
 */
export async function probeDiskClockNs(dir: string): Promise<bigint> {
  await mkdir(dir, { recursive: true });
  const probe = join(dir, `.mostudio-clock.${process.pid}.${Math.random().toString(16).slice(2, 8)}`);
  try {
    await writeFile(probe, "");
    const st = await stat(probe, { bigint: true });
    return st.mtimeNs;
  } finally {
    await rm(probe, { force: true }).catch(() => {});
  }
}

async function sha256File(filePath: string): Promise<string> {
  const hash = createHash("sha256");
  try {
    for await (const chunk of createReadStream(filePath)) hash.update(chunk as Buffer);
  } catch (err) {
    throw new Error(`hashCache: cannot read ${filePath}: ${(err as Error).message}`, { cause: err });
  }
  return hash.digest("hex");
}

/**
 * Persistent content hash cache keyed by resolved path with (size, mtimeNs, ctimeNs, ino)
 * validation and Git-style racily-clean protection against same-tick overwrites.
 */
export class HashCache {
  readonly cachePath: string;
  private entries: Record<string, HashCacheEntry>;
  private diskClockNs: bigint | null = null;
  private dirty = false;
  readonly stats: HashCacheStats = { hits: 0, misses: 0, racyRechecks: 0 };

  private constructor(cachePath: string, entries: Record<string, HashCacheEntry>) {
    this.cachePath = resolve(cachePath);
    this.entries = entries;
  }

  static async open(cachePath: string): Promise<HashCache> {
    const raw = await readJson<CacheDisk>(cachePath);
    const entries = raw && raw.version === 1 && raw.entries && typeof raw.entries === "object"
      ? { ...raw.entries }
      : {};
    return new HashCache(cachePath, entries);
  }

  /** Capture a fresh disk clock for the current scan (call once per scan or automatically on first hash). */
  async refreshClock(): Promise<bigint> {
    this.diskClockNs = await probeDiskClockNs(dirname(this.cachePath));
    return this.diskClockNs;
  }

  async hashFile(filePath: string): Promise<string> {
    const abs = resolve(filePath);
    const clockNs = this.diskClockNs ?? (await this.refreshClock());
    const st = await stat(abs, { bigint: true });
    const size = Number(st.size);
    const mtimeNs = st.mtimeNs.toString();
    const ctimeNs = st.ctimeNs.toString();
    const ino = st.ino.toString();

    const prev = this.entries[abs];
    const statMatches =
      prev !== undefined &&
      prev.size === size &&
      prev.mtimeNs === mtimeNs &&
      prev.ctimeNs === ctimeNs &&
      prev.ino === ino;

    const isRacyNow = st.mtimeNs >= clockNs;

    if (statMatches && !prev.racy && !isRacyNow) {
      this.stats.hits += 1;
      return prev.sha256;
    }

    if (statMatches && (prev.racy || isRacyNow)) {
      this.stats.racyRechecks += 1;
    } else {
      this.stats.misses += 1;
    }

    const digest = await sha256File(abs);
    this.entries[abs] = { sha256: digest, size, mtimeNs, ctimeNs, ino, racy: isRacyNow };
    this.dirty = true;
    return digest;
  }

  async save(): Promise<void> {
    if (!this.dirty) return;
    await writeJsonAtomic(this.cachePath, { version: 1, entries: this.entries } satisfies CacheDisk);
    this.dirty = false;
  }
}

export type CopyMode = "reflink" | "copy";

/**
 * Copy a media file using OS copy-on-write reflink (APFS clonefile on macOS, FICLONE on Linux btrfs/XFS)
 * when the filesystem supports it, transparently falling back to a byte copy on ext4/exFAT/cross-device.
 */
export async function copyReflink(src: string, dest: string): Promise<{ mode: CopyMode }> {
  await mkdir(dirname(dest), { recursive: true });
  try {
    await copyFile(src, dest, constants.COPYFILE_FICLONE_FORCE);
    return { mode: "reflink" };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOTSUP" || code === "EOPNOTSUPP" || code === "EXDEV" || code === "EINVAL" || code === "ENOSYS") {
      await copyFile(src, dest);
      return { mode: "copy" };
    }
    throw err;
  }
}
