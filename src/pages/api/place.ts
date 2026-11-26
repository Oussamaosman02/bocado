import type { APIRoute } from 'astro';
import { guard, json } from '../../lib/server/guard';
import { placeProfile, placeSignals, profileReviews } from '../../lib/server/places';

/** In-app place profile: details (photos, hours, phone, busyness, menu photos) + top reviews. ~$0.0003, cached. */
export const GET: APIRoute = async ({ request, url }) => {
  const blocked = guard(request, 'place', 40);
  if (blocked) return blocked;
  const id = url.searchParams.get('id') ?? '';
  if (!/^[A-Za-z0-9_-]{10,200}$/.test(id)) return json({ error: 'id required' }, 400);
  try {
    if (url.searchParams.get('part') === 'reviews') return json({ reviews: await profileReviews(id) });
    // Closure + scam checks from cached details/reviews (+1 cached keyword search, ~$0.002 first time).
    if (url.searchParams.get('part') === 'signals') return json(await placeSignals(id));
    return json(await placeProfile(id));
  } catch (e: any) {
    console.error('place failed', e);
    return json({ error: `Could not load this place: ${e?.message ?? e}` }, 502);
  }
};
