import { env } from './env';

/**
 * Backfill: Google data comes from Monid's litescrape first (cheapest). When it is slow or down,
 * other sources race in: treg.to (Serper, its routed reviews) and Apify / SerpApi through Monid.
 * Every source is normalised to the litescrape shape, so the rest of the app never knows.
 */

export type Source<T> = { name: string; run: () => Promise<T>; ok?: (v: T) => boolean };

/**
 * Start the first source; if it fails, or has not answered after `hedgeMs`, start the next one too.
 * The first good answer wins. If all fail, throw the first source's error (or return the last
 * not-ok value, e.g. a genuinely empty result).
 */
export function firstGood<T>(label: string, all: Source<T>[], hedgeMs: number): Promise<T> {
  // BACKFILL_SKIP=litescrape,treg-serper lets us test the later sources.
  const skip = (process.env.BACKFILL_SKIP ?? '').split(',').filter(Boolean);
  const sources = all.filter((s) => !skip.includes(s.name));
  return new Promise((resolve, reject) => {
    let started = 0;
    let finished = 0;
    let done = false;
    let firstErr: unknown = null;
    let fallbackValue: { v: T } | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const t0 = Date.now();

    const settleIfAllDone = () => {
      if (done || finished < sources.length || started < sources.length) return;
      done = true;
      if (fallbackValue) resolve(fallbackValue.v);
      else reject(firstErr ?? new Error(`${label}: no source answered`));
    };
    const next = () => {
      if (done || started >= sources.length) return settleIfAllDone();
      const s = sources[started++];
      if (timer) clearTimeout(timer);
      if (started < sources.length) timer = setTimeout(next, hedgeMs);
      s.run().then(
        (v) => {
          finished++;
          if (done) return;
          if (!s.ok || s.ok(v)) {
            done = true;
            if (timer) clearTimeout(timer);
            if (started > 1 || s !== sources[0]) console.log(JSON.stringify({ backfill: label, servedBy: s.name, ms: Date.now() - t0 }));
            resolve(v);
            return;
          }
          fallbackValue ??= { v };
          next();
          settleIfAllDone();
        },
        (e) => {
          finished++;
          firstErr ??= e;
          console.warn(JSON.stringify({ backfill: label, failed: s.name, error: String((e as Error)?.message ?? e).slice(0, 140) }));
          if (done) return;
          next();
          settleIfAllDone();
        },
      );
    };
    next();
  });
}

/** Call a treg.to catalog endpoint (credential injected by treg; billed from the team balance). */
export async function tregCall<T = any>(endpointId: string, body: unknown, { timeoutMs = 20_000, query }: { timeoutMs?: number; query?: Record<string, string> } = {}): Promise<T> {
  const qs = query ? `?${new URLSearchParams(query)}` : '';
  const t0 = Date.now();
  const r = await fetch(`https://treg.to/call/${endpointId}${qs}`, {
    method: 'POST',
    headers: { 'X-Treg-Token': env.tregKey(), 'content-type': 'application/json', 'X-Treg-Client': 'bocado' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`treg ${endpointId}: ${r.status} ${JSON.stringify(j?.detail ?? j).slice(0, 160)}`);
  console.log(JSON.stringify({ treg: endpointId, ms: Date.now() - t0, by: r.headers.get('x-treg-served-by') ?? undefined }));
  return j as T;
}

/* ------------------------------------------------------------ normalisers */

const lowerKeys = (o: Record<string, string> | undefined) => (o ? Object.fromEntries(Object.entries(o).map(([k, v]) => [k.toLowerCase(), v])) : undefined);

/** Serper / Apify (damilo) place row → litescrape local_results row. */
export function fromSerperPlace(x: any) {
  return {
    title: x.title,
    place_id: x.placeId,
    data_id: x.fid,
    data_cid: x.cid,
    gps_coordinates: x.latitude != null ? { latitude: x.latitude, longitude: x.longitude } : undefined,
    rating: x.rating ?? null,
    reviews: x.ratingCount ?? 0,
    type: x.type ?? x.types?.[0] ?? '',
    types: x.types ?? (x.type ? [x.type] : []),
    address: x.address ?? '',
    website: x.website ?? null,
    phone: x.phoneNumber ?? null,
    thumbnail: x.thumbnailUrl ?? null,
    operating_hours: lowerKeys(x.openingHours),
    price: x.priceLevel ?? undefined,
    permanently_closed: false,
  };
}

/** Any review row (treg routed providers, Apify compass) → litescrape review row. */
export function toLiteReview(r: any) {
  return {
    rating: r.rating ?? r.stars ?? 0,
    iso_date: r.date ?? r.iso_date ?? r.publishedAtDate ?? r.publishAt ?? '',
    snippet: r.text ?? r.snippet ?? r.textTranslated ?? r.review_text ?? '',
    user: {
      reviews: r.author?.reviews ?? r.user?.reviews ?? r.reviewerNumberOfReviews ?? 0,
      local_guide: !!(r.author?.local_guide ?? r.user?.local_guide ?? r.isLocalGuide),
    },
    details: r.details ?? (r.reviewContext ? { price_per_person: r.reviewContext['Price per person'], meal_type: r.reviewContext['Meal type'] } : undefined),
    images: r.images ?? r.reviewImageUrls ?? [],
  };
}
