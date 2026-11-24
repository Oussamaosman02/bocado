import { timingSafeEqual } from 'node:crypto';
import { env } from './env';

/** Shared access code (APP_PASSWORD) — the API spends real money, keep strangers out. */
export function authorized(req: Request): boolean {
  const pw = env.appPassword();
  if (!pw) return true; // local dev
  const got = req.headers.get('x-app-key') ?? '';
  const a = Buffer.from(got);
  const b = Buffer.from(pw);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Per-key sliding window limiter (in memory; one container). */
const hits = new Map<string, number[]>();
export function rateLimited(key: string, max: number, windowMs: number): boolean {
  const now = Date.now();
  const arr = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
  arr.push(now);
  hits.set(key, arr);
  return arr.length > max;
}

export const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...headers } });

export function guard(req: Request, bucket: string, max: number, windowMs = 60_000): Response | null {
  if (!authorized(req)) return json({ error: 'Wrong or missing access code' }, 401);
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0].trim() ?? 'local';
  if (rateLimited(`${bucket}:${ip}`, max, windowMs)) return json({ error: 'Too many requests, slow down a bit' }, 429);
  return null;
}
