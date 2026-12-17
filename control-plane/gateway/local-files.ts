import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import * as fsp from "node:fs/promises";

export async function sha256File(p: string): Promise<string> {
  const h = createHash("sha256");
  const fh = await fsp.open(p, "r");
  try {
    const buf = Buffer.alloc(1024 * 1024);
    let pos = 0;
    for (; ;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
      if (!bytesRead) break;
      h.update(buf.subarray(0, bytesRead));
      pos += bytesRead;
    }
  } finally {
    await fh.close();
  }
  return h.digest("hex");
}

export interface CachedSha256Result {
  sha256: string;
  size: number;
  mtimeMs: number;
  mtimeNs: bigint;
}

interface ShaCacheEntry extends CachedSha256Result {
  dev: bigint;
  ino: bigint;
  sizeBig: bigint;
  ctimeNs: bigint;
}

const MAX_SHA_CACHE = 256;
const shaCache = new Map<string, ShaCacheEntry>();

function sameBigStat(
  a: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint },
  b: { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint },
): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

/**
 * Compute and cache a regular file's SHA-256 without symlink TOCTOU or mid-write
 * cache poisoning. Defaults to `followSymlinks: false` (fail-closed on symlinks).
 */
export async function cachedSha256File(
  filePath: string,
  options?: { followSymlinks?: boolean },
): Promise<CachedSha256Result | null> {
  const followSymlinks = options?.followSymlinks === true;
  const cacheKey = `${followSymlinks ? "stat" : "lstat"}:${filePath}`;
  const statFn = followSymlinks ? fsp.stat : fsp.lstat;

  let fastSt: Awaited<ReturnType<typeof fsp.lstat>> & { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint };
  try {
    fastSt = (await statFn(filePath, { bigint: true })) as any;
    if (!fastSt.isFile()) {
      shaCache.delete(cacheKey);
      return null;
    }
  } catch {
    shaCache.delete(cacheKey);
    return null;
  }

  const cached = shaCache.get(cacheKey);
  if (
    cached &&
    cached.dev === fastSt.dev &&
    cached.ino === fastSt.ino &&
    cached.sizeBig === fastSt.size &&
    cached.mtimeNs === fastSt.mtimeNs &&
    cached.ctimeNs === fastSt.ctimeNs
  ) {
    // Refresh LRU order.
    shaCache.delete(cacheKey);
    shaCache.set(cacheKey, cached);
    return { sha256: cached.sha256, size: cached.size, mtimeMs: cached.mtimeMs, mtimeNs: cached.mtimeNs };
  }

  const hasNoFollow = typeof fsConstants.O_NOFOLLOW === "number" && fsConstants.O_NOFOLLOW !== 0;
  const openFlags = fsConstants.O_RDONLY | (!followSymlinks && hasNoFollow ? fsConstants.O_NOFOLLOW : 0);

  for (let attempt = 0; attempt < 2; attempt++) {
    let fh: fsp.FileHandle | undefined;
    try {
      fh = await fsp.open(filePath, openFlags);
      const stBefore = (await fh.stat({ bigint: true })) as any;
      if (!stBefore.isFile()) {
        shaCache.delete(cacheKey);
        return null;
      }
      if (!followSymlinks && !hasNoFollow) {
        const ls = (await fsp.lstat(filePath, { bigint: true })) as any;
        if (!ls.isFile() || ls.dev !== stBefore.dev || ls.ino !== stBefore.ino) {
          shaCache.delete(cacheKey);
          return null;
        }
      }

      const h = createHash("sha256");
      const buf = Buffer.alloc(1024 * 1024);
      let pos = 0;
      for (; ;) {
        const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
        if (!bytesRead) break;
        h.update(buf.subarray(0, bytesRead));
        pos += bytesRead;
      }

      const stAfter = (await fh.stat({ bigint: true })) as any;
      if (!stAfter.isFile()) {
        shaCache.delete(cacheKey);
        return null;
      }
      if (!sameBigStat(stBefore, stAfter)) {
        // File mutated mid-read; retry once without caching partial bytes.
        continue;
      }
      if (!followSymlinks && !hasNoFollow) {
        const lsAfter = (await fsp.lstat(filePath, { bigint: true })) as any;
        if (!lsAfter.isFile() || lsAfter.dev !== stAfter.dev || lsAfter.ino !== stAfter.ino) {
          shaCache.delete(cacheKey);
          return null;
        }
      }

      const sha256 = h.digest("hex");
      const size = Number(stAfter.size);
      const mtimeMs = Number(stAfter.mtimeNs / 1_000_000n);
      const entry: ShaCacheEntry = {
        sha256,
        size,
        mtimeMs,
        mtimeNs: stAfter.mtimeNs,
        dev: stAfter.dev,
        ino: stAfter.ino,
        sizeBig: stAfter.size,
        ctimeNs: stAfter.ctimeNs,
      };
      if (shaCache.has(cacheKey)) {
        shaCache.delete(cacheKey);
      } else if (shaCache.size >= MAX_SHA_CACHE) {
        const oldest = shaCache.keys().next().value;
        if (oldest !== undefined) shaCache.delete(oldest);
      }
      shaCache.set(cacheKey, entry);
      return { sha256, size, mtimeMs, mtimeNs: stAfter.mtimeNs };
    } catch {
      shaCache.delete(cacheKey);
      return null;
    } finally {
      await fh?.close().catch(() => {});
    }
  }
  shaCache.delete(cacheKey);
  return null;
}

/** Clear cached SHA-256 entries (primarily for unit tests). */
export function clearCachedSha256(): void {
  shaCache.clear();
}
