import { searchPlaces, placeDetails, knownCoords, rememberCoords } from './places';
import { cached, hash, DAY } from './store';

/* Walking / driving distances and times from a hotel, address or place to a list of places.
   Routing: free OSRM servers of routing.openstreetmap.de; if they fail, a labelled haversine estimate. */

export type Mode = 'walk' | 'drive';
type Pt = { lat: number; lon: number };
export type Origin = Pt & { name: string; address?: string; how: 'coords' | 'place' | 'google' | 'nominatim'; place_id?: string };
export type Leg = { km: number; min: number; source: 'osrm' | 'estimate' };
export type RouteRow = {
  place_id: string;
  name: string;
  straight_km?: number;
  walk?: Leg & { maps: string };
  drive?: Leg & { grab: string; maps: string };
  error?: string;
};

const UA = 'Bocado/1.0 (travel food app)';
const PROFILE: Record<Mode, string> = { walk: 'routed-foot', drive: 'routed-car' };
// Fallback estimates: straight line × detour factor at a typical speed.
const EST: Record<Mode, { kmh: number; detour: number }> = { walk: { kmh: 4.8, detour: 1.3 }, drive: { kmh: 22, detour: 1.4 } };
/** OSRM car times are free-flow; Grab/taxi in a city needs a little more (traffic, pick-up). */
const grabMin = (min: number) => Math.max(3, Math.round(min * 1.25 + 2));

const round = (n: number, d = 1) => Math.round(n * 10 ** d) / 10 ** d;

export function haversineKm(a: Pt, b: Pt) {
  const r = Math.PI / 180;
  const h = Math.sin(((b.lat - a.lat) * r) / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(((b.lon - a.lon) * r) / 2) ** 2;
  return 2 * 6371 * Math.asin(Math.sqrt(h));
}

const norm = (s: string) => s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const LATLON = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*,\s*(-?\d{1,3}(?:\.\d+)?)\s*$/;
const isPlaceId = (s: string) => /^[A-Za-z0-9_-]{20,}$/.test(s.trim()) && !/\s/.test(s);

/* ---------------------------------------------------------------- origin */

async function nominatim(q: string, near: Pt): Promise<(Pt & { name: string }) | null> {
  const u = new URL('https://nominatim.openstreetmap.org/search');
  u.searchParams.set('q', q);
  u.searchParams.set('format', 'jsonv2');
  u.searchParams.set('limit', '1');
  // Prefer results around the user (not bounded: the hotel may be a bit outside the box).
  u.searchParams.set('viewbox', `${near.lon - 0.5},${near.lat + 0.5},${near.lon + 0.5},${near.lat - 0.5}`);
  const res = await fetch(u, { headers: { 'user-agent': UA, 'accept-language': 'en' }, signal: AbortSignal.timeout(5_000) });
  if (!res.ok) throw new Error(`nominatim ${res.status}`);
  const [x] = (await res.json()) as any[];
  if (!x) return null;
  const at = { lat: +x.lat, lon: +x.lon };
  if (haversineKm(at, near) > 200) return null; // same street name in another country
  return { ...at, name: x.display_name };
}

/** Google search for the hotel/place by its name; keep only an exact-ish name match. */
async function googleLookup(text: string, near: Pt, cc?: string): Promise<Origin | null> {
  const head = text.split(/[:,(\n]/)[0].trim();
  const want = norm(head);
  if (want.length < 3) return null;
  for (const q of [...new Set([text.trim(), head])]) {
    const r = await searchPlaces({ q, lat: near.lat, lon: near.lon, multilingual: false, maxKm: 60, cc });
    const hit = r.places.find((p) => {
      const n = norm(p.name);
      return p.lat && (n === want || n.includes(want) || (want.includes(n) && n.length >= 5));
    });
    if (hit) return { lat: hit.lat, lon: hit.lon, name: hit.name, address: hit.address, how: 'google', place_id: hit.id };
  }
  return null;
}

async function resolveOrigin(from: string, near: Pt, cc?: string): Promise<Origin> {
  const m = from.match(LATLON);
  if (m) return { lat: +m[1], lon: +m[2], name: from.trim(), how: 'coords' };
  if (isPlaceId(from)) {
    const c = await placeCoordsById(from.trim(), near);
    if (c) return { lat: c.lat, lon: c.lon, name: c.name, address: c.address, how: 'place', place_id: c.id };
  }
  const key = hash([norm(from), near.lat.toFixed(1), near.lon.toFixed(1)]);
  // Not found = throw inside, so a miss (or a provider outage) is not cached.
  return cached<Origin>('geocode', key, 30 * DAY, async () => {
    const g = await googleLookup(from, near, cc).catch((e) => (console.warn('route origin google', e), null));
    if (g) return g;
    // Nominatim: full text first, then the address part after "Hotel name:" if there is one.
    const tail = from.includes(':') ? from.slice(from.indexOf(':') + 1).trim() : '';
    for (const q of [from, tail].filter(Boolean)) {
      const n = await nominatim(q, near).catch((e) => (console.warn('route origin nominatim', e), null));
      if (n) return { ...n, how: 'nominatim' as const };
    }
    throw new Error(`Could not locate "${from}". Retry with only the street address or only "hotel name, city"; else ask the user for a Google Maps link of it and pass that link as from (never open_link for coordinates).`);
  });
}

/* ---------------------------------------------------------- destinations */

/** Coordinates of a place_id: from the coords store (fed by searches), else details → search by its name. */
async function placeCoordsById(id: string, near: Pt) {
  const c = await knownCoords(id);
  if (c) return c;
  const d = await placeDetails(id).catch(() => null);
  if (!d?.name) return null;
  for (const q of [d.address ? `${d.name} ${d.address}` : d.name, d.name]) {
    const r = await searchPlaces({ q, lat: near.lat, lon: near.lon, multilingual: false, maxKm: 20_000 }).catch(() => null);
    const hit = r?.places.find((p) => p.id === id);
    if (hit) {
      rememberCoords([hit]);
      return { id, name: hit.name, address: hit.address, lat: hit.lat, lon: hit.lon };
    }
  }
  return null;
}

/* --------------------------------------------------------------- routing */

async function osrmTable(mode: Mode, origin: Pt, dests: Pt[]): Promise<{ km: number; min: number }[]> {
  const pts = [origin, ...dests].map((p) => `${p.lon.toFixed(6)},${p.lat.toFixed(6)}`).join(';');
  return cached('osrm', hash([mode, pts]), 14 * DAY, async () => {
    const q = `table/v1/driving/${pts}?sources=0&annotations=duration,distance`;
    // Car: the OSRM project's demo server (car only) backs up openstreetmap.de, which sometimes stalls.
    const hosts = [`https://routing.openstreetmap.de/${PROFILE[mode]}/`, ...(mode === 'drive' ? ['https://router.project-osrm.org/'] : [])];
    let j: any = null;
    let err: unknown = null;
    for (const h of hosts) {
      try {
        const res = await fetch(h + q, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(7_000) });
        if (!res.ok) throw new Error(`osrm ${mode} ${res.status}`);
        j = await res.json();
        if (j.code !== 'Ok') throw new Error(`osrm ${mode} ${j.code}`);
        break;
      } catch (e) {
        err = e;
        j = null;
      }
    }
    if (!j) throw err;
    const dur: (number | null)[] = j.durations[0];
    const dist: (number | null)[] = j.distances[0];
    return dests.map((_, i) => {
      const s = dur[i + 1];
      const m = dist[i + 1];
      if (s == null || m == null) throw new Error('osrm: no route');
      return { km: round(m / 1000), min: Math.max(1, Math.round(s / 60)) };
    });
  });
}

const estimate = (mode: Mode, km: number) => {
  const e = EST[mode];
  const road = km * e.detour;
  return { km: round(road), min: Math.max(1, Math.round((road / e.kmh) * 60)) };
};

const dirUrl = (o: Origin, d: { name: string; lat: number; lon: number }, id: string, mode: Mode) => {
  const u = new URLSearchParams({
    api: '1',
    origin: `${o.lat.toFixed(6)},${o.lon.toFixed(6)}`,
    destination: d.name || `${d.lat},${d.lon}`,
    destination_place_id: id,
    travelmode: mode === 'walk' ? 'walking' : 'driving',
  });
  return `https://www.google.com/maps/dir/?${u}`;
};

export async function routeTimes(p: { from: string; to: string[]; modes?: Mode[]; near: Pt; cc?: string }) {
  const modes: Mode[] = p.modes?.length ? [...new Set(p.modes)].filter((m): m is Mode => m === 'walk' || m === 'drive') : ['walk', 'drive'];
  const ids = [...new Set(p.to.map((s) => s.trim()).filter(Boolean))].slice(0, 15);
  const origin = await resolveOrigin(p.from, p.near, p.cc);
  const dests = await Promise.all(ids.map(async (id) => ({ id, c: await placeCoordsById(id, origin).catch(() => null) })));
  const ok = dests.filter((d) => d.c) as { id: string; c: NonNullable<Awaited<ReturnType<typeof placeCoordsById>>> }[];

  const legs: Partial<Record<Mode, ({ km: number; min: number; source: 'osrm' | 'estimate' })[]>> = {};
  await Promise.all(
    modes.map(async (mode) => {
      if (!ok.length) return;
      try {
        legs[mode] = (await osrmTable(mode, origin, ok.map((d) => d.c))).map((x) => ({ ...x, source: 'osrm' as const }));
      } catch (e) {
        console.warn('osrm failed, using estimate', mode, e);
        legs[mode] = ok.map((d) => ({ ...estimate(mode, haversineKm(origin, d.c)), source: 'estimate' as const }));
      }
    }),
  );

  const rows: RouteRow[] = dests.map((d) => {
    if (!d.c) return { place_id: d.id, name: '', error: 'location of this place unknown (search it first with search_places)' };
    const i = ok.findIndex((x) => x.id === d.id);
    const row: RouteRow = { place_id: d.id, name: d.c.name, straight_km: round(haversineKm(origin, d.c), 2) };
    const w = legs.walk?.[i];
    if (w) row.walk = { ...w, maps: dirUrl(origin, d.c, d.id, 'walk') };
    const c = legs.drive?.[i];
    if (c) row.drive = { ...c, grab: `Grab/taxi ~${grabMin(c.min)} min`, maps: dirUrl(origin, d.c, d.id, 'drive') };
    return row;
  });
  return { origin, rows };
}

/** Walk + drive (Grab) legs from a point to raw coordinates (no place_ids): OSRM, else a labelled estimate. */
export async function legsFromPoint(origin: Pt, dests: Pt[]): Promise<{ walk: Leg; drive: Leg & { grabMin: number } }[]> {
  if (!dests.length) return [];
  const get = async (mode: Mode): Promise<Leg[]> => {
    try {
      return (await osrmTable(mode, origin, dests)).map((x) => ({ ...x, source: 'osrm' as const }));
    } catch {
      return dests.map((d) => ({ ...estimate(mode, haversineKm(origin, d)), source: 'estimate' as const }));
    }
  };
  const [w, c] = await Promise.all([get('walk'), get('drive')]);
  return dests.map((_, i) => ({ walk: w[i], drive: { ...c[i], grabMin: grabMin(c[i].min) } }));
}
