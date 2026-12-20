import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { env } from './env';

/** Tiny file-backed store. Everything lives under DATA_DIR (a Docker volume in production). */

export function hash(input: unknown): string {
  return createHash('sha1').update(typeof input === 'string' ? input : JSON.stringify(input)).digest('hex').slice(0, 20);
}

function fileFor(ns: string, key: string, ext = 'json') {
  return path.join(env.dataDir(), ns, `${key.replace(/[^a-zA-Z0-9_-]/g, '_')}.${ext}`);
}

export async function putFile(ns: string, key: string, data: Buffer | string, ext = 'json') {
  const f = fileFor(ns, key, ext);
  await mkdir(path.dirname(f), { recursive: true });
  await writeFile(f, data);
  return f;
}

export async function getFile(ns: string, key: string, ext = 'json'): Promise<Buffer | null> {
  try {
    return await readFile(fileFor(ns, key, ext));
  } catch {
    return null;
  }
}

/** JSON cache with TTL; concurrent callers for the same key share one in-flight promise.
 * ttlFor lets a value pick a shorter life (e.g. a partial result); the TTL each caller passes still caps it. */
const inflight = new Map<string, Promise<unknown>>();

export async function cached<T>(ns: string, key: string, ttlMs: number, fn: () => Promise<T>, opts: { ttlFor?: (v: T) => number } = {}): Promise<T> {
  const hit = await peek<T>(ns, key, ttlMs);
  if (hit) return hit.v;
  const id = `${ns}/${key}`;
  const running = inflight.get(id);
  if (running) return running as Promise<T>;
  const p = (async () => {
    try {
      const v = await fn();
      const ttl = opts.ttlFor?.(v);
      await putFile(ns, key, JSON.stringify({ t: Date.now(), v, ttl: ttl != null && Number.isFinite(ttl) ? ttl : undefined }));
      return v;
    } finally {
      inflight.delete(id);
    }
  })();
  inflight.set(id, p);
  return p;
}

/** Read a cache entry without fetching: null when missing, corrupt or older than maxAgeMs. Default: any age (stale data, ignoring the entry's own ttl). */
export async function peek<T>(ns: string, key: string, maxAgeMs = Infinity): Promise<{ v: T; age: number } | null> {
  const raw = await getFile(ns, key);
  if (!raw) return null;
  try {
    const { t, v, ttl } = JSON.parse(raw.toString());
    const age = Date.now() - t;
    return maxAgeMs === Infinity || age < Math.min(maxAgeMs, typeof ttl === 'number' ? ttl : Infinity) ? { v: v as T, age } : null;
  } catch {
    return null; // corrupt entry: refetch
  }
}

/** Resolve with p, or with fallback after ms (p keeps running, e.g. to land in the cache for next time). Never rejects. */
export function within<T, F = T>(p: Promise<T>, ms: number, fallback: F): Promise<T | F> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    p.catch(() => fallback),
    new Promise<F>((ok) => { timer = setTimeout(() => ok(fallback), Math.max(0, ms)); }),
  ]).finally(() => clearTimeout(timer));
}

export const MIN = 60_000;
export const HOUR = 3600_000;
export const DAY = 24 * HOUR;
