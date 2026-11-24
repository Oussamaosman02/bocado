import type { APIRoute } from 'astro';
import { json } from '../../lib/server/guard';
import { rates } from '../../lib/server/rates';

export const GET: APIRoute = async () => {
  try {
    return json(await rates(), 200, { 'cache-control': 'public, max-age=3600' });
  } catch (e: any) {
    return json({ error: String(e?.message ?? e) }, 502);
  }
};
