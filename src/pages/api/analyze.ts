import type { APIRoute } from 'astro';
import { guard, json } from '../../lib/server/guard';
import { analyzePlace, type Prefs } from '../../lib/server/analyze';
import { profileFromBody } from '../../lib/dishes';
import { priceLevel } from '../../lib/server/fairprice';

/** POST {placeId, prefs, query?} → the full AI check of one place (see analyzePlace), with prices in the user's currency. Needs the access code. */
export const POST: APIRoute = async ({ request }) => {
  const blocked = guard(request, 'analyze', 20);
  if (blocked) return blocked;
  const b = await request.json().catch(() => ({}));
  const placeId = String(b.placeId ?? '');
  if (!/^[A-Za-z0-9_-]{10,200}$/.test(placeId)) return json({ error: 'placeId required' }, 400);
  const p = b.prefs ?? {};
  const prefs: Prefs = {
    notes: String(p.notes ?? '').slice(0, 500),
    homeCurrency: String(p.homeCurrency ?? 'EUR').slice(0, 3),
    partySize: Math.max(1, Math.min(20, Number(p.partySize) || 2)),
    chinese: p.chinese !== false,
    ...profileFromBody(p), // diet (legacy strings migrated), allergies + severity, spice
  };
  try {
    const a = await analyzePlace(placeId, prefs, String(b.query ?? '').slice(0, 200));
    // Computed per response (no AI): how the menu compares to typical local prices, null with < 3 matches.
    return json({ ...a, priceLevel: priceLevel(a.menu) });
  } catch (e: any) {
    console.error('analyze failed', e);
    return json({ error: `Analysis failed: ${e?.message ?? e}` }, 502);
  }
};
