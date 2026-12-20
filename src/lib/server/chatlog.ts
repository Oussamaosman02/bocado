import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { env } from './env';

/** Debug log of each chat turn (question, tools, answer or error, conv + job ids) under DATA_DIR/chatlog, one file per day. */
export async function logTurn(entry: Record<string, unknown>) {
  try {
    const dir = path.join(env.dataDir(), 'chatlog');
    await mkdir(dir, { recursive: true });
    await appendFile(path.join(dir, `${new Date().toISOString().slice(0, 10)}.jsonl`), JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
  } catch (e) {
    console.warn('chat log failed', e);
  }
}

/** Same question again in the same chat within 10 min: the first answer failed or did not help. */
const lastAsk = new Map<string, { q: string; at: number }>();
export function isRepeat(conv: string | undefined, q: string): boolean {
  if (!conv) return false;
  const norm = q.toLowerCase().replace(/\s+/g, ' ').trim();
  const now = Date.now();
  const prev = lastAsk.get(conv);
  lastAsk.set(conv, { q: norm, at: now });
  if (lastAsk.size > 5000) for (const [k, v] of lastAsk) if (now - v.at > 10 * 60_000) lastAsk.delete(k);
  return !!prev && prev.q === norm && now - prev.at < 10 * 60_000;
}
