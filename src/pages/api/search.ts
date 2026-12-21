import type { APIRoute } from 'astro';
import { guard, json } from '../../lib/server/guard';
import { searchPlaces } from '../../lib/server/places';

/** POST {q, lat, lon, openNow?, multilingual?, cc?} → places ranked for that spot (see searchPlaces). Needs the access code. */
export const POST: APIRoute = async ({ request }) => {
  const blocked = guard(request, 'search', 30);
  if (blocked) return blocked;
  const b = await request.json().catch(() => ({}));
  const q = String(b.q ?? '').trim().slice(0, 200);
  const lat = Number(b.lat);
  const lon = Number(b.lon);
  if (!q || !Number.isFinite(lat) || !Number.isFinite(lon)) return json({ error: 'q, lat and lon are required' }, 400);
  try {
    const r = await searchPlaces({ q, lat, lon, openNow: !!b.openNow, multilingual: b.multilingual !== false, cc: /^[a-z]{2}$/i.test(b.cc ?? '') ? b.cc : undefined });
    return json(r);
  } catch (e: any) {
    console.error('search failed', e);
    return json({ error: `Search failed: ${e?.message ?? e}` }, 502);
  }
};
