import type { APIRoute } from 'astro';
import { guard, json } from '../../lib/server/guard';
import { cached, getFile, DAY } from '../../lib/server/store';
import { haversineKm, legsFromPoint } from '../../lib/server/routes';

/* Nearest pharmacies / hospitals / clinics from OpenStreetMap (Overpass, free) + walk & Grab times.
   Only rounded coordinates (~100 m) leave the server, with a generic User-Agent; cached 1 day. */

type Kind = 'pharmacy' | 'hospital' | 'clinic';
type OsmPlace = { id: string; kind: Kind; name: string; local?: string; lat: number; lon: number; phone?: string; hours?: string; emergency?: boolean };
export type HealthPlace = OsmPlace & {
  km: number; // straight line
  walkMin: number;
  grabMin: number;
  timeSource: 'osrm' | 'estimate';
  maps: string;
  directions: string;
};

// Public mirrors are often "at capacity": hedge (main first, mirrors after 3 s) and take the first good answer.
const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];

async function overpass(lat: number, lon: number): Promise<OsmPlace[]> {
  const a = `around:3000,${lat},${lon}`;
  const q = `[out:json][timeout:20];(nwr["amenity"~"^(pharmacy|hospital|clinic|doctors)$"](${a});nwr["healthcare"="pharmacy"](${a}););out center tags 300;`;
  const ctl = new AbortController();
  const one = async (url: string, delayMs: number): Promise<OsmPlace[]> => {
    if (delayMs) await new Promise((ok) => setTimeout(ok, delayMs));
    if (ctl.signal.aborted) throw new Error('not needed');
    {
      const res = await fetch(url, { method: 'POST', headers: { 'user-agent': 'Bocado/1.0', 'content-type': 'application/x-www-form-urlencoded' }, body: `data=${encodeURIComponent(q)}`, signal: AbortSignal.any([ctl.signal, AbortSignal.timeout(25_000)]) });
      if (!res.ok) throw new Error(`overpass ${res.status}`);
      const j: any = await res.json();
      const seen = new Set<string>();
      const out: OsmPlace[] = [];
      for (const e of j.elements ?? []) {
        const t = e.tags ?? {};
        const plat = e.lat ?? e.center?.lat;
        const plon = e.lon ?? e.center?.lon;
        if (!Number.isFinite(plat) || !Number.isFinite(plon)) continue;
        const am = t.amenity ?? (t.healthcare === 'pharmacy' ? 'pharmacy' : '');
        const kind: Kind | null = am === 'pharmacy' ? 'pharmacy' : am === 'hospital' ? 'hospital' : am === 'clinic' || am === 'doctors' ? 'clinic' : null;
        if (!kind) continue;
        // Not where you go with food poisoning: dental / psychiatric / cosmetic / vet.
        if (kind !== 'pharmacy' && /psychiatr|dental|dentist|cosmetic|aesthetic|beauty|skin|plastic surg|veterin|animal|ทันตกรรม|จิตเวช|ความงาม/i.test(`${t.name ?? ''} ${t['name:en'] ?? ''} ${t['healthcare:speciality'] ?? ''}`)) continue;
        const en = t['name:en'] || '';
        const name = String(en || t.name || t.brand || (kind === 'pharmacy' ? 'Pharmacy' : kind === 'hospital' ? 'Hospital' : 'Clinic')).slice(0, 80);
        const local = t.name && t.name !== name ? String(t.name).slice(0, 80) : undefined;
        const key = `${kind}|${name.toLowerCase()}|${plat.toFixed(3)}|${plon.toFixed(3)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          id: `${e.type}/${e.id}`,
          kind,
          name,
          local,
          lat: plat,
          lon: plon,
          phone: (t.phone || t['contact:phone'] || undefined)?.slice(0, 40),
          hours: t.opening_hours ? String(t.opening_hours).slice(0, 80) : undefined,
          emergency: t.emergency === 'yes' || undefined,
        });
      }
      return out;
    }
  };
  try {
    return await Promise.any(OVERPASS.map((u, i) => one(u, i * 3_000)));
  } catch (e: any) {
    throw new Error(`OpenStreetMap is busy (${e?.errors?.[0]?.message ?? e}); try again in a minute`);
  } finally {
    ctl.abort();
  }
}

export const GET: APIRoute = async ({ request, url }) => {
  const blocked = guard(request, 'nearby-health', 20);
  if (blocked) return blocked;
  const lat = Number(url.searchParams.get('lat'));
  const lon = Number(url.searchParams.get('lon'));
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return json({ error: 'lat and lon required' }, 400);
  const o = { lat: Math.round(lat * 1000) / 1000, lon: Math.round(lon * 1000) / 1000 };
  try {
    const ck = `${o.lat}_${o.lon}`;
    const all = await cached('nearby-health', ck, DAY, () => overpass(o.lat, o.lon)).catch(async (e) => {
      // Overpass down: an older answer for this spot beats nothing (pharmacies rarely move).
      const raw = await getFile('nearby-health', ck);
      if (raw) return JSON.parse(raw.toString()).v as OsmPlace[];
      throw e;
    });
    const byDist = all.map((p) => ({ p, km: haversineKm(o, p) })).sort((a, b) => a.km - b.km);
    const pick = (f: (p: OsmPlace) => boolean, n: number) => byDist.filter((x) => f(x.p)).slice(0, n);
    // Hospitals first (ER), then clinics fill up to 5 "doctor" rows.
    const hosp = pick((p) => p.kind === 'hospital', 4);
    const docs = [...hosp, ...pick((p) => p.kind === 'clinic', 5 - hosp.length)];
    const sel = [...pick((p) => p.kind === 'pharmacy', 5), ...docs];
    const legs = await legsFromPoint(o, sel.map((x) => x.p));
    const rows: HealthPlace[] = sel.map(({ p, km }, i) => ({
      ...p,
      km: Math.round(km * 100) / 100,
      walkMin: legs[i].walk.min,
      grabMin: legs[i].drive.grabMin,
      timeSource: legs[i].walk.source === 'osrm' && legs[i].drive.source === 'osrm' ? 'osrm' : 'estimate',
      maps: `https://www.google.com/maps/search/?api=1&query=${p.lat.toFixed(6)},${p.lon.toFixed(6)}`,
      directions: `https://www.google.com/maps/dir/?api=1&destination=${p.lat.toFixed(6)},${p.lon.toFixed(6)}&travelmode=${legs[i].walk.min <= 20 ? 'walking' : 'driving'}`,
    }));
    return json(
      { pharmacies: rows.filter((r) => r.kind === 'pharmacy'), doctors: rows.filter((r) => r.kind !== 'pharmacy'), radiusKm: 3, source: 'OpenStreetMap' },
      200,
      { 'cache-control': 'private, max-age=3600' },
    );
  } catch (e: any) {
    console.error('nearby-health failed', e);
    return json({ error: `Could not load nearby pharmacies: ${e?.message ?? e}` }, 502);
  }
};
