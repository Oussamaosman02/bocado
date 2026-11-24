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

/** JSON cache with TTL; concurrent callers for the same key share one in-flight promise. */
const inflight = new Map<string, Promise<unknown>>();

export async function cached<T>(ns: string, key: string, ttlMs: number, fn: () => Promise<T>): Promise<T> {
  const raw = await getFile(ns, key);
  if (raw) {
    try {
      const { t, v } = JSON.parse(raw.toString());
      if (Date.now() - t < ttlMs) return v as T;
    } catch {
      /* corrupt entry: refetch */
    }
  }
  const id = `${ns}/${key}`;
  const running = inflight.get(id);
  if (running) return running as Promise<T>;
  const p = (async () => {
    try {
      const v = await fn();
      await putFile(ns, key, JSON.stringify({ t: Date.now(), v }));
      return v;
    } finally {
      inflight.delete(id);
    }
  })();
  inflight.set(id, p);
  return p;
}

export const HOUR = 3600_000;
export const DAY = 24 * HOUR;
