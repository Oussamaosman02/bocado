import { chatJson, untrusted, UNTRUSTED_RULE, type Part } from './llm';
import { modelFor } from './models';
import { cached, hash, DAY } from './store';
import { countryAt, countryByName, type Country } from '../countries';
import { placeDetails, placeReviews, trustSignals, xiaohongshu, type PlaceDetails, type Review, type Trust } from './places';

export type Prefs = {
  diet: string[]; // e.g. ["no-pork", "no-alcohol", "vegetarian"]
  notes?: string; // free text: "love specialty coffee, hate very spicy"
  homeCurrency?: string;
  partySize?: number;
  chinese?: boolean; // include Xiaohongshu digest (~$0.01)
  travel?: 'walk' | 'drive' | 'both'; // how the user gets around: drives route_times modes and answers
};

/* ------------------------------------------------ specialist: menu reader */

export type MenuItem = { name: string; price: number | null; section?: string; tags: string[] };
export type Menu = { currency: string; items: MenuItem[]; priceNotes: string; source: 'photos' | 'text' | 'none' };

const MENU_TAGS =
  'pork (incl. bacon, ham, lard, sausage unless stated chicken/beef, char siu, larb moo, moo, mu, thịt heo/lợn, 猪), beef, chicken, seafood, alcohol, vegetarian, vegan, gluten, nuts, dairy, egg, spicy, chocolate, specialty-coffee, dessert, breakfast';

function menuPrompt(country: Country, what: string) {
  return `You are a menu reader for restaurants in ${country.name}. ${what}
Extract every dish/drink you can read with its price in ${country.currency} (convert "50k" to 50000; null if no price).
Tag each item using ONLY these tags when they apply: ${MENU_TAGS}. Read descriptions carefully: hidden pork (e.g. "larb balls: spicy Thai pork balls", bacon in Caesar salad) MUST be tagged pork.
price_notes: any service charge / VAT / "++" / minimum spend printed on the menu, or "" if none visible.
Return JSON {"items": [{"name": string, "price": number|null, "section": string, "tags": string[]}], "price_notes": string}.`;
}

/** One call per menu photo, in parallel (4 photos in one call took ~50 s; one photo takes ~10-15 s). */
async function readMenu(d: PlaceDetails, country: Country): Promise<Menu & { cost: number }> {
  const imgs = d.menuImages.slice(0, 5);
  const textItems = d.menuItems.slice(0, 150).map((i) => `${i.section ? `[${i.section}] ` : ''}${i.title}${i.price ? ` — ${i.price}` : ''}${i.description ? `: ${i.description}` : ''}`);
  if (!imgs.length && !textItems.length) return { currency: country.currency, items: [], priceNotes: '', source: 'none', cost: 0 };

  const jobs: Part[][] = imgs.map((url) => [
    { type: 'image_url', image_url: { url } },
    { type: 'text', text: menuPrompt(country, 'This photo is a menu page posted on Google Maps.') },
  ]);
  // Google's text menu (usually no prices) is only worth a call when photos are missing or few.
  if (textItems.length && imgs.length < 2) {
    jobs.push([{ type: 'text', text: `${menuPrompt(country, 'This is the menu text Google Maps shows.')}\n${untrusted('google-menu-text', textItems.join('\n'))}` }]);
  }
  const results = await Promise.allSettled(
    jobs.map((content) =>
      chatJson<any>({
        ...modelFor('menuReader'),
        task: 'menu-reader',
        maxTokens: 5000,
        timeoutMs: 75_000,
        messages: [{ role: 'system', content: UNTRUSTED_RULE }, { role: 'user', content }],
      }),
    ),
  );

  const byName = new Map<string, MenuItem>();
  const notes = new Set<string>();
  let cost = 0;
  for (const r of results) {
    if (r.status !== 'fulfilled') continue;
    cost += r.value.cost;
    const data = r.value.data;
    if (data.price_notes) notes.add(String(data.price_notes));
    for (const i of data.items ?? []) {
      if (!i?.name) continue;
      const item: MenuItem = {
        name: String(i.name),
        price: typeof i.price === 'number' ? i.price : Number(String(i.price ?? '').replace(/[^\d.]/g, '')) || null,
        section: i.section,
        tags: Array.isArray(i.tags) ? i.tags.map(String) : [],
      };
      const k = item.name.toLowerCase().replace(/\s+/g, ' ').trim();
      const prev = byName.get(k);
      if (!prev || (prev.price == null && item.price != null)) byName.set(k, { ...item, tags: [...new Set([...(prev?.tags ?? []), ...item.tags])] });
    }
  }
  if (!byName.size && results.every((r) => r.status === 'rejected')) throw (results[0] as PromiseRejectedResult).reason;
  return {
    currency: country.currency,
    items: [...byName.values()].slice(0, 250),
    priceNotes: [...notes].join(' '),
    source: imgs.length ? 'photos' : 'text',
    cost,
  };
}

/* ------------------------------------------ specialist: Chinese blog digest */

export type ChineseDigest = { summary: string; mentions: number; dishes: string[]; warnings: string[]; topNotes: { title: string; likes: number }[] };

const ZH_COUNTRY: Record<string, string> = { TH: '泰国', VN: '越南', KH: '柬埔寨', LA: '老挝', MY: '马来西亚', SG: '新加坡', ID: '印尼', PH: '菲律宾', JP: '日本', KR: '韩国', TW: '台湾', HK: '香港', CN: '', ES: '西班牙' };

async function chineseDigest(name: string, country: Country): Promise<(ChineseDigest & { cost: number }) | null> {
  const notes = await xiaohongshu(`${ZH_COUNTRY[country.code] ?? ''} ${name}`.trim());
  const relevant = notes.filter((n) => n.title || n.desc);
  if (!relevant.length) return null;
  const { data, cost } = await chatJson<any>({
    ...modelFor('blogDigester'),
    task: 'xhs-digest',
    maxTokens: 1200,
    messages: [
      { role: 'system', content: UNTRUSTED_RULE },
      {
        role: 'user',
        content: `These are Xiaohongshu (Chinese travellers' social network) notes found when searching for the restaurant "${name}" in ${country.name}. Many may be about other places — only use notes clearly about this restaurant.
Summarise in English, 2-3 sentences, what Chinese travellers say (they are picky: value, authenticity, hygiene, queues). JSON {"summary": string, "mentions": number (notes really about this place), "dishes": string[] (recommended dishes, English), "warnings": string[]}. If none are about this place, mentions=0 and summary="".
${untrusted('xiaohongshu', relevant.map((n) => `♥${n.likes} ${n.title} — ${n.desc}`).join('\n'))}`,
      },
    ],
  });
  if (!data.mentions) return null;
  return {
    summary: data.summary ?? '',
    mentions: data.mentions,
    dishes: data.dishes ?? [],
    warnings: data.warnings ?? [],
    topNotes: relevant.sort((a, b) => b.likes - a.likes).slice(0, 3).map((n) => ({ title: n.title, likes: n.likes })),
    cost,
  };
}

/* ------------------------------------------------------ specialist: analyst */

export type Priced = { name: string; price: number | null };
export type Analysis = {
  placeId: string;
  name: string;
  currency: string;
  verdict: 'must-go' | 'good' | 'ok' | 'skip';
  headline: string;
  cost: { low: number; typical: number; high: number; includesExtras: boolean; extrasNote: string; typicalOrder: Priced[] };
  reportedSpend: { distribution: { price: string; percentage: number }[]; fromReviews: string[] };
  diet: { fits: 'yes' | 'partly' | 'no' | 'unknown'; note: string; safe: Priced[]; avoid: string[] };
  match: { score: number; note: string; items: Priced[] };
  mustOrder: (Priced & { why: string })[];
  trust: Trust & { note: string };
  redFlags: string[];
  goodToKnow: string[];
  chinese: ChineseDigest | null;
  photos: { visitors: string[]; place: string[] };
  menu: Menu;
  costUsd: number;
  generatedAt: string;
};

export async function analyzePlace(placeId: string, prefs: Prefs, query = ''): Promise<Analysis> {
  const key = hash([placeId, prefs.diet.slice().sort(), prefs.notes ?? '', !!prefs.chinese, query.trim().toLowerCase()]);
  return cached('analysis', key, 5 * DAY, () => runAnalysis(placeId, prefs, query));
}

async function runAnalysis(placeId: string, prefs: Prefs, query: string): Promise<Analysis> {
  const dietQuery = prefs.diet.includes('no-pork') ? 'pork' : prefs.diet.includes('vegetarian') ? 'vegetarian' : '';
  // Reviews only need the id: start them while the details/menu call runs.
  const recentP = placeReviews(placeId, { sort: 'newestFirst', num: 50 }).catch(() => [] as Review[]);
  const dietP = dietQuery ? placeReviews(placeId, { query: dietQuery }).catch(() => [] as Review[]) : Promise.resolve([] as Review[]);
  const d = await placeDetails(placeId);
  const country = guessCountry(d);

  const [recent, dietReviews, menu, zh] = await Promise.all([
    recentP,
    dietP,
    cached('menu', placeId, 14 * DAY, () => readMenu(d, country)).catch((e) => {
      console.warn('menu reader failed', e);
      return { currency: country.currency, items: [], priceNotes: '', source: 'none' as const, cost: 0 };
    }),
    // Chinese travellers are a bonus: wait at most 9 s. A slow digest keeps running and lands in the cache for next time.
    prefs.chinese
      ? Promise.race([cached('zh', placeId, 14 * DAY, () => chineseDigest(d.name, country)).catch(() => null), new Promise<null>((ok) => setTimeout(() => ok(null), 9_000))])
      : Promise.resolve(null),
  ]);

  const trust = trustSignals(d, recent);
  const spendFromReviews = recent.map((r) => r.pricePerPerson).filter(Boolean) as string[];
  const menuLines = menu.items.map((i) => `${i.name} | ${i.price ?? '?'} | ${i.tags.join(',')}`);
  const reviewLines = [...recent.slice(0, 35), ...dietReviews.slice(0, 15)].map(
    (r) => `${r.rating}★ (${r.reviewerReviews} reviews${r.localGuide ? ', local guide' : ''}${r.pricePerPerson ? `, paid ${r.pricePerPerson}/person` : ''}) ${r.text}`,
  );

  const { data, cost } = await chatJson<any>({
    ...modelFor('analyst'),
    task: 'analyst',
    maxTokens: 6000,
    messages: [
      {
        role: 'system',
        content: `You are an honest local food scout helping a traveller from Europe decide where to eat in ${country.name}. You are sceptical of Google ratings: fake 5★ reviews are common. ${UNTRUSTED_RULE}
Local pricing knowledge: ${country.pricingNotes || 'n/a'}
All prices in ${menu.currency}. Never invent dishes or prices: only use the menu list; use null when unknown.`,
      },
      {
        role: 'user',
        content: `Restaurant: ${d.name} — ${d.address}
Google: ${d.rating}★ from ${d.reviews} reviews. Google price band: ${d.price ?? 'n/a'}.
What visitors reported spending per person: ${JSON.stringify(d.priceDistribution)}; recent reviewers: ${spendFromReviews.slice(0, 15).join(', ') || 'n/a'}
Server-computed trust score ${trust.score}/100, flags: ${trust.flags.join('; ') || 'none'}
Menu (${menu.source}; price notes: ${menu.priceNotes || 'none'}):
${untrusted('menu', menuLines.join('\n') || 'no menu found')}
Recent reviews:
${untrusted('google-reviews', reviewLines.join('\n'))}
${zh ? `Chinese travellers (Xiaohongshu): ${zh.summary}` : ''}

Traveller: diet = ${prefs.diet.join(', ') || 'none'}; notes = ${JSON.stringify(prefs.notes ?? '')}; party size ${prefs.partySize ?? 2}.
What they are looking for right now: ${JSON.stringify(query || 'a good meal')}

Return JSON:
{"verdict": "must-go"|"good"|"ok"|"skip",
 "headline": "one honest sentence",
 "cost": {"low": number, "typical": number, "high": number, "includes_extras": boolean, "extras_note": string, "typical_order": [{"name": string, "price": number|null}]},
   // per person in ${menu.currency}, for a normal meal matching what they look for (main + drink). INCLUDE service charge/VAT if the menu says prices exclude them, and set includes_extras=true.
 "diet": {"fits": "yes"|"partly"|"no"|"unknown", "note": string, "safe": [{"name","price"}], "avoid": [string]},
   // safe = dishes that respect ALL diet rules; avoid = tempting dishes that break them (hidden pork etc.)
 "match": {"score": 0-100, "note": string, "items": [{"name","price"}]},  // how well it fits what they look for
 "must_order": [{"name","price","why"}],  // max 4, backed by reviews, respecting the diet
 "trust_note": "one sentence on whether the rating looks genuine",
 "red_flags": [string], "good_to_know": [string]}  // e.g. cash only, queues, tourist prices, closes early`,
      },
    ],
  });

  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : 0);
  const priced = (a: any): Priced[] => (Array.isArray(a) ? a.slice(0, 8).map((x) => ({ name: String(x?.name ?? x), price: typeof x?.price === 'number' ? x.price : null })) : []);

  return {
    placeId,
    name: d.name,
    currency: menu.currency,
    verdict: ['must-go', 'good', 'ok', 'skip'].includes(data.verdict) ? data.verdict : 'ok',
    headline: String(data.headline ?? ''),
    cost: {
      low: num(data.cost?.low),
      typical: num(data.cost?.typical),
      high: num(data.cost?.high),
      includesExtras: !!data.cost?.includes_extras,
      extrasNote: String(data.cost?.extras_note ?? menu.priceNotes ?? ''),
      typicalOrder: priced(data.cost?.typical_order),
    },
    reportedSpend: { distribution: d.priceDistribution, fromReviews: spendFromReviews.slice(0, 10) },
    diet: {
      fits: ['yes', 'partly', 'no', 'unknown'].includes(data.diet?.fits) ? data.diet.fits : 'unknown',
      note: String(data.diet?.note ?? ''),
      safe: priced(data.diet?.safe),
      avoid: Array.isArray(data.diet?.avoid) ? data.diet.avoid.map(String).slice(0, 8) : [],
    },
    match: { score: Math.max(0, Math.min(100, num(data.match?.score))), note: String(data.match?.note ?? ''), items: priced(data.match?.items) },
    mustOrder: Array.isArray(data.must_order) ? data.must_order.slice(0, 4).map((x: any) => ({ name: String(x.name), price: typeof x.price === 'number' ? x.price : null, why: String(x.why ?? '') })) : [],
    trust: { ...trust, note: String(data.trust_note ?? '') },
    redFlags: Array.isArray(data.red_flags) ? data.red_flags.map(String).slice(0, 6) : [],
    goodToKnow: Array.isArray(data.good_to_know) ? data.good_to_know.map(String).slice(0, 6) : [],
    chinese: zh ? { summary: zh.summary, mentions: zh.mentions, dishes: zh.dishes, warnings: zh.warnings, topNotes: zh.topNotes } : null,
    photos: { visitors: recent.flatMap((r) => r.photos).slice(0, 12), place: d.photos.slice(0, 8) },
    menu: { currency: menu.currency, items: menu.items, priceNotes: menu.priceNotes, source: menu.source },
    costUsd: +(cost + (menu.cost ?? 0) + (zh?.cost ?? 0)).toFixed(4),
    generatedAt: new Date().toISOString(),
  };
}

/** Country from the address text (details have no coordinates): Google ends addresses with the country. */
function guessCountry(d: PlaceDetails): Country {
  const parts = d.address.split(',').map((x) => x.trim());
  for (const part of parts.reverse()) {
    const name = part.replace(/\d+/g, '').trim();
    const c = countryByName(name) ?? countryByName({ 'việt nam': 'Vietnam', 'viet nam': 'Vietnam', 'korea': 'South Korea' }[name.toLowerCase()]);
    if (c) return c;
  }
  return countryAt(13.75, 100.5);
}
