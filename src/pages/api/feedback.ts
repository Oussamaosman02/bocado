import type { APIRoute } from 'astro';
import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { guard, json } from '../../lib/server/guard';
import { env } from '../../lib/server/env';

/** 👍 / 👎 on an AI answer: one JSONL line per vote under DATA_DIR/feedback/YYYY-MM-DD.jsonl. */
export const POST: APIRoute = async ({ request }) => {
  const blocked = guard(request, 'feedback', 30);
  if (blocked) return blocked;
  if (Number(request.headers.get('content-length') || 0) > 20_000) return json({ error: 'Too large' }, 413);
  const b = await request.json().catch(() => null);
  if (!b || typeof b !== 'object') return json({ error: 'Invalid JSON' }, 400);
  const vote = b.vote === 'up' || b.vote === 'down' ? b.vote : b.vote == null || b.vote === 'none' ? 'none' : null;
  if (!vote) return json({ error: 'vote must be up, down or none' }, 400);
  const str = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : '');
  const line = { at: new Date().toISOString(), ref: str(b.ref, 80), vote, q: str(b.q, 2000), answer: str(b.answer, 2000), note: str(b.note, 500), convTitle: str(b.convTitle, 120) };
  try {
    const dir = path.join(env.dataDir(), 'feedback');
    await mkdir(dir, { recursive: true });
    await appendFile(path.join(dir, `${line.at.slice(0, 10)}.jsonl`), JSON.stringify(line) + '\n');
  } catch (e) {
    console.warn('feedback write failed', e);
    return json({ error: 'Could not save feedback' }, 500);
  }
  return json({ ok: true });
};
