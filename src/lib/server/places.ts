import { monidRun } from './monid';
import { firstGood, tregCall, fromSerperPlace, toLiteReview } from './backfill';
import { cached, hash, HOUR, DAY, putFile, getFile } from './store';
import { chatJson } from './llm';
import { modelFor } from './models';
import { countryAt, countryByCode, type Country } from '../countries';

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
};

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
  return cached('search', hash(qp), 6 * HOUR, () =>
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
      9_000,
    ),
  );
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

export async function searchPlaces(p: SearchParams) {
  const country = await resolveCountry(p.lat, p.lon, p.cc);
  const langs: { tag: string; q: string; hl: string }[] = [{ tag: 'en', q: p.q, hl: 'en' }];
  // The English search starts right away; local + Chinese searches follow as soon as the translation is back.
  const first = mapsSearch(p.q, p.lat, p.lon, 'en', !!p.openNow);
  if (p.multilingual !== false) {
    try {
      const t = await translateQuery(p.q, country);
      if (country.lang !== 'en' && t.local) langs.push({ tag: 'local', q: t.local, hl: country.lang });
      if (t.zh && !country.lang.startsWith('zh')) langs.push({ tag: 'zh', q: t.zh, hl: 'zh-CN' });
    } catch (e) {
      console.warn('translate failed', e);
    }
  }
  const runs = await Promise.allSettled(langs.map((l, i) => (i === 0 ? first : mapsSearch(l.q, p.lat, p.lon, l.hl, !!p.openNow))));

  const byId = new Map<string, Place>();
  runs.forEach((r, i) => {
    if (r.status !== 'fulfilled') return;
    for (const x of r.value) {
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
  }
  places.sort((a, b) => b.score + b.foundIn.length * 0.03 - (a.score + a.foundIn.length * 0.03));
  rememberCoords(places);
  return { country, places, queries: langs };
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
};

const bigImg = (u: string) => u.replace(/=(s0|w\d+-h\d+[^=]*|n-k-no)$/, '=w1200');

export async function placeDetails(placeId: string): Promise<PlaceDetails> {
  return cached('details2', placeId, 3 * DAY, async () => {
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
            return { place: pr ? { ...pr, hours: pr.hours ?? pr.operating_hours, images: pr.images ?? (pr.thumbnail ? [{ image: pr.thumbnail }] : []) } : null, menu: pr?.menu?.link ? { link: pr.menu.link } : {} };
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
            return { place: { ...row, hours: row.operating_hours, images: x.thumbnailUrl ? [{ image: x.thumbnailUrl }] : [] }, menu: {} };
          },
        },
      ],
      14_000,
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
  });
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
  return cached('reviews', hash(qp), 2 * DAY, async () => {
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
            const out = await monidRun<any>('apify', '/compass/google-maps-reviews-scraper', { body: { placeIds: [placeId], maxReviews: kw ? 50 : want, reviewsSort: opts.sort === 'ratingLow' ? 'lowestRanking' : opts.sort === 'qualityScore' ? 'mostRelevant' : 'newest', language: 'en', personalData: false } }, { maxCost: 0.02, timeoutMs: 35_000, attempts: 1 });
            return keep((Array.isArray(out) ? out : (out?.items ?? [])).map(toLiteReview));
          },
        },
      ],
      kw ? 15_000 : 11_000,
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
  };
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
