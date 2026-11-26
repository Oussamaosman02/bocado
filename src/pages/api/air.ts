import type { APIRoute } from 'astro';
import { guard, json } from '../../lib/server/guard';
import { airQuality } from '../../lib/server/air';

/** GET ?lat&lon → { air: Air | null } (Open-Meteo model estimate, cached 30 min per ~2 km cell). */
export const GET: APIRoute = async ({ request, url }) => {
  const blocked = guard(request, 'air', 30);
  if (blocked) return blocked;
  const lat = Number(url.searchParams.get('lat'));
  const lon = Number(url.searchParams.get('lon'));
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return json({ error: 'lat and lon required' }, 400);
  try {
    return json({ air: await airQuality(lat, lon) }, 200, { 'cache-control': 'private, max-age=900' });
  } catch (e: any) {
    console.error('air failed', e);
    return json({ error: `Air quality unavailable: ${e?.message ?? e}` }, 502);
  }
};
