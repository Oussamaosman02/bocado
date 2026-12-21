/**
 * Google Maps data: place search, details, reviews and the signals built from them.
 *
 * searchPlaces() searches in English, the local language and Chinese at once (locals and Chinese travellers often
 * review in their own language), merges the results and ranks them by a Bayesian rating (bayes(): few reviews pull a
 * score towards PRIOR_MEAN). It also tags "Locals' pick" / "中文 pick" / "Hidden gem" places and gives a cheap trust
 * guess per place (listTrust). Data comes from Monid first, with backfill.ts racing other sources when it is slow.
 * Everything is cached on disk under DATA_DIR (store.ts).
 */
import { monidRun } from './monid';
import { firstGood, tregCall, fromSerperPlace, toLiteReview } from './backfill';
import { cached, hash, within, MIN, HOUR, DAY, putFile, getFile } from './store';
import { chatJson } from './llm';
import { modelFor } from './models';
import { countryAt, countryByCode, type Country } from '../countries';
import { SCAM_PATTERNS, NEGATED } from '../scams';

/* ------------------------------------------------------------------ search */

export type Place = {
  id: string; // Google place_id
  dataId: string;
  name: string;
  rating: number | null;
  reviews: number;
  score: number; // Bayesian rating: punishes 5.0 with 8 reviews
  type: string;
  types: string[];
  address: string;
  lat: number;
  lon: number;
  distanceM: number | null;
  price: string | null; // as shown by Google, e.g. "฿200–400"
  priceMin: number | null;
  priceMax: number | null;
  openState: string;
  openNow: boolean | null;
  thumbnail: string | null;
  website: string | null;
  mapsUrl: string;
  hours: Record<string, string> | null; // { monday: "7 AM–11 PM", ... }
  cuisine: string | null; // "Italian", "Thai", "Cafe"…
  badges: string[]; // 'local' | 'zh' | 'few-reviews' | 'hidden-gem' | 'very-popular'
  foundIn: string[];
  localScore: number; // 0-100, "where locals eat" heuristic (see localSignals)
  localWhy: string[]; // short evidence lines behind localScore
  listTrust?: ListTrust; // cheap rating-vs-review-count guess (see listTrust); the full trustSignals needs reviews
};

/* ---- list trust (review-trust score, list rows) ---- */

export type ListTrust = { level: 'solid' | 'ok' | 'low' | 'unknown'; why: string };

/**
 * Free, list-only guess at how believable a rating is, from rating + review count alone (no histogram here).
 * Bought "5★ for a free drink" ratings cluster at 4.8–5.0 with few reviews; big counts at 4.0–4.6 are hard to fake.
 */
export function listTrust(rating: number | null, reviews: number): ListTrust {
  const r = rating ?? 0;
  const n = reviews;
  const nn = n.toLocaleString('en');
  if (!rating || n === 0) return { level: 'unknown', why: 'No ratings yet' };
  if (n < 20) return { level: 'low', why: `Only ${nn} reviews — too few to judge` };
  if (r >= 4.9 && n < 150) return { level: 'low', why: `${r.toFixed(1)}★ from only ${nn} reviews — near-perfect scores this thin are often freebie-for-review` };
  if (r >= 4.8 && n < 60) return { level: 'low', why: `${r.toFixed(1)}★ from only ${nn} reviews — too perfect for so few` };
  if (n >= 1000 && r >= 3.8 && r <= 4.7) return { level: 'solid', why: `${r.toFixed(1)}★ from ${nn} reviews — a realistic score, hard to fake at that volume` };
  if (n >= 300 && r >= 3.8 && r <= 4.6) return { level: 'solid', why: `${r.toFixed(1)}★ from ${nn} reviews — realistic` };
  if (r >= 4.8 && n < 400) return { level: 'ok', why: `${r.toFixed(1)}★ from ${nn} reviews — high, check the review mix` };
  return { level: 'ok', why: `${r.toFixed(1)}★ from ${nn} reviews` };
}

/** Google Maps universal link (the old `place/?q=place_id:` form makes the app search the raw id). */
export const mapsLink = (name: string, id: string) =>
  `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(name)}&query_place_id=${encodeURIComponent(id)}`;

const GENERIC = /^(restaurant|food|meal takeaway|takeout restaurant|family restaurant|fine dining restaurant|bar|pub|lounge|bistro|eatery|store|shop)$/i;
/** "Italian restaurant" → "Italian"; "Coffee shop" → "Coffee"; falls back to the first non-generic type. */
/** Category names Google returns in the query's language (Thai, Chinese, Vietnamese…) → English groups. */
const NATIVE: [RegExp, string][] = [
  [/กาแฟ|คาเฟ่|咖啡|cà phê|coffee|カフェ|카페/i, 'Cafe & coffee'],
  [/เบเกอรี่|ขนม|ของหวาน|烘焙|面包|甜品|甜点|bánh|tráng miệng|kem/i, 'Bakery & dessert'],
  [/ก๋วยเตี๋ยว|ข้าวซอย|面|粉|phở|bún|mì/i, 'Noodles'],
  [/บาร์|ผับ|酒吧|quán bia|quán nhậu/i, 'Bar'],
  [/ทะเล|海鲜|hải sản/i, 'Seafood'],
  [/มังสวิรัติ|เจ|素食|chay/i, 'Vegetarian'],
  [/ญี่ปุ่น|日本|日料|nhật/i, 'Japanese'],
  [/เกาหลี|韩国|韓國|hàn/i, 'Korean'],
  [/อิตาเลียน|意大利|ý\b/i, 'Italian'],
  [/จีน|中餐|中国|trung hoa/i, 'Chinese'],
  [/ไทย|泰国|泰式|thái/i, 'Thai'],
  [/เวียดนาม|越南|việt/i, 'Vietnamese'],
  [/บุฟเฟ่ต์|自助|buffet/i, 'Buffet'],
  [/早餐|brunch|อาหารเช้า|bữa sáng/i, 'Breakfast & brunch'],
  [/ร้านอาหาร|餐厅|餐馆|饭店|nhà hàng|quán ăn/i, 'Restaurant'],
];

export function cuisineOf(types: string[]): string | null {
  for (const t of types) {
    if (/[^\u0000-\u024f\s&'’-]/.test(t)) {
      const hit = NATIVE.find(([re]) => re.test(t));
      if (hit) return hit[1];
    }
  }
  for (const t of types) {
    const m = /^(.+?)\s+(restaurant|cuisine)$/i.exec(t.trim());
    if (m && !GENERIC.test(t)) return m[1].replace(/\b\w/g, (c) => c.toUpperCase());
  }
  const t = types.find((x) => !GENERIC.test(x.trim()));
  if (!t) return null;
  if (/coffee|cafe|café/i.test(t)) return 'Cafe & coffee';
  if (/bakery|pastry|dessert|ice cream/i.test(t)) return 'Bakery & dessert';
  if (/bar|pub|brewery/i.test(t)) return 'Bar';
  if (/noodle/i.test(t)) return 'Noodles';
  if (/breakfast|brunch/i.test(t)) return 'Breakfast & brunch';
  if (/[^\u0000-\u024f\s&'’-]/.test(t)) return NATIVE.find(([re]) => re.test(t))?.[1] ?? 'Other';
  return t.replace(/\b\w/g, (c) => c.toUpperCase());
}

const PRIOR_MEAN = 4.25;
const PRIOR_WEIGHT = 120;

export function bayes(rating: number | null, n: number) {
  if (!rating) return 0;
  return +((rating * n + PRIOR_MEAN * PRIOR_WEIGHT) / (n + PRIOR_WEIGHT)).toFixed(3);
}

export function parsePrice(s?: string | null): [number | null, number | null] {
  if (!s) return [null, null];
  const nums = [...s.replace(/,/g, '').matchAll(/(\d+(?:\.\d+)?)\s*([kK])?/g)].map((m) => Number(m[1]) * (m[2] ? 1000 : 1));
  if (!nums.length) return [null, null];
  return [nums[0], nums[1] ?? (s.includes('+') ? null : nums[0])];
}

function distance(lat1: number, lon1: number, lat2: number, lon2: number) {
  const R = 6371e3;
  const r = Math.PI / 180;
  const a = Math.sin(((lat2 - lat1) * r) / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(((lon2 - lon1) * r) / 2) ** 2;
  return Math.round(2 * R * Math.asin(Math.sqrt(a)));
}

/** Translate the user's query into the local language and Chinese (Chinese travellers curate carefully). */
async function translateQuery(q: string, country: Country) {
  return cached('translate', hash([q, country.lang, 2]), 30 * DAY, async () => {
    const { data } = await chatJson<Record<string, string>>({
      ...modelFor('translator'),
      task: 'translate',
      maxTokens: 300,
      messages: [
        {
          role: 'user',
          content: `Rewrite this Google Maps search the way a local would type it, and the way a Chinese tourist would. Keep it short (2-6 words), no city names. JSON {"local": string in language code "${country.lang}", "zh": string in Simplified Chinese}. Query: ${JSON.stringify(q)}`,
        },
      ],
    });
    // Models sometimes key the local query by language code ("th", "vi") instead of "local".
    const zh = data.zh ?? data['zh-CN'] ?? '';
    const local = data.local ?? data[country.lang] ?? Object.entries(data).find(([k]) => !k.startsWith('zh'))?.[1] ?? '';
    return { local: String(local), zh: String(zh) };
  });
}

/** place_results (single-place answer) uses list-shaped fields; reshape it like a local_results row. */
function fromPlaceResult(x: any) {
  const types: string[] = Array.isArray(x.type) ? x.type : x.type ? [x.type] : [];
  return {
    ...x,
    type: types[0] ?? '',
    types,
    operating_hours: x.operating_hours ?? (Array.isArray(x.hours) ? Object.assign({}, ...x.hours) : undefined),
    price: typeof x.price === 'string' ? x.price : undefined,
  };
}

async function mapsSearch(q: string, lat: number, lon: number, hl: string, openNow: boolean) {
  // hl=en for every language: the query language drives WHICH places come back, hl only sets the
  // language of names/types — so Chinese/Thai searches still return readable English names.
  void hl;
  const qp: Record<string, unknown> = { q, type: 'search', lat, lon, z: 15, hl: 'en' };
  if (openNow) qp.open_state = 'now';
  // An exact name ("Pulcinella da Stefano") makes Google jump straight to that place: place_results, no list.
  const fromSerp = (out: any) => {
    const list = (out?.local_results ?? []) as any[];
    return list.length ? list : out?.place_results ? [fromPlaceResult(out.place_results)] : [];
  };
  const nonEmpty = (v: any[]) => v.length > 0;
  // Open-now lists go stale fast; the rest is good for hours.
  return cached<any[]>('search', hash(qp), openNow ? 30 * MIN : 6 * HOUR, () =>
    firstGood<any[]>(
      'search',
      [
        { name: 'litescrape', ok: nonEmpty, run: async () => fromSerp(await monidRun<any>('litescrape', '/google/maps', { queryParams: qp }, { maxCost: 0.002, timeoutMs: 20_000, attempts: 1 })) },
        // treg → Serper: ~1 s, $0.003
        {
          name: 'treg-serper',
          ok: nonEmpty,
          run: async () => ((await tregCall<any>('serper.google.serp.maps', { q, ll: `@${lat},${lon},15z`, hl: 'en' }, { timeoutMs: 15_000 })).places ?? []).map(fromSerperPlace),
        },
        // SerpApi through Monid: same shape as litescrape, $0.015
        { name: 'serpapi', ok: nonEmpty, run: async () => fromSerp(await monidRun<any>('serpapi', '/google/maps', { queryParams: { ...qp, ll: `@${lat},${lon},15z`, lat: undefined, lon: undefined, z: undefined } }, { maxCost: 0.02, timeoutMs: 20_000, attempts: 1 })) },
        // Apify through Monid: slowest, $0.003 per place
        {
          name: 'apify',
          ok: nonEmpty,
          run: async () => {
            const out = await monidRun<any>('apify', '/damilo/google-maps-scraper', { body: { query: q, location: `${lat.toFixed(5)}, ${lon.toFixed(5)}`, language: 'en', max_results: 12 } }, { maxCost: 0.04, timeoutMs: 30_000, attempts: 1 });
            return (Array.isArray(out) ? out : (out?.items ?? [])).map(fromSerperPlace);
          },
        },
      ],
      // litescrape answers in 3-10 s; after 4 s Serper (~1-2 s, $0.003) races in.
      4_000,
    ),
  ).then((rows) => rows.map(markClosedRow));
}

/** Google's closed flags → open_state text, so list rows can show a "Closed?" chip without extra calls. */
function markClosedRow(x: any) {
  if (!x || x.permanently_closed) return x;
  if (x.temporarily_closed || x.business_status === 'CLOSED_TEMPORARILY') return { ...x, open_state: 'Temporarily closed' };
  if (x.business_status === 'CLOSED_PERMANENTLY') return { ...x, permanently_closed: true };
  return x;
}

/** Country at a point: Nominatim reverse geocoding (cached per ~10 km cell), bounding boxes as fallback. */
export async function resolveCountry(lat: number, lon: number, cc?: string): Promise<Country> {
  const byCode = countryByCode(cc);
  if (byCode) return byCode;
  try {
    const code = await cached('cc', `${lat.toFixed(1)}_${lon.toFixed(1)}`, 365 * DAY, async () => {
      const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=json&zoom=3&lat=${lat}&lon=${lon}`, {
        headers: { 'User-Agent': 'Bocado/1.0 (travel food app)', 'Accept-Language': 'en' },
        signal: AbortSignal.timeout(5000),
      });
      const j: any = await r.json();
      return String(j.address?.country_code ?? '');
    });
    const c = countryByCode(code);
    if (c) return c;
    if (code) return { ...countryAt(0, 0), code: code.toUpperCase(), name: code.toUpperCase() };
  } catch (e) {
    console.warn('reverse geocode failed', e);
  }
  return countryAt(lat, lon);
}

export type SearchParams = { q: string; lat: number; lon: number; openNow?: boolean; multilingual?: boolean; cc?: string; maxKm?: number };

/** ~330 m grid: nearby users (and the same user moving a little) share one cached search. */
const cell = (x: number) => +(Math.round(x / 0.003) * 0.003).toFixed(3);
const SEARCH_TTL = 30 * MIN;

export async function searchPlaces(p: SearchParams) {
  const country = await resolveCountry(p.lat, p.lon, p.cc);
  const clat = cell(p.lat);
  const clon = cell(p.lon);
  // The whole multilingual search is cached per (query, ~300 m cell, open now) for 30 min; distances are recomputed for the caller below.
  const key = hash([p.q.trim().toLowerCase().replace(/\s+/g, ' '), clat, clon, !!p.openNow, p.multilingual !== false, country.code]);
  const { langs, rows } = await cached('places-search', key, SEARCH_TTL, async () => {
    const langs: { tag: string; q: string; hl: string }[] = [{ tag: 'en', q: p.q, hl: 'en' }];
    // The English search starts right away; local + Chinese searches follow as soon as the translation is back (max 4 s; a slow one still lands in its cache).
    const first = mapsSearch(p.q, clat, clon, 'en', !!p.openNow);
    if (p.multilingual !== false) {
      const t = await within(translateQuery(p.q, country), 4_000, null);
      if (t && country.lang !== 'en' && t.local) langs.push({ tag: 'local', q: t.local, hl: country.lang });
      if (t?.zh && !country.lang.startsWith('zh')) langs.push({ tag: 'zh', q: t.zh, hl: 'zh-CN' });
    }
    const runs = await Promise.allSettled(langs.map((l, i) => (i === 0 ? first : mapsSearch(l.q, clat, clon, l.hl, !!p.openNow))));
    if (runs.every((r) => r.status === 'rejected')) throw (runs[0] as PromiseRejectedResult).reason;
    return { langs, rows: runs.map((r) => (r.status === 'fulfilled' ? r.value : [])) };
  }).catch((e) => {
    console.warn('search failed', e?.message ?? e);
    return { langs: [{ tag: 'en', q: p.q, hl: 'en' }], rows: [] as any[][] };
  });

  const byId = new Map<string, Place>();
  rows.forEach((list, i) => {
    for (const x of list) {
      if (!x.place_id || x.permanently_closed) continue;
      const existing = byId.get(x.place_id);
      if (existing) {
        if (!existing.foundIn.includes(langs[i].tag)) existing.foundIn.push(langs[i].tag);
        continue;
      }
      const [pmin, pmax] = parsePrice(x.price);
      const plat = x.gps_coordinates?.latitude ?? 0;
      const plon = x.gps_coordinates?.longitude ?? 0;
      byId.set(x.place_id, {
        id: x.place_id,
        dataId: x.data_id,
        name: x.title,
        rating: x.rating ?? null,
        reviews: x.reviews ?? 0,
        score: bayes(x.rating, x.reviews ?? 0),
        type: x.type ?? '',
        types: x.types ?? [],
        address: x.address ?? '',
        lat: plat,
        lon: plon,
        distanceM: plat ? distance(p.lat, p.lon, plat, plon) : null,
        price: x.price ?? null,
        priceMin: pmin,
        priceMax: pmax,
        openState: x.open_state ?? x.hours ?? '',
        openNow: x.open_state ? /^open/i.test(x.open_state) || /closes/i.test(x.open_state) : null,
        thumbnail: x.thumbnail ?? null,
        website: x.website ?? null,
        mapsUrl: mapsLink(x.title, x.place_id),
        hours: x.operating_hours ?? null,
        cuisine: cuisineOf(x.types ?? [x.type ?? '']),
        badges: [],
        foundIn: [langs[i].tag],
        localScore: 0,
        localWhy: [],
      });
    }
  });

  // Translated queries sometimes match same-named places in other countries: keep the search area only.
  const maxM = (p.maxKm ?? 60) * 1000;
  const places = [...byId.values()].filter((pl) => pl.distanceM == null || pl.distanceM <= maxM);
  for (const pl of places) {
    if (pl.foundIn.includes('local')) pl.badges.push('local');
    if (pl.foundIn.includes('zh')) pl.badges.push('zh');
    if (pl.reviews < 40) pl.badges.push('few-reviews');
    else if (pl.reviews < 400 && (pl.rating ?? 0) >= 4.6) pl.badges.push('hidden-gem');
    if (pl.reviews > 3000) pl.badges.push('very-popular');
    Object.assign(pl, localSignals(pl, country));
    pl.listTrust = listTrust(pl.rating, pl.reviews);
  }
  places.sort((a, b) => b.score + b.foundIn.length * 0.03 - (a.score + a.foundIn.length * 0.03));
  rememberCoords(places);
  return { country, places, queries: langs };
}

/* ------------------------------------------------------ "where locals eat" */

const LANG_NAME: Record<string, string> = { th: 'Thai', vi: 'Vietnamese', km: 'Khmer', lo: 'Lao', ms: 'Malay', id: 'Indonesian', fil: 'Filipino', ko: 'Korean', ja: 'Japanese', es: 'Spanish' };
/** Words (English + local) that say "this is the country's own food". */
const LOCAL_FOOD: Record<string, RegExp> = {
  TH: /thai|ไทย|northern|lanna|isan|isaan|อีสาน|khao ?soi|ข้าวซอย|ก๋วยเตี๋ยว|ข้าว|ส้มตำ|som ?tam|jok|โจ๊ก|khao ?tom|ข้าวต้ม|ตามสั่ง|ตลาด|market|noodle|street food/i,
  VN: /vietnam|việt|phở|\bpho\b|bún|bánh|cơm|com tam|quán|lẩu|nướng|ốc|chợ|market|noodle|street food/i,
};
/** The place's own name is written in the local script (Thai letters, Vietnamese tone marks). */
const LOCAL_SCRIPT: Record<string, RegExp> = { TH: /[\u0E00-\u0E7F]/, VN: /[ạảãàáâậầấẩẫăắằặẳẵđêềếểễệôồốổỗộơờớởỡợưừứửữự]/i, KH: /[\u1780-\u17FF]/, LA: /[\u0E80-\u0EFF]/ };
const FOREIGN_FOOD = /italian|pizza|burger|steak|mexican|french|western|american|brunch|bistro|gastro|international|fusion|tapas|sushi|ramen|korean|japanese|indian|lebanese|greek/i;
const NOT_LOCAL = /hotel|resort|hostel|\bmall\b|shopping (center|centre)|central festival|maya lifestyle|one nimman|starbucks|mcdonald|kfc|burger king|subway|pizza hut|swensen|black canyon|cafe amazon|café amazon|highlands coffee|phúc long|phuc long|the coffee house|katinat|mk restaurant|s&p|sizzler|fuji restaurant|yayoi|bar b q plaza|sukishi|after you/i;
/** Cheap meal ceiling (top of Google's per-person band) in local money. */
const CHEAP: Record<string, number> = { THB: 200, VND: 120_000, KHR: 25_000, LAK: 100_000, MYR: 20, IDR: 60_000, PHP: 250 };

/**
 * Deterministic, free "where locals eat" score from what one search already returned:
 * local-language hit, local cuisine, an honest rating band backed by many reviews, low price, not a chain/hotel/mall.
 * A 4.3★ from 2,000 reviews beats a 4.9★ from 60 (ratings bought with freebies cluster at 4.8–5.0).
 */
export function localSignals(pl: Place, country: Country): { localScore: number; localWhy: string[] } {
  let s = 20;
  const why: string[] = [];
  const text = [pl.name, pl.type, ...pl.types, pl.cuisine ?? ''].join(' | ');
  const lang = LANG_NAME[country.lang] ?? 'local-language';
  if (pl.foundIn.includes('local')) {
    s += 25;
    if (!pl.foundIn.includes('en')) { s += 8; why.push(`only found via ${lang} search`); } else why.push(`found via ${lang} search`);
  }
  const script = LOCAL_SCRIPT[country.code];
  if (script?.test(pl.name)) { s += 10; why.push(`${lang} name`); }
  const foodRe = LOCAL_FOOD[country.code];
  if (foodRe?.test(text) && !FOREIGN_FOOD.test(text)) { s += 18; why.push(`${pl.cuisine && pl.cuisine !== 'Restaurant' && pl.cuisine !== 'Other' ? pl.cuisine : lang} food`); }
  else if (FOREIGN_FOOD.test(text)) s -= 12;
  const r = pl.rating ?? 0;
  const n = pl.reviews;
  if (r >= 3.9 && r <= 4.6 && n >= 300) { s += 18; why.push(`${r.toFixed(1)}★ from ${n.toLocaleString('en')} reviews — realistic`); }
  else if (r >= 4.0 && r <= 4.6 && n >= 80) { s += 10; why.push(`${r.toFixed(1)}★ from ${n.toLocaleString('en')} reviews — realistic`); }
  else if (r >= 4.8 && n < 300) s -= 8; // perfect score, thin evidence: often freebie-for-review
  if (n >= 1000) s += 4;
  else if (n < 30) s -= 8;
  const cheapMax = CHEAP[country.currency];
  const sym = (pl.price ?? '').replace(/[^\p{Sc}]/gu, '');
  if ((cheapMax && pl.priceMax != null && pl.priceMax <= cheapMax) || (pl.priceMin == null && sym.length === 1)) {
    s += 12;
    why.push(`cheap${pl.price ? ` (${pl.price})` : ''}`);
  } else if (cheapMax && pl.priceMin != null && pl.priceMin > cheapMax * 2) s -= 10;
  if (NOT_LOCAL.test(text)) s -= 30;
  return { localScore: Math.max(0, Math.min(100, Math.round(s))), localWhy: why.slice(0, 4) };
}

/* ------------------------------------------------------ place coordinates */

/** Coordinates of every place we have seen in a search (also open_link, which searches): route_times needs them. */
export type PlaceCoords = { id: string; name: string; address: string; lat: number; lon: number };
const coordsMem = new Map<string, PlaceCoords>();

export function rememberCoords(list: { id: string; name: string; address: string; lat: number; lon: number }[]) {
  for (const p of list) {
    if (!p.id || !p.lat || !p.lon) continue;
    const c = { id: p.id, name: p.name, address: p.address, lat: p.lat, lon: p.lon };
    const old = coordsMem.get(p.id);
    coordsMem.set(p.id, c);
    if (!old || old.lat !== c.lat || old.lon !== c.lon) putFile('coords', p.id, JSON.stringify(c)).catch(() => {});
  }
}

export async function knownCoords(placeId: string): Promise<PlaceCoords | null> {
  const m = coordsMem.get(placeId);
  if (m) return m;
  const raw = await getFile('coords', placeId);
  if (!raw) return null;
  try {
    const c = JSON.parse(raw.toString()) as PlaceCoords;
    coordsMem.set(placeId, c);
    return c;
  } catch {
    return null;
  }
}

/* ----------------------------------------------------------------- details */

export type PlaceDetails = {
  id: string;
  name: string;
  address: string;
  rating: number | null;
  reviews: number;
  price: string | null;
  priceDistribution: { price: string; percentage: number }[];
  histogram: { stars: number; amount: number }[];
  menuItems: { section: string; title: string; description?: string; price?: string }[];
  menuImages: string[];
  photos: string[];
  hours: Record<string, string> | null;
  website: string | null;
  menuLink: string | null;
  snippets: string[];
  phone: string | null;
  openState: string;
  type: string;
  highlights: string[];
  busy: { now: string | null; spend: string | null; today: { time: string; score: number }[] } | null;
  closed?: 'permanent' | 'temporary' | null; // Google's own closed flag (missing in older cache entries)
  backup?: boolean; // served by a backup source: no menu photos / text menu (cached briefly, so the full card is fetched again soon)
};

const bigImg = (u: string) => u.replace(/=(s0|w\d+-h\d+[^=]*|n-k-no)$/, '=w1200');

/** maxAgeMs: callers that show open-now / hours pass 6 h; the rest accept up to 3 days. */
export async function placeDetails(placeId: string, maxAgeMs = 3 * DAY): Promise<PlaceDetails> {
  return cached('details2', placeId, maxAgeMs, async () => {
    const o = await firstGood<any>(
      'details',
      [
        { name: 'litescrape', ok: (o) => !!o?.place?.title, run: () => monidRun<any>('litescrape', '/google/maps-menu', { queryParams: { place_id: placeId, hl: 'en' } }, { maxCost: 0.002, timeoutMs: 30_000, attempts: 1 }) },
        // SerpApi place lookup through Monid ($0.015): photos, hours, price, rating summary — no menu photos.
        {
          name: 'serpapi',
          ok: (o) => !!o?.place?.title,
          run: async () => {
            const r = await monidRun<any>('serpapi', '/google/maps', { queryParams: { place_id: placeId, hl: 'en' } }, { maxCost: 0.02, timeoutMs: 20_000, attempts: 1 });
            const pr = r?.place_results;
            return { backup: true, place: pr ? { ...pr, hours: pr.hours ?? pr.operating_hours, images: pr.images ?? (pr.thumbnail ? [{ image: pr.thumbnail }] : []) } : null, menu: pr?.menu?.link ? { link: pr.menu.link } : {} };
          },
        },
        // Serper through treg: basic card only (name, rating, hours, phone).
        {
          name: 'treg-serper',
          ok: (o) => !!o?.place?.title,
          run: async () => {
            const r = await tregCall<any>('serper.google.serp.maps', { q: placeId, placeId, hl: 'en' }, { timeoutMs: 15_000 });
            const x = r.places?.[0];
            if (!x) return null;
            const row = fromSerperPlace(x);
            return { backup: true, place: { ...row, hours: row.operating_hours, images: x.thumbnailUrl ? [{ image: x.thumbnailUrl }] : [] }, menu: {} };
          },
        },
      ],
      // litescrape's menu call takes 4-12 s; after 8 s SerpApi races in (no menu photos, but the card and hours).
      8_000,
    );
    const pl = o.place ?? {};
    const menu = o.menu ?? {};
    return {
      id: placeId,
      name: pl.title ?? '',
      address: pl.address ?? '',
      rating: pl.rating ?? null,
      reviews: pl.reviews ?? 0,
      price: pl.price ?? null,
      priceDistribution: pl.price_details?.distribution ?? [],
      histogram: pl.rating_summary ?? [],
      menuItems: (menu.sections ?? []).flatMap((s: any) =>
        (s.items ?? []).map((it: any) => ({ section: s.title, title: it.title, description: it.description, price: it.price })),
      ),
      menuImages: (menu.images ?? []).map((i: any) => bigImg(i.image ?? i.thumbnail)).filter(Boolean),
      photos: (pl.images ?? []).map((i: any) => bigImg(i.image ?? i.thumbnail)).filter(Boolean),
      hours: Array.isArray(pl.hours) ? Object.assign({}, ...pl.hours) : (pl.hours ?? null),
      website: pl.website ?? null,
      menuLink: menu.link ?? null,
      snippets: (pl.user_reviews?.summary ?? []).map((r: any) => `${r.rating}★ ${r.snippet}`),
      phone: pl.phone ?? null,
      openState: pl.open_state ?? '',
      closed:
        pl.permanently_closed || pl.business_status === 'CLOSED_PERMANENTLY' || /permanently closed|closed permanently/i.test(String(pl.open_state ?? ''))
          ? 'permanent'
          : pl.temporarily_closed || pl.business_status === 'CLOSED_TEMPORARILY' || /temporarily closed|closed temporarily/i.test(String(pl.open_state ?? ''))
            ? 'temporary'
            : null,
      backup: !!o.backup || undefined,
      type: pl.type ?? '',
      highlights: (pl.extensions ?? []).flatMap((e: any) => Object.values(e ?? {}).flat()).filter((x: unknown) => typeof x === 'string').slice(0, 12) as string[],
      busy: pl.popular_times
        ? {
            now: pl.popular_times.live?.info ?? null,
            spend: pl.popular_times.live?.time_spent ?? pl.popular_times.live_hash?.time_spent ?? null,
            today: (pl.popular_times.graph_results?.[pl.popular_times.current_day] ?? []).map((g: any) => ({ time: g.time, score: g.busyness_score ?? 0 })),
          }
        : null,
    };
  }, { ttlFor: (d) => (d.backup ? 30 * MIN : Infinity) });
}

/* ----------------------------------------------------------------- reviews */

export type Review = {
  rating: number;
  date: string;
  text: string;
  reviewerReviews: number;
  localGuide: boolean;
  pricePerPerson?: string;
  meal?: string;
  photos: string[];
};

export async function placeReviews(placeId: string, opts: { sort?: 'newestFirst' | 'qualityScore' | 'ratingLow'; query?: string; num?: number } = {}) {
  const qp: Record<string, unknown> = { place_id: placeId, hl: 'en', sort_by: opts.sort ?? 'newestFirst', num: opts.query ? 20 : (opts.num ?? 50) };
  if (opts.query) qp.query = opts.query;
  return cached('reviews', hash(qp), DAY, async () => {
    const want = Number(qp.num);
    // Backup sources can't filter by keyword: fetch the newest ones and filter here.
    const kw = opts.query?.toLowerCase();
    const keep = (rows: any[]) => (kw ? rows.filter((r) => String(r.snippet ?? '').toLowerCase().includes(kw)) : rows);
    const nonEmpty = (v: any[]) => v.length > 0;
    const rows = await firstGood<any[]>(
      'reviews',
      [
        { name: 'litescrape', ok: kw ? undefined : nonEmpty, run: async () => (await monidRun<any>('litescrape', '/google/reviews', { queryParams: qp }, { maxCost: 0.002, timeoutMs: 20_000, attempts: 1 })).reviews ?? [] },
        {
          name: 'treg',
          ok: nonEmpty,
          run: async () => {
            const r = await tregCall<any>('treg.google.maps.reviews', { place_id: placeId, limit: kw ? 50 : want, sort: opts.sort === 'qualityScore' ? '' : 'newest' }, { timeoutMs: 25_000 });
            return keep((r.output?.reviews ?? r.reviews ?? []).map(toLiteReview));
          },
        },
        {
          name: 'apify',
          ok: nonEmpty,
          run: async () => {
            const out = await monidRun<any>('apify', '/compass/google-maps-reviews-scraper', { body: { placeIds: [placeId], maxReviews: kw ? 50 : want, reviewsSort: opts.sort === 'ratingLow' ? 'lowestRanking' : opts.sort === 'qualityScore' ? 'mostRelevant' : 'newest', language: 'en', personalData: false } }, { maxCost: 0.02, timeoutMs: 22_000, attempts: 1 });
            return keep((Array.isArray(out) ? out : (out?.items ?? [])).map(toLiteReview));
          },
        },
      ],
      kw ? 9_000 : 7_000,
    );
    return rows.map(
      (r: any): Review => ({
        rating: r.rating,
        date: r.iso_date ?? r.date,
        text: (r.snippet ?? r.text ?? r.extracted_snippet?.original ?? '').slice(0, 600),
        reviewerReviews: r.user?.reviews ?? 0,
        localGuide: !!r.user?.local_guide,
        pricePerPerson: r.details?.price_per_person,
        meal: r.details?.meal_type,
        photos: (r.images ?? []).slice(0, 3).map((i: any) => (typeof i === 'string' ? i : (i.image ?? i.thumbnail))).filter(Boolean),
      }),
    ) as Review[];
  });
}

/* ------------------------------------------------------------ trust signals */

export type Trust = {
  score: number; // 0-100, computed on the server (never trust model math)
  flags: string[];
  fiveStarShare: number | null;
  oneStarShare: number | null;
  newAccountShare: number | null;
  recentBurst: boolean;
  ratings?: number; // total ratings in Google's 5→1★ histogram
  recentAvg?: number | null; // average stars of the newest reviews we read
  recentN?: number; // how many newest reviews recentAvg is based on
  reddit?: { mentions: number; positive: number; negative: number; delta: number }; // Reddit threads about this place (AI check only)
};

export function trustSignals(d: PlaceDetails, recent: Review[]): Trust {
  const flags: string[] = [];
  let score = 75;
  const total = d.histogram.reduce((a, h) => a + h.amount, 0);
  const share = (s: number) => (total ? (d.histogram.find((h) => h.stars === s)?.amount ?? 0) / total : null);
  const five = share(5);
  const one = share(1);
  if (total < 30) {
    score -= 15;
    flags.push(`Only ${total} ratings — too few to trust`);
  }
  if (five !== null && five > 0.9 && total > 50) {
    score -= 20;
    flags.push(`${Math.round(five * 100)}% are 5★ — unnaturally perfect`);
  }
  if (five !== null && one !== null && five > 0.75 && one > 0.08) {
    score -= 15;
    flags.push('Polarised ratings (lots of 5★ and 1★) — typical of bought reviews');
  }
  if (five !== null && five < 0.85 && five > 0.5) score += 10; // natural J-curve

  let newShare: number | null = null;
  let burst = false;
  if (recent.length >= 10) {
    const fives = recent.filter((r) => r.rating === 5);
    newShare = fives.length ? fives.filter((r) => r.reviewerReviews <= 2).length / fives.length : 0;
    if (newShare > 0.5) {
      score -= 20;
      flags.push(`${Math.round(newShare * 100)}% of recent 5★ come from accounts with ≤2 reviews`);
    } else if (newShare < 0.25) score += 10;
    const dates = recent.map((r) => Date.parse(r.date)).filter(Number.isFinite).sort((a, b) => b - a);
    if (dates.length >= 10) {
      const spanDays = (dates[0] - dates[9]) / DAY;
      const emptyText = recent.filter((r) => !r.text).length / recent.length;
      if (spanDays < 2 && emptyText > 0.5) {
        burst = true;
        score -= 15;
        flags.push('Burst of text-less reviews in under 2 days');
      }
    }
    const recentAvg = recent.reduce((a, r) => a + r.rating, 0) / recent.length;
    if (d.rating && recentAvg < d.rating - 0.6) {
      score -= 10;
      flags.push(`Recent reviews average ${recentAvg.toFixed(1)}★ vs ${d.rating}★ overall — may have gone downhill`);
    }
  }
  return {
    score: Math.max(0, Math.min(100, score)),
    flags,
    fiveStarShare: five,
    oneStarShare: one,
    newAccountShare: newShare,
    recentBurst: burst,
    ratings: total,
    recentAvg: recent.length >= 5 ? Math.round((recent.reduce((a, r) => a + r.rating, 0) / recent.length) * 10) / 10 : null,
    recentN: recent.length,
  };
}

/* ------------------------------------------------- "did it close?" check */

export type Evidence = { quote: string; date: string };
export type Closure = {
  status: 'open' | 'maybe-closed' | 'closed' | 'moved' | 'unknown';
  reasons: string[];
  lastReviewDate?: string;
  evidence: Evidence[];
};

/** Review phrases that say the place closed / moved (EN, TH, VN). "Closes at 10" must NOT match. */
const CLOSED_RE =
  /permanently closed|closed (?:down|for good|permanently|forever)|(?:has|have|had) (?:now )?(?:closed|shut)(?! (?:at|early|on|for the day|for lunch|between))|shut down|out of business|no longer (?:open|exists?|in business|operating|operates|there|here|trading)|closed (?:its|their) doors|doesn'?t exist any ?more|does not exist any ?more|ปิดถาวร|ปิดกิจการ|เลิกกิจการ|ปิดตัว|đã đóng cửa|đóng cửa vĩnh viễn|ngừng (?:kinh doanh|hoạt động)|dẹp tiệm/i;
const RENO_RE = /closed for renovation|under renovation|renovating|temporarily closed|closed temporarily|ปิดปรับปรุง|ปิดชั่วคราว|tạm (?:đóng cửa|ngừng|nghỉ)|đang sửa chữa/i;
const MOVED_RE =
  /(?:restaurant|shop|place|cafe|café|bar|store|stall|it|they|owner|has|have) (?:has |have |had )?(?:now )?(?:moved|relocated)\b|\brelocated\b|new (?:location|address|branch is)|moved (?:to|across|down|up|around) (?:a |the |their )?(?:new|corner|street|soi|road|block|next door)|ย้ายร้าน|ย้ายไป|ย้ายที่|ย้ายสถานที่|chuyển (?:địa điểm|sang địa chỉ|qua|đến|về)|dời (?:quán|tiệm|sang|qua|về)|đã chuyển/i;
/** "Google says open but it was closed": hours on Google are wrong. */
const WRONG_HOURS_RE = /(?:google|maps|listing) (?:says?|said|shows?|showed|claims?) (?:it'?s |it is |it was |they'?re )?open|(?:was|were|is) closed (?:when we (?:arrived|got there|came)|despite|even though)|closed (?:during|in) (?:the )?(?:listed|posted|opening) hours/i;

const quoteAround = (text: string, idx: number, len = 140) => {
  const t = text.replace(/\s+/g, ' ');
  idx = Math.min(idx, t.length);
  if (t.length <= len) return t;
  const start = Math.max(0, Math.min(idx - 50, t.length - len));
  return `${start > 0 ? '…' : ''}${t.slice(start, start + len - 2).trim()}…`;
};
const monthYear = (ms: number) => new Date(ms).toLocaleDateString('en-GB', { month: 'long', year: 'numeric' });
const ageDays = (ms: number) => (Date.now() - ms) / DAY;

/**
 * Has this place closed or moved? Cheap and deterministic: Google's own closed flag, opening hours,
 * how old the newest review is vs how often it used to get reviews, and recent reviews that say
 * "permanently closed / moved". `recent` should be the NEWEST reviews (sort newestFirst).
 * Old evidence that newer normal reviews contradict is ignored, so a reopened place isn't flagged.
 */
export function closureSignals(d: Pick<PlaceDetails, 'hours' | 'openState' | 'reviews'> & { closed?: PlaceDetails['closed'] }, recent: Review[]): Closure {
  const reasons: string[] = [];
  const dated = recent
    .map((r) => ({ r, t: Date.parse(r.date) }))
    .filter((x) => Number.isFinite(x.t))
    .sort((a, b) => b.t - a.t);
  const newest = dated[0]?.t;
  const lastReviewDate = newest ? new Date(newest).toISOString().slice(0, 10) : undefined;

  // Evidence counts only while it is "current": at most 2 newer reviews that don't repeat it.
  type Hit = { kind: 'closed' | 'reno' | 'moved' | 'hours'; quote: string; date: string };
  const hits: Hit[] = [];
  let normalNewer = 0;
  for (const { r, t } of dated) {
    const text = r.text ?? '';
    const m = MOVED_RE.exec(text) ?? null;
    const c = CLOSED_RE.exec(text) ?? null;
    const rn = RENO_RE.exec(text) ?? null;
    const h = WRONG_HOURS_RE.exec(text) ?? null;
    const hit = m ? { kind: 'moved' as const, i: m.index } : c ? { kind: 'closed' as const, i: c.index } : rn ? { kind: 'reno' as const, i: rn.index } : h ? { kind: 'hours' as const, i: h.index } : null;
    if (!hit) {
      normalNewer++;
      continue;
    }
    if (normalNewer > 2 || ageDays(t) > 400) continue;
    hits.push({ kind: hit.kind, quote: quoteAround(text, hit.i), date: new Date(t).toISOString().slice(0, 10) });
  }
  const n = (k: Hit['kind']) => hits.filter((x) => x.kind === k).length;
  const ev = (kinds: Hit['kind'][]) => hits.filter((x) => kinds.includes(x.kind)).slice(0, 4).map(({ quote, date }) => ({ quote, date }));
  const say = (k: number, what: string) => `${k} recent review${k > 1 ? 's' : ''} ${k > 1 ? 'say' : 'says'} ${what}`;

  // Staleness: the place used to get reviews often, then they stopped.
  let stale = false;
  if (newest && dated.length >= 5) {
    const span = dated.slice(0, Math.min(dated.length, 30));
    const gap = span.length > 1 ? (span[0].t - span[span.length - 1].t) / DAY / (span.length - 1) : Infinity;
    const age = ageDays(newest);
    if ((age > 180 && d.reviews >= 50) || (Number.isFinite(gap) && age > 60 && age > gap * 8)) {
      stale = true;
      reasons.push(`No reviews since ${monthYear(newest)}${Number.isFinite(gap) && gap < 30 ? ` (it used to get one every ~${Math.max(1, Math.round(gap))} day${Math.round(gap) > 1 ? 's' : ''})` : ''}`);
    }
  }

  let status: Closure['status'] = dated.length ? 'open' : 'unknown';
  let evidence: Evidence[] = [];
  if (d.closed === 'permanent' || /permanently closed/i.test(d.openState ?? '')) {
    status = 'closed';
    reasons.unshift('Google marks it permanently closed');
    evidence = ev(['closed', 'moved']);
  } else if (n('moved')) {
    status = 'moved';
    reasons.unshift(say(n('moved'), 'it moved'));
    evidence = ev(['moved', 'closed']);
  } else if (n('closed') >= 2) {
    status = 'closed';
    reasons.unshift(say(n('closed'), 'it closed for good'));
    evidence = ev(['closed']);
  } else if (d.closed === 'temporary' || /temporarily closed/i.test(d.openState ?? '')) {
    status = 'maybe-closed';
    reasons.unshift('Google marks it temporarily closed');
    evidence = ev(['reno', 'closed', 'hours']);
  } else if (n('closed') || n('reno') || n('hours') >= 2 || stale) {
    status = 'maybe-closed';
    if (n('closed')) reasons.unshift(say(n('closed'), 'it closed'));
    if (n('reno')) reasons.push(say(n('reno'), 'it is closed for renovation'));
    if (n('hours') >= 2) reasons.push(say(n('hours'), 'it was closed during the hours Google shows'));
    evidence = ev(['closed', 'reno', 'hours']);
  } else if (n('hours') === 1) {
    reasons.push(say(1, 'it was closed during the hours Google shows'));
    evidence = ev(['hours']);
  }
  if (status !== 'open' && status !== 'unknown' && !d.hours) reasons.push('No opening hours on Google');
  return { status, reasons, lastReviewDate, evidence };
}

/* ------------------------------------------------------------- scam signals */

export type Scam = {
  level: 'none' | 'some' | 'many';
  count: number; // independent reviews (≤3★, last ~2 years) that report it
  total: number; // reviews scanned in that window
  kinds: string[]; // human labels, most frequent first: "overcharged", "wrong bill"…
  quotes: { text: string; date: string; rating: number }[];
};

/**
 * Scam / tourist-trap reports in reviews we already have. Fair by design: one angry review is not a
 * scam (≥2 independent mentions for "some"; ≥4, or ≥10% of recent reviews, for "many"), negations
 * ("no hidden charges") don't count, 4-5★ reviews don't count (they often warn about OTHER places),
 * and only the last ~2 years count. Duplicated texts count once.
 */
export function scamSignals(reviews: Review[]): Scam {
  const seen = new Set<string>();
  const cutoff = Date.now() - 730 * DAY;
  let total = 0;
  const kindCount = new Map<string, number>();
  const hits: { text: string; date: string; rating: number; t: number }[] = [];
  for (const r of reviews) {
    const text = (r.text ?? '').trim();
    const key = text ? text.slice(0, 120).toLowerCase() : `${r.date}|${r.rating}|${r.reviewerReviews}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const t = Date.parse(r.date);
    if (Number.isFinite(t) && t < cutoff) continue;
    total++;
    if (!text || r.rating > 3) continue;
    let first = -1;
    const kinds: string[] = [];
    for (const p of SCAM_PATTERNS) {
      const re = new RegExp(p.re.source, 'gi');
      let m: RegExpExecArray | null;
      while ((m = re.exec(text))) {
        if (!NEGATED.test(text.slice(Math.max(0, m.index - 25), m.index))) {
          kinds.push(p.label);
          if (first < 0 || m.index < first) first = m.index;
          break;
        }
      }
    }
    if (!kinds.length) continue;
    kinds.forEach((k) => kindCount.set(k, (kindCount.get(k) ?? 0) + 1));
    hits.push({ text: quoteAround(text, first), date: Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : '', rating: r.rating, t: Number.isFinite(t) ? t : 0 });
  }
  const count = hits.length;
  const level: Scam['level'] = count >= 4 || (count >= 2 && total > 0 && count / total >= 0.1) ? 'many' : count >= 2 ? 'some' : 'none';
  return {
    level,
    count,
    total,
    kinds: [...kindCount.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k),
    quotes: hits.sort((a, b) => b.t - a.t).slice(0, 4).map(({ text, date, rating }) => ({ text, date, rating })),
  };
}

/**
 * Reviews mentioning "scam" via Google's own keyword filter: litescrape ONLY ($0.002, cached 2 days).
 * placeReviews' backups can't filter by keyword, so an (often genuinely) empty answer would cascade
 * into Apify (~$0.02) on every place page — not worth it for a bonus signal.
 */
export const scamReviews = (placeId: string): Promise<Review[]> =>
  cached('reviews-kw', hash([placeId, 'scam']), DAY, async () => {
    const out = await monidRun<any>('litescrape', '/google/reviews', { queryParams: { place_id: placeId, hl: 'en', sort_by: 'newestFirst', num: 20, query: 'scam' } }, { maxCost: 0.002, timeoutMs: 15_000, attempts: 1 });
    return ((out?.reviews ?? []) as any[]).map((r): Review => ({
      rating: r.rating,
      date: r.iso_date ?? r.date,
      text: String(r.snippet ?? r.text ?? r.extracted_snippet?.original ?? '').replace(/<\/?b>/gi, '').slice(0, 600), // keyword hits come wrapped in <b>
      reviewerReviews: r.user?.reviews ?? 0,
      localGuide: !!r.user?.local_guide,
      photos: [],
    }));
  }).catch(() => [] as Review[]);

/* ------------------------------------------------------ food-safety signals */

export type Hygiene = {
  level: 'none' | 'some' | 'many';
  count: number; // independent reviews (≤3★, last ~2 years) reporting sickness / poor hygiene
  total: number; // reviews scanned in that window
  kinds: string[]; // "food poisoning", "stomach trouble", "pests", "dirty" — most frequent first
  quotes: { text: string; date: string; rating: number }[];
  positives: { label: string; count: number }[]; // "very clean" (3), "open kitchen" (2), "Michelin Guide" (Google)
};

/** Complaint patterns (EN / TH / VN). Kept narrow on purpose: "sick" alone ("sick view") never matches. */
const HYGIENE_PATTERNS: { label: string; re: RegExp }[] = [
  { label: 'food poisoning', re: /food[- ]?poison|\bpoisoned\b|อาหารเป็นพิษ|ngộ độc/i },
  {
    label: 'stomach trouble',
    re: /\b(?:got|get|getting|gotten|became|fell|felt|ended up|been) (?:\w+ )?(?:sick|ill)\b|made (?:us|me|him|her|them|my \w+|everyone|both of us) (?:\w+ )?(?:sick|ill)\b|\bsick (?:after|the (?:next|whole|same)|all night|for (?:\d|a |two|three|days))|threw up|throwing up|\bvomit|\bpuk(?:e|ed|ing)\b|diarrh|upset stomach|stomach (?:ache|pain|cramps?|problems?|issues?|bug|upset|was upset)|tummy (?:ache|issues?|troubles?|upset)|ท้องเสีย|ท้องร่วง|อาเจียน|ปวดท้อง|đau bụng|tiêu chảy|nôn mửa|buồn nôn|bị ói/i,
  },
  { label: 'pests', re: /cockroach|\broach(?:es)?\b|\brats?\b|\bmice\b|\bmouse\b(?! ?pad)|maggots?|แมลงสาบ|con gián|con chuột|có chuột/i },
  { label: 'dirty', re: /\bdirty\b(?! cheap)|\bfilthy\b|unhygienic|unsanitary|poor hygiene|bad hygiene|no hygiene|hair in (?:my|the|our|his|her) (?:food|soup|dish|plate|noodles|rice|drink)|found (?:a )?(?:hair|bug|insect|fly)|สกปรก|ไม่สะอาด|ไม่ถูกสุขลักษณะ|\bbẩn\b|mất vệ sinh|không sạch|không vệ sinh/i },
];

const HYGIENE_POSITIVE: { label: string; re: RegExp }[] = [
  { label: 'very clean', re: /\b(?:very|super|so|really|extremely|spotlessly|squeaky) clean\b|\bspotless\b|\bimmaculate\b|clean and tidy|\bhygienic\b|good hygiene|sạch sẽ|rất sạch|สะอาดมาก|สะอาดสะอ้าน/i },
  { label: 'open kitchen', re: /open kitchen|see (?:them|the (?:chef|cook)s?) (?:cook|prepar)|watch (?:them|the (?:chef|cook)s?) (?:cook|prepar)|cooked (?:fresh )?in front of (?:you|us)|bếp mở|ครัวเปิด/i },
  { label: 'Michelin Guide', re: /michelin|bib gourmand/i },
];

/** Negations and hedges right before a match: "didn't get sick", "nobody got sick", "worried about getting sick". */
const HYGIENE_NEGATED = /\b(?:nobody|no ?one|none of us|neither of us|worried|afraid|scared|fear(?:ed)?|in case|risk of|chance of|avoid|without)\b[^.!?]{0,22}$/i;

/**
 * Food-safety reports in reviews we already have (no extra calls). Same fairness rules as scamSignals:
 * ≥2 independent recent ≤3★ reviews for "some", ≥4 (or ≥10% of recent) for "many", negations don't count,
 * duplicates count once. Positive chips need ≥2 4-5★ reviews, except Michelin when Google lists it.
 */
export function hygieneSignals(reviews: Review[], place?: { type?: string; highlights?: string[] }): Hygiene {
  const seen = new Set<string>();
  const cutoff = Date.now() - 730 * DAY;
  let total = 0;
  const kindCount = new Map<string, number>();
  const posCount = new Map<string, number>();
  const hits: { text: string; date: string; rating: number; t: number }[] = [];
  const matchOne = (re: RegExp, text: string): number => {
    const g = new RegExp(re.source, 'gi');
    let m: RegExpExecArray | null;
    while ((m = g.exec(text))) {
      const before = text.slice(Math.max(0, m.index - 30), m.index);
      if (!NEGATED.test(before) && !HYGIENE_NEGATED.test(before)) return m.index;
    }
    return -1;
  };
  for (const r of reviews) {
    const text = (r.text ?? '').trim();
    const key = text ? text.slice(0, 120).toLowerCase() : `${r.date}|${r.rating}|${r.reviewerReviews}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const t = Date.parse(r.date);
    if (Number.isFinite(t) && t < cutoff) continue;
    total++;
    if (!text) continue;
    if (r.rating >= 4) {
      for (const p of HYGIENE_POSITIVE) if (matchOne(p.re, text) >= 0) posCount.set(p.label, (posCount.get(p.label) ?? 0) + 1);
      continue;
    }
    let first = -1;
    const kinds: string[] = [];
    for (const p of HYGIENE_PATTERNS) {
      const i = matchOne(p.re, text);
      if (i < 0) continue;
      kinds.push(p.label);
      if (first < 0 || i < first) first = i;
    }
    if (!kinds.length) continue;
    kinds.forEach((k) => kindCount.set(k, (kindCount.get(k) ?? 0) + 1));
    hits.push({ text: quoteAround(text, first), date: Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : '', rating: r.rating, t: Number.isFinite(t) ? t : 0 });
  }
  const count = hits.length;
  const level: Hygiene['level'] = count >= 4 || (count >= 2 && total > 0 && count / total >= 0.1) ? 'many' : count >= 2 ? 'some' : 'none';
  const googleMichelin = [place?.type ?? '', ...(place?.highlights ?? [])].some((s) => /michelin|bib gourmand/i.test(s));
  const positives = [...posCount.entries()].filter(([, n]) => n >= 2).map(([label, n]) => ({ label, count: n }));
  if (googleMichelin && !positives.some((p) => p.label === 'Michelin Guide')) positives.push({ label: 'Michelin Guide', count: 0 }); // 0 = listed on Google, not from reviews
  return {
    level,
    count,
    total,
    kinds: [...kindCount.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k),
    quotes: hits.sort((a, b) => b.t - a.t).slice(0, 4).map(({ text, date, rating }) => ({ text, date, rating })),
    positives: positives.sort((a, b) => b.count - a.count),
  };
}

/** Place page: closure + scam signals from cached details/reviews (newest 50 is shared with the AI check). */
export async function placeSignals(placeId: string): Promise<{ trust: Trust; closure: Closure; scam: Scam; hygiene: Hygiene }> {
  const [d, newest, quality, scammy] = await Promise.all([
    placeDetails(placeId),
    placeReviews(placeId, { sort: 'newestFirst', num: 50 }).catch(() => [] as Review[]),
    profileReviews(placeId).catch(() => [] as Review[]),
    scamReviews(placeId),
  ]);
  return { trust: trustSignals(d, newest), closure: closureSignals(d, newest), scam: scamSignals([...newest, ...quality, ...scammy]), hygiene: hygieneSignals([...newest, ...quality], d) };
}

/* ------------------------------------------------------- Chinese travellers */

export type XhsNote = { title: string; desc: string; likes: number; id: string };

export async function xiaohongshu(keyword: string): Promise<XhsNote[]> {
  return cached('xhs', hash(keyword), 7 * DAY, async () => {
    const o = await monidRun<any>(
      'tikhub',
      '/api/v1/xiaohongshu/app_v2/search_notes',
      { queryParams: { keyword, page: 1 } },
      { maxCost: 0.012 },
    );
    const notes: XhsNote[] = [];
    const walk = (v: any) => {
      if (!v || typeof v !== 'object') return;
      if ((v.display_title || v.title) && (v.desc !== undefined || v.liked_count !== undefined || v.interact_info)) {
        notes.push({
          title: v.display_title ?? v.title,
          desc: String(v.desc ?? '').slice(0, 300),
          likes: Number(v.liked_count ?? v.interact_info?.liked_count ?? v.likes ?? 0) || 0,
          id: String(v.id ?? v.note_id ?? ''),
        });
        return;
      }
      for (const k of Object.keys(v)) walk(v[k]);
    };
    walk(o);
    return notes.slice(0, 20);
  });
}

/* ------------------------------------------------------------ Reddit */

export type RedditPost = { id: string; sub: string; title: string; text: string; score: number; comments: number; url: string; date: string };

/** Reddit posts (titles + body, not comments) for a query, newest-relevant first. ~$0.0004, ~1 s. */
export async function redditPosts(query: string): Promise<RedditPost[]> {
  return cached('reddit', hash(query), 7 * DAY, async () => {
    const o = await monidRun<any>('anyapi', '/reddit.search', { body: { query, sort: 'relevance', timeframe: 'all', route: 'bison' } }, { maxCost: 0.002, timeoutMs: 15_000, attempts: 1 });
    const seen = new Set<string>();
    return (o.posts ?? [])
      .filter((p: any) => p && !p.nsfw && !seen.has(p.id) && seen.add(p.id))
      .slice(0, 25)
      .map((p: any) => ({
        id: String(p.id),
        sub: String(p.subreddit ?? ''),
        title: String(p.title ?? ''),
        text: String(p.selftext ?? '').slice(0, 600),
        score: Number(p.score) || 0,
        comments: Number(p.numComments) || 0,
        url: `https://www.reddit.com${p.permalink ?? ''}`,
        date: p.createdUtc ? new Date(Number(p.createdUtc) * (Number(p.createdUtc) < 1e12 ? 1000 : 1)).toISOString().slice(0, 10) : '',
      }));
  });
}

/**
 * Trust adjustment from Reddit threads the digest judged to be about this place (server math, small on purpose:
 * Reddit is a second opinion, the Google signals stay the core). Needs 2+ threads to move the score.
 */
export function withReddit(t: Trust, r: { mentions: number; positive: number; negative: number } | null): Trust {
  if (!r || !r.mentions) return t;
  let delta = 0;
  const flags = [...t.flags];
  if (r.mentions >= 2 && r.negative > r.positive) {
    delta = r.negative >= 3 ? -15 : -10;
    flags.push(`Reddit: ${r.negative} of ${r.mentions} threads about it are negative`);
  } else if (r.mentions >= 2 && r.positive > r.negative) delta = r.positive >= 4 ? 10 : 5;
  return { ...t, flags, score: Math.max(0, Math.min(100, t.score + delta)), reddit: { mentions: r.mentions, positive: r.positive, negative: r.negative, delta } };
}

/* ------------------------------------------------------- profile (in-app) */

export const profileReviews = (placeId: string) =>
  placeReviews(placeId, { sort: 'qualityScore', num: 20 }).then((r) => r.slice(0, 15));

/** Details first; reviews start in parallel but the caller fetches them separately so the sheet paints fast. */
export async function placeProfile(placeId: string) {
  profileReviews(placeId).catch(() => {}); // warm the cache
  const d = await placeDetails(placeId);
  return {
    ...d,
    mapsUrl: mapsLink(d.name, placeId),
    directionsUrl: `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(d.name)}&destination_place_id=${encodeURIComponent(placeId)}`,
    menuImages: d.menuImages.slice(0, 12),
    menuItems: undefined,
  };
}
