/**
 * "AI check" of one restaurant: real menu prices, cost per person, diet/allergy conflicts, review trust, scams,
 * food safety, closures, Chinese travellers (Xiaohongshu) and Reddit threads.
 *
 * Sources: Google place details, menu photos and reviews (via Monid, see places.ts), the restaurant's own menu link
 * (web.ts, with a real browser fallback), Xiaohongshu and Reddit. Menu photos are read by a vision model one photo per
 * call, in parallel; the analyst model then writes the verdict. Prices are converted and checked in code, never by a model.
 *
 * Speed: results are cached per place (HOURS_TTL for opening hours, ANALYSIS_TTL for the rest). With a time budget the
 * caller gets a quick partial check (partial=true, `missing` lists what is not checked yet) while the deep check keeps
 * running into the cache. A new focus or diet re-filters a cached analysis without calling a model again.
 */
import { chatJson, untrusted, UNTRUSTED_RULE, type Part } from './llm';
import { modelFor } from './models';
import { cached, peek, within, hash, MIN, HOUR, DAY } from './store';
import { countryAt, countryByCode, countryByName, type Country } from '../countries';
import { conflictsFor, hasProfile, hiddenFor, normalizeProfile, profileText, severeOnes, type Allergies, type Spice } from '../dishes';
import { safeFetch, htmlToText, hasPrices, renderPage } from './web';
import { placeDetails, placeReviews, parsePrice, trustSignals, xiaohongshu, closureSignals, scamSignals, scamReviews, hygieneSignals, redditPosts, withReddit, type PlaceDetails, type Review, type Trust, type Closure, type Scam, type Hygiene } from './places';

export type Prefs = {
  diet: string[]; // e.g. ["no-pork", "no-alcohol", "vegetarian"]
  notes?: string; // free text: "love specialty coffee, hate very spicy"
  homeCurrency?: string;
  partySize?: number;
  chinese?: boolean; // include Xiaohongshu digest (~$0.01)
  travel?: 'walk' | 'drive' | 'both'; // how the user gets around: drives route_times modes and answers
  allergies?: Allergies; // { peanut: 'severe', egg: 'avoid', … } (see src/lib/dishes.ts)
  spice?: Spice;
};

/* ------------------------------------------------ specialist: menu reader */

/** tags = listed / certain from the menu; likely = usual recipe (menu reader + src/lib/dishes.ts), not stated on the menu. */
export type MenuItem = { name: string; price: number | null; section?: string; tags: string[]; likely?: string[] };
export type Menu = { currency: string; items: MenuItem[]; priceNotes: string; source: 'photos' | 'web' | 'web+photos' | 'text' | 'none'; link?: string | null };

const MENU_TAGS =
  'pork (incl. bacon, ham, lard, sausage unless stated chicken/beef, char siu, larb moo, moo, mu, thịt heo/lợn, 猪), beef, chicken, seafood, fish, alcohol, vegetarian, vegan, spicy, chocolate, specialty-coffee, dessert, breakfast; allergens: peanut, tree-nut, shellfish, shrimp-paste, fish-sauce, oyster-sauce, egg, dairy, gluten, soy, sesame, lard, msg';

const TAG_OK = new Set(['pork', 'beef', 'chicken', 'seafood', 'fish', 'alcohol', 'vegetarian', 'vegan', 'spicy', 'chocolate', 'specialty-coffee', 'dessert', 'breakfast', 'nuts',
  'peanut', 'tree-nut', 'shellfish', 'shrimp-paste', 'fish-sauce', 'oyster-sauce', 'egg', 'dairy', 'gluten', 'soy', 'sesame', 'lard', 'msg']);

function menuPrompt(country: Country, what: string) {
  return `You are a menu reader for restaurants in ${country.name}. ${what}
Extract every dish/drink you can read with its price in ${country.currency} (convert "50k" to 50000; null if no price).
Tag each item using ONLY these tags when they apply: ${MENU_TAGS}. Read descriptions carefully: hidden pork (e.g. "larb balls: spicy Thai pork balls", bacon in Caesar salad) MUST be tagged pork.
"tags" = what the menu text/photo shows or the dish name makes certain (e.g. "peanut" for "peanut sauce", "shellfish" for "shrimp"). "likely" = allergens/meats the standard local recipe almost always has but the menu doesn't say (e.g. pad thai: peanut, fish-sauce, egg, shellfish for dried shrimp; som tam: peanut, fish-sauce, shellfish; Thai curries: shrimp-paste, fish-sauce; stir-fried greens: oyster-sauce). Never put a tag in both. Coconut milk is NOT dairy. Use only the tag words listed.
Buffet / all-you-can-eat / set menus: ALWAYS add each ticket or tier price as its own item (section "Buffet", name like "Buffet 299K – adult" or "Vé trẻ em / child ticket"), even when it is printed in a header, banner or footer rather than in the list. Dishes included in a buffet get price null.
price_notes: any service charge / VAT / "++" / minimum spend printed on the menu, or "" if none visible.
Return JSON {"items": [{"name": string, "price": number|null, "section": string, "tags": string[], "likely": string[]}], "price_notes": string}.`;
}

/** Restaurant's own menu page (Google's "Menu link", else the website): page text, a PDF, an image, plus PDF/image menus linked from the page. */
async function webMenuJobs(link: string, country: Country): Promise<Part[][]> {
  const host = (() => { try { return new URL(link).hostname; } catch { return link; } })();
  const what = `This is the restaurant's own online menu (${host}). It may list several branches; use the prices it shows.`;
  const asJob = (r: Awaited<ReturnType<typeof safeFetch>>): Part[] | null => {
    if (r.status >= 400) return null;
    const data = `data:${r.type};base64,${r.buf.toString('base64')}`;
    if (r.type === 'application/pdf') return [{ type: 'file', file: { filename: r.url.split('/').pop() || 'menu.pdf', file_data: data } }, { type: 'text', text: menuPrompt(country, what) }];
    if (r.type.startsWith('image/')) return [{ type: 'image_url', image_url: { url: data } }, { type: 'text', text: menuPrompt(country, what) }];
    return null;
  };
  const textJobs = (text: string, src: string) => {
    // ~7k chars per call: a whole menu page in one call overflows the reader's output and falls back to a slow model.
    const out: Part[][] = [];
    for (let i = 0; i < Math.min(text.length, 35_000); i += 7_000) out.push([{ type: 'text', text: `${menuPrompt(country, what)}\n${untrusted(`web ${src}`, text.slice(i, i + 7_000))}` }]);
    return out;
  };
  const imgJob = (url: string): Part[] => [{ type: 'image_url', image_url: { url } }, { type: 'text', text: menuPrompt(country, what) }];

  const page = await safeFetch(link, 12_000).catch(() => null);
  const direct = page && asJob(page);
  if (direct) return [direct];
  const jobs: Part[][] = [];
  if (page && page.status < 400) {
    const html = page.buf.toString('utf8');
    const { text } = htmlToText(html);
    if (hasPrices(text)) jobs.push(...textJobs(text, page.url));
    // Menus often live in a linked PDF or as images on the page: follow up to 3 whose URL says "menu"/"thuc-don"/"carta".
    const MENUISH = /menu|thuc[-_]?don|carta|card|price|bang[-_]?gia|เมนู/i;
    const refs = [...html.matchAll(/(?:href|src|data-src)=["']([^"'#]+\.(?:pdf|jpe?g|png|webp))(?:\?[^"']*)?["']/gi)].map((m) => m[1]);
    const picks = [...new Set(refs.filter((u) => MENUISH.test(u)).map((u) => { try { return new URL(u, page.url).toString(); } catch { return ''; } }).filter(Boolean))].slice(0, 3);
    const extra = await Promise.allSettled(picks.map((u) => safeFetch(u, 12_000)));
    for (const r of extra) if (r.status === 'fulfilled' && r.value.buf.length > 20_000) { const j = asJob(r.value); if (j) jobs.push(j); }
  }
  if (jobs.length) return jobs;
  // Blocked, or no prices in the plain HTML (JavaScript-built menu, menu as images): open it in a real browser.
  const r = await renderPage(link, { shots: 4 }).catch((e) => {
    console.warn('renderPage failed', link, (e as Error)?.message);
    return null;
  });
  if (!r) return [];
  if (hasPrices(r.text)) jobs.push(...textJobs(r.text, r.url));
  // Large images on a menu page are usually the menu itself.
  jobs.push(...r.images.slice(0, 4).map(imgJob));
  if (!jobs.length) jobs.push(...r.shots.map((b) => imgJob(`data:image/jpeg;base64,${b.toString('base64')}`)));
  return jobs;
}

/** Google's own text menu as menu items, no AI (fallback while the photos are still being read). */
function googleTextMenu(d: PlaceDetails, country: Country): Menu & { cost: number } {
  const items = d.menuItems.slice(0, 150).map((i): MenuItem => ({ name: i.title, price: Number(String(i.price ?? '').replace(/[^\d.]/g, '')) || null, section: i.section, tags: [] }));
  return { currency: country.currency, items, priceNotes: '', source: items.length ? 'text' : 'none', link: d.menuLink ?? d.website ?? null, cost: 0 };
}

/** One call per menu photo, in parallel (4 photos in one call took ~50 s; one photo takes ~10-15 s), plus the restaurant's own menu link.
 * The photos start at once; the website (fetch, then maybe a real browser) runs alongside, capped at 30 s. */
async function readMenu(d: PlaceDetails, country: Country): Promise<Menu & { cost: number }> {
  // Google often has 10-20 menu pages; the sets/platters page is rarely in the first 5.
  const imgs = d.menuImages.slice(0, 12);
  const link = d.menuLink ?? d.website ?? null;
  const textItems = d.menuItems.slice(0, 150).map((i) => `${i.section ? `[${i.section}] ` : ''}${i.title}${i.price ? ` — ${i.price}` : ''}${i.description ? `: ${i.description}` : ''}`);
  const read = (content: Part[]) =>
    chatJson<any>({ ...modelFor('menuReader'), task: 'menu-reader', maxTokens: 5000, timeoutMs: 40_000, messages: [{ role: 'system', content: UNTRUSTED_RULE }, { role: 'user', content }] });
  const photoJobs: Part[][] = imgs.map((url): Part[] => [
    { type: 'image_url', image_url: { url } },
    { type: 'text', text: menuPrompt(country, 'This photo is a menu page posted on Google Maps.') },
  ]);
  // Google's text menu (usually no prices) is only worth a call when photos are missing or few.
  if (textItems.length && imgs.length < 2) {
    photoJobs.push([{ type: 'text', text: `${menuPrompt(country, 'This is the menu text Google Maps shows.')}\n${untrusted('google-menu-text', textItems.join('\n'))}` }]);
  }
  const photoRuns = Promise.allSettled(photoJobs.map(read));
  const webJobs = link
    ? await within(
        webMenuJobs(link, country).catch((e) => {
          console.warn('web menu failed', link, e?.message ?? e);
          return [] as Part[][];
        }),
        30_000,
        [] as Part[][],
      )
    : [];
  if (!photoJobs.length && !webJobs.length) return { currency: country.currency, items: [], priceNotes: '', source: 'none', link, cost: 0 };
  const results = [...(await Promise.allSettled(webJobs.map(read))), ...(await photoRuns)];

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
        likely: Array.isArray(i.likely) ? i.likely.map(String) : [],
      };
      const k = item.name.toLowerCase().replace(/\s+/g, ' ').trim();
      const prev = byName.get(k);
      if (!prev || (prev.price == null && item.price != null)) byName.set(k, { ...item, tags: [...new Set([...(prev?.tags ?? []), ...item.tags])], likely: [...new Set([...(prev?.likely ?? []), ...(item.likely ?? [])])] });
    }
  }
  if (!byName.size && results.every((r) => r.status === 'rejected')) throw (results[0] as PromiseRejectedResult).reason;
  return {
    currency: country.currency,
    items: [...byName.values()].slice(0, 400),
    priceNotes: [...notes].join(' '),
    source: webJobs.length && imgs.length ? 'web+photos' : webJobs.length ? 'web' : imgs.length ? 'photos' : 'text',
    link,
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

/* ------------------------------------------------ specialist: Reddit digest */

export type RedditThread = { title: string; sub: string; url: string; score: number; date: string; stance: 'positive' | 'negative' | 'mixed' };
export type RedditDigest = { summary: string; mentions: number; positive: number; negative: number; dishes: string[]; warnings: string[]; threads: RedditThread[] };

/** "Pad Thai Fai Ta Lu (ผัดไทยไฟทะลุ)" → "Pad Thai Fai Ta Lu": the Latin name is what travellers type on Reddit. */
function searchName(name: string) {
  const short = name.split(/\s[-–|·]\s|\(|（/)[0].trim();
  return /[a-z]/i.test(short) ? short : name;
}

/** City from a Google address: the part just before the country, without postcodes ("Bangkok 10110, Thailand" → "Bangkok"). */
function cityOf(address: string, country: Country) {
  const parts = address.split(',').map((x) => x.replace(/\d+/g, '').trim()).filter(Boolean);
  const i = parts.findIndex((x) => countryByName(x)?.code === country.code || /việt nam|viet nam/i.test(x));
  const city = i > 0 ? parts[i - 1] : parts.at(-1) ?? '';
  const clean = city.replace(/^(Chang Wat|Tỉnh|Thành phố|Krung Thep Maha Nakhon)\s*/i, '').trim();
  if (!/[a-z]/i.test(clean)) return country.name;
  // Redditors write "Hanoi", "Saigon", "Da Nang": no diacritics.
  const plain = clean.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/gi, 'd');
  return ({ 'ha noi': 'Hanoi', 'ho chi minh': 'Saigon', 'ho chi minh city': 'Saigon', 'da nang': 'Da Nang', 'hoi an': 'Hoi An' } as Record<string, string>)[plain.toLowerCase()] ?? plain;
}

async function redditDigest(name: string, address: string, country: Country): Promise<(RedditDigest & { cost: number }) | null> {
  const n = searchName(name);
  const city = cityOf(address, country);
  // Exact name + city first; a distinctive name alone catches threads that only say the neighbourhood.
  const [a, b] = await Promise.all([redditPosts(`"${n}" ${city}`).catch(() => []), n.split(/\s+/).length >= 2 ? redditPosts(`"${n}"`).catch(() => []) : Promise.resolve([])]);
  const posts = [...new Map([...a, ...b].map((p) => [p.id, p])).values()].slice(0, 30);
  if (!posts.length) return null;
  const { data, cost } = await chatJson<any>({
    ...modelFor('blogDigester'),
    task: 'reddit-digest',
    maxTokens: 1500,
    messages: [
      { role: 'system', content: UNTRUSTED_RULE },
      {
        role: 'user',
        content: `These Reddit posts came up when searching for the restaurant "${name}" (${address}). Many are about other places, other cities or a different business with a similar name — only use posts clearly about THIS restaurant. Watch for self-promotion (the owner or a "friend" posting) and do not count it as positive.
For each relevant post give its index and stance towards this restaurant. Then summarise in English, 1-2 sentences, what Redditors say (value, authenticity, tourist trap, queues, hygiene).
JSON {"relevant": [{"i": number, "stance": "positive"|"negative"|"mixed"}], "summary": string, "dishes": string[] (dishes they recommend here, English), "warnings": string[]}. If none are about this place, relevant=[] and summary="".
${untrusted('reddit', posts.map((p, i) => `[${i}] r/${p.sub} · ${p.date} · ${p.score}↑ ${p.comments} comments · ${p.title}\n${p.text}`).join('\n\n'))}`,
      },
    ],
  });
  const rel: { i: number; stance: RedditThread['stance'] }[] = (Array.isArray(data.relevant) ? data.relevant : [])
    .filter((r: any) => Number.isInteger(r?.i) && posts[r.i] && ['positive', 'negative', 'mixed'].includes(r.stance));
  const uniq = [...new Map(rel.map((r) => [r.i, r])).values()];
  if (!uniq.length) return null;
  const threads = uniq.map((r) => ({ title: posts[r.i].title, sub: posts[r.i].sub, url: posts[r.i].url, score: posts[r.i].score, date: posts[r.i].date, stance: r.stance }));
  return {
    summary: String(data.summary ?? ''),
    mentions: threads.length,
    positive: threads.filter((t) => t.stance === 'positive').length,
    negative: threads.filter((t) => t.stance === 'negative').length,
    dishes: (Array.isArray(data.dishes) ? data.dishes : []).map(String).slice(0, 6),
    warnings: (Array.isArray(data.warnings) ? data.warnings : []).map(String).slice(0, 4),
    threads: threads.sort((x, y) => y.score - x.score).slice(0, 5),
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
  diet: { fits: 'yes' | 'partly' | 'no' | 'unknown'; note: string; safe: Priced[]; avoid: string[]; warnings?: string[] }; // warnings: server-made (severe allergy cross-contact, jay, spice)
  match: { score: number; note: string; items: Priced[] };
  mustOrder: (Priced & { why: string })[];
  trust: Trust & { note: string };
  redFlags: string[];
  goodToKnow: string[];
  chinese: ChineseDigest | null;
  reddit?: RedditDigest | null; // Reddit threads about this place (missing in older cached analyses)
  closure?: Closure; // "did it close?" (server-computed; missing in older cached analyses)
  scam?: Scam; // scam / tourist-trap reports in reviews (server-computed)
  hygiene?: Hygiene; // food-poisoning / hygiene reports in reviews (server-computed)
  photos: { visitors: string[]; place: string[] };
  menu: Menu;
  costUsd: number;
  generatedAt: string;
  // Speed: one deep analysis per place is shared by every user and focus (see analyzePlace). Missing in older cached analyses.
  partial?: boolean; // quick check: the deep check did not finish in the time budget (it keeps running into the cache)
  missing?: string[]; // what this result could not include yet (menu photos still being read, AI verdict, …)
  profile?: string; // the diet profile the AI diet block was written for; other profiles get a re-filter without AI
  cc?: string;
  google?: { rating: number | null; reviews: number; price: string | null; openState: string; hours: Record<string, string> | null; checkedAt: string };
  focus?: string;
};

/** Open-now and opening hours are refreshed after this; the rest of a deep analysis lives a day. */
const HOURS_TTL = 6 * HOUR;
const ANALYSIS_TTL = DAY;
/** In the (background) deep check: wait this long for the menu photos, then analyse without them. A slower read still lands in the menu cache. */
const MENU_WAIT_MS = 25_000;

const profileKey = (prefs: Prefs) => {
  const p = normalizeProfile(prefs);
  return hash([p.diet.slice().sort(), Object.entries(p.allergies).sort(), p.spice, prefs.notes ?? '']);
};

/**
 * One deep analysis per place per 24 h (menu photos, reviews, Reddit, analyst model), shared by every user and focus;
 * the caller's diet profile and focus are applied on top without AI (personalize).
 * budgetMs (the chat agent): a slow deep check never blocks. When the budget runs out we return a quick check from what is
 * already in (Google card, reviews, cached or Google-text menu) marked partial + missing; the deep check keeps running into the cache.
 */
export async function analyzePlace(placeId: string, prefs: Prefs, query = '', opts: { budgetMs?: number } = {}): Promise<Analysis> {
  const t0 = Date.now();
  // A deep check that had to go without the menu photos is redone as soon as the menu read lands in its cache.
  const prev = await peek<Analysis>('analysis3', placeId, ANALYSIS_TTL);
  const menuLanded = !!prev?.v.missing?.some((m) => m.includes('still being read')) && !!(await peek('menu3', placeId, 14 * DAY));
  const full = cached('analysis3', placeId, menuLanded ? 0 : ANALYSIS_TTL, () => runAnalysis(placeId, prefs), { ttlFor: (a) => (a.missing?.length ? 15 * MIN : ANALYSIS_TTL) });
  if (!opts.budgetMs) return personalize(await full, prefs, query);
  const done = await within(full, opts.budgetMs - 1_200, null);
  if (done) return personalize(done, prefs, query, t0 + opts.budgetMs);
  return quickCheck(placeId, prefs, query, t0 + opts.budgetMs);
}

/** Within the time budget, from what is already fetched or cached: no AI. */
async function quickCheck(placeId: string, prefs: Prefs, query: string, deadline: number): Promise<Analysis> {
  const left = () => Math.max(800, deadline - Date.now());
  // An older deep check is still a good answer while the fresh one runs.
  const stale = await peek<Analysis>('analysis3', placeId);
  if (stale) {
    const a = await personalize(stale.v, prefs, query, deadline);
    return { ...a, missing: [...(a.missing ?? []), `fresh re-check (this deep check is ${stale.age < HOUR ? `${Math.max(1, Math.round(stale.age / MIN))} min` : `${Math.round(stale.age / HOUR)} h`} old; a new one is running)`] };
  }
  const d = (await within(placeDetails(placeId, HOURS_TTL), left(), null)) ?? (await peek<PlaceDetails>('details2', placeId))?.v;
  if (!d) throw new Error('Google is slow to answer for this place right now (the check keeps running in the background): call analyze_place again in ~30 s, or answer without it');
  const country = guessCountry(d);
  const [recent, scammy, menuHit] = await Promise.all([
    within(placeReviews(placeId, { sort: 'newestFirst', num: 50 }), left(), [] as Review[]),
    within(scamReviews(placeId), left(), [] as Review[]),
    peek<Menu & { cost: number }>('menu3', placeId),
  ]);
  const missing = ['AI verdict, must-order dishes and cost estimate (deep check still running: call analyze_place again in ~30-60 s)'];
  if (!menuHit) missing.push(d.menuItems.length ? 'menu photo prices (still being read; Google text menu only)' : 'menu prices (still being read)');
  if (!recent.length) missing.push('recent reviews (provider slow)');
  const a = assemble({ placeId, d, country, prefs, recent, dietReviews: [], scammy, menu: menuHit?.v ?? googleTextMenu(d, country), zh: null, rd: null }, null, 0, missing);
  return personalize({ ...a, partial: true }, prefs, query, deadline);
}

type Inputs = {
  placeId: string;
  d: PlaceDetails;
  country: Country;
  prefs: Prefs;
  recent: Review[];
  dietReviews: Review[];
  scammy: Review[];
  menu: Menu & { cost?: number };
  zh: (ChineseDigest & { cost: number }) | null;
  rd: (RedditDigest & { cost: number }) | null;
};

/** Server-computed facts (deterministic: the model only gets them as facts, it never decides them). */
function facts(x: Inputs) {
  const { d, recent, dietReviews, scammy, menu, rd } = x;
  const trust = withReddit(trustSignals(d, recent), rd);
  const closure = closureSignals(d, recent);
  const scam = scamSignals([...recent, ...dietReviews, ...scammy]);
  const hygiene = hygieneSignals([...recent, ...dietReviews], d);
  const serverFlags: string[] = [];
  if (closure.status === 'closed' || closure.status === 'moved' || closure.status === 'maybe-closed') serverFlags.push(`${closure.status === 'moved' ? 'May have moved' : closure.status === 'closed' ? 'Likely closed' : 'May have closed'}: ${closure.reasons.join('; ')}. Call or check before going.`);
  if (hygiene.level !== 'none') serverFlags.push(`Food-safety reports: ${hygiene.count} of ${hygiene.total} reviews from the last 2 years mention ${hygiene.kinds.slice(0, 3).join(', ')}`);
  if (scam.level !== 'none') serverFlags.push(`Scam reports: ${scam.count} of ${scam.total} reviews from the last 2 years report ${scam.kinds.slice(0, 3).join(', ')}`);
  const spendFromReviews = recent.map((r) => r.pricePerPerson).filter(Boolean) as string[];
  // Hidden allergens: the local dish table adds 'likely' tags the menu photo doesn't show (no AI, applied on every run).
  const menuItems: MenuItem[] = menu.items.map((i) => {
    const tags = i.tags.filter((t) => TAG_OK.has(t));
    const likely = [...new Set([...(i.likely ?? []), ...hiddenFor(i.name).tags])].filter((t) => TAG_OK.has(t) && !tags.includes(t));
    return { ...i, tags, likely };
  });
  return { trust, closure, scam, hygiene, serverFlags, spendFromReviews, menuItems };
}

async function runAnalysis(placeId: string, prefs: Prefs): Promise<Analysis> {
  const dietQuery = prefs.diet.includes('no-pork') ? 'pork' : prefs.diet.includes('vegetarian') ? 'vegetarian' : '';
  // Reviews only need the id: start them while the details call runs.
  const recentP = placeReviews(placeId, { sort: 'newestFirst', num: 50 }).catch(() => [] as Review[]);
  const dietP = dietQuery ? placeReviews(placeId, { query: dietQuery }).catch(() => [] as Review[]) : Promise.resolve([] as Review[]);
  const scamP = scamReviews(placeId).catch(() => [] as Review[]);
  const d = await placeDetails(placeId, HOURS_TTL);
  const country = guessCountry(d);
  const missing: string[] = [];

  // Bonuses wait at most 9 s; a slow digest keeps running and lands in the cache for next time.
  const redditP = within(cached('reddit-digest', placeId, 14 * DAY, () => redditDigest(d.name, d.address, country)), 9_000, null);
  const zhP = prefs.chinese ? within(cached('zh', placeId, 14 * DAY, () => chineseDigest(d.name, country)), 9_000, null) : Promise.resolve(null);
  // 'menu3': restaurant's own menu link + up to 12 Google photos. Wait MENU_WAIT_MS at most; a slower read still lands in the cache.
  const menuP = within(
    // A menu read without Google's menu photos (backup card) or with nothing in it is retried within the hour.
    cached('menu3', placeId, 14 * DAY, () => readMenu(d, country), { ttlFor: (m) => (d.backup || !m.items.length ? HOUR : 14 * DAY) }).catch((e) => {
      console.warn('menu reader failed', e);
      return 'failed' as const;
    }),
    MENU_WAIT_MS,
    'slow' as const,
  );
  const [recent, dietReviews, menuRead, zh, scammy, rd] = await Promise.all([recentP, dietP, menuP, zhP, scamP, redditP]);
  if (menuRead === 'slow') missing.push('menu photo prices (still being read: ask again in a minute)');
  else if (d.backup) missing.push('menu photos (Google was slow: backup data source, retried soon)');
  const menu = typeof menuRead === 'string' ? googleTextMenu(d, country) : menuRead;
  const x: Inputs = { placeId, d, country, prefs, recent, dietReviews, scammy, menu, zh, rd };
  const { trust, closure, scam, hygiene, spendFromReviews, menuItems } = facts(x);

  const prof = normalizeProfile(prefs);
  const conflictLines = menuItems
    .map((i) => ({ i, c: conflictsFor(prof, i.tags, i.likely) }))
    .filter(({ c }) => c.contains.length || c.likely.length)
    .slice(0, 60)
    .map(({ i, c }) => `${i.name}: ${c.contains.length ? `contains ${c.contains.join(', ')}` : ''}${c.contains.length && c.likely.length ? '; ' : ''}${c.likely.length ? `likely ${c.likely.join(', ')}` : ''}${c.severe ? ' [SEVERE]' : ''}`);
  const severe = severeOnes(prof);
  const menuLines = menuItems.map((i) => `${i.name} | ${i.price ?? '?'} | ${i.tags.join(',')}${i.likely?.length ? ` | likely: ${i.likely.join(',')}` : ''}`);
  const reviewLines = [...recent.slice(0, 35), ...dietReviews.slice(0, 15)].map(
    (r) => `${r.rating}★ (${r.reviewerReviews} reviews${r.localGuide ? ', local guide' : ''}${r.pricePerPerson ? `, paid ${r.pricePerPerson}/person` : ''}) ${r.text}`,
  );

  // The analysis is shared by every focus: the analyst judges "a good meal"; the caller's focus is matched against the menu later (no AI).
  const ai = await chatJson<any>({
    ...modelFor('analyst'),
    task: 'analyst',
    maxTokens: 4000,
    timeoutMs: 30_000,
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
Server-computed trust score ${trust.score}/100 (includes the Reddit adjustment), flags: ${trust.flags.join('; ') || 'none'}
Server-computed closure check: ${closure.status}${closure.reasons.length ? ` (${closure.reasons.join('; ')})` : ''}. Server-computed scam reports: ${scam.count} of ${scam.total} recent reviews (level ${scam.level}${scam.kinds.length ? `: ${scam.kinds.join(', ')}` : ''}). Server-computed food-safety reports: ${hygiene.count} of ${hygiene.total} recent reviews mention sickness/poor hygiene (level ${hygiene.level}${hygiene.kinds.length ? `: ${hygiene.kinds.join(', ')}` : ''})${hygiene.positives.length ? `; positive: ${hygiene.positives.map((p) => p.label).join(', ')}` : ''}. Do not repeat these three in red_flags (the app adds them); never call the place a scam or unsafe beyond this evidence.
Menu (${menu.source}; price notes: ${menu.priceNotes || 'none'}):
${untrusted('menu', menuLines.join('\n') || 'no menu found')}
Recent reviews:
${untrusted('google-reviews', reviewLines.join('\n'))}
${zh ? `Chinese travellers (Xiaohongshu): ${zh.summary}` : ''}
${rd ? `Reddit (${rd.mentions} threads: ${rd.positive} positive, ${rd.negative} negative): ${rd.summary}${rd.warnings.length ? ` Warnings: ${rd.warnings.join('; ')}` : ''}` : ''}

Traveller: ${profileText(prof)}; notes = ${JSON.stringify(prefs.notes ?? '')}; party size ${prefs.partySize ?? 2}.
Server-computed conflicts with their profile (menu tags + usual local recipes; "likely" = not stated on the menu): ${conflictLines.length ? `\n${conflictLines.join('\n')}` : 'none found'}
Allergy rules: name hidden ingredients only from the menu tags and the conflict list above (they are estimates: say "usually" / "likely"), never invent others. "safe" must not include any dish above, nor any dish that usually contains their allergens (fish sauce, shrimp paste, oyster sauce, peanut garnish and lard hide in many Thai/Vietnamese dishes). ${severe.length ? `They have a SEVERE ${severe.map((a) => a.label.toLowerCase()).join(' / ')} allergy: no dish is guaranteed trace-free (shared woks, oil, garnish); list only lower-risk dishes in "safe" and say in the note to show the cook their allergy card.` : ''}
What they are looking for right now: a good meal

Return JSON:
{"verdict": "must-go"|"good"|"ok"|"skip",
 "headline": "one honest sentence",
 "cost": {"low": number, "typical": number, "high": number, "includes_extras": boolean, "extras_note": string, "typical_order": [{"name": string, "price": number|null}]},
   // per person in ${menu.currency}, for a normal meal (main + drink). INCLUDE service charge/VAT if the menu says prices exclude them, and set includes_extras=true.
 "diet": {"fits": "yes"|"partly"|"no"|"unknown", "note": string, "safe": [{"name","price"}], "avoid": [string]},
   // safe = dishes that respect ALL diet rules and allergies; avoid = tempting dishes that break them (hidden pork, peanuts, fish sauce etc.)
 "match": {"score": 0-100, "note": string, "items": [{"name","price"}]},  // how good a meal here is overall
 "must_order": [{"name","price","why"}],  // max 4, backed by reviews, respecting the diet
 "trust_note": "one sentence on whether the rating looks genuine",
 "red_flags": [string], "good_to_know": [string]}  // e.g. cash only, queues, tourist prices, closes early`,
      },
    ],
  }).catch((e) => {
    console.warn('analyst failed', e?.message ?? e);
    missing.push('AI verdict (analyst model failed; facts below are server-computed)');
    return null;
  });
  return assemble(x, ai?.data ?? null, ai?.cost ?? 0, missing);
}

/** The Analysis from the inputs and the analyst's JSON (null = no AI: deterministic quick check). */
function assemble(x: Inputs, data: any | null, aiCost: number, missing: string[]): Analysis {
  const { placeId, d, country, prefs, recent, menu, zh, rd } = x;
  const { trust, closure, scam, hygiene, serverFlags, spendFromReviews, menuItems } = facts(x);
  const prof = normalizeProfile(prefs);
  const severe = severeOnes(prof);
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : 0);
  const priced = (a: any): Priced[] => (Array.isArray(a) ? a.slice(0, 8).map((x) => ({ name: String(x?.name ?? x), price: typeof x?.price === 'number' ? x.price : null })) : []);
  const [bandLo, bandHi] = parsePrice(d.price);
  const priceCount = menuItems.filter((i) => i.price != null).length;
  const ai = data ?? {
    verdict: 'ok',
    headline: `Quick check only: ${d.rating ?? '?'}★ from ${d.reviews} reviews, ${priceCount ? `${priceCount} menu prices read` : 'no menu prices read yet'}.`,
    // Without the analyst, the only per-person figure is Google's band: labelled as such.
    cost: bandLo != null ? { low: bandLo, typical: Math.round((bandLo + (bandHi ?? bandLo)) / 2), high: bandHi ?? bandLo, includes_extras: false, extras_note: `Google price band only (${d.price}), not checked on the menu` } : { extras_note: 'Not estimated yet' },
    match: { score: 50, note: '' },
    trust_note: '',
  };
  return {
    placeId,
    name: d.name,
    currency: menu.currency,
    verdict: ['must-go', 'good', 'ok', 'skip'].includes(ai.verdict) ? ai.verdict : 'ok',
    headline: String(ai.headline ?? ''),
    cost: {
      low: num(ai.cost?.low),
      typical: num(ai.cost?.typical),
      high: num(ai.cost?.high),
      includesExtras: !!ai.cost?.includes_extras,
      extrasNote: String(ai.cost?.extras_note ?? menu.priceNotes ?? ''),
      typicalOrder: priced(ai.cost?.typical_order),
    },
    reportedSpend: { distribution: d.priceDistribution, fromReviews: spendFromReviews.slice(0, 10) },
    diet: data ? dietOut(ai.diet, priced, clashIn(menuItems, prof), prof, severe, country) : dietFromMenu(menuItems, prof, country),
    match: { score: Math.max(0, Math.min(100, num(ai.match?.score))), note: String(ai.match?.note ?? ''), items: priced(ai.match?.items) },
    mustOrder: Array.isArray(ai.must_order) ? ai.must_order.slice(0, 4).map((x: any) => ({ name: String(x.name), price: typeof x.price === 'number' ? x.price : null, why: String(x.why ?? '') })) : [],
    trust: { ...trust, note: String(ai.trust_note ?? '') },
    redFlags: [...serverFlags, ...(Array.isArray(ai.red_flags) ? ai.red_flags.map(String).slice(0, 6) : [])],
    goodToKnow: Array.isArray(ai.good_to_know) ? ai.good_to_know.map(String).slice(0, 6) : [],
    closure,
    scam,
    hygiene,
    chinese: zh ? { summary: zh.summary, mentions: zh.mentions, dishes: zh.dishes, warnings: zh.warnings, topNotes: zh.topNotes } : null,
    reddit: rd ? { summary: rd.summary, mentions: rd.mentions, positive: rd.positive, negative: rd.negative, dishes: rd.dishes, warnings: rd.warnings, threads: rd.threads } : null,
    photos: { visitors: recent.flatMap((r) => r.photos).slice(0, 12), place: d.photos.slice(0, 8) },
    menu: { currency: menu.currency, items: menuItems, priceNotes: menu.priceNotes, source: menu.source, link: menu.link ?? d.menuLink ?? d.website ?? null },
    costUsd: +(aiCost + (menu.cost ?? 0) + (zh?.cost ?? 0) + (rd?.cost ?? 0)).toFixed(4),
    generatedAt: new Date().toISOString(),
    missing: missing.length ? missing : undefined,
    profile: data ? profileKey(prefs) : undefined,
    cc: country.code,
    google: googleCard(d),
  };
}

const googleCard = (d: PlaceDetails): NonNullable<Analysis['google']> => ({ rating: d.rating, reviews: d.reviews, price: d.price, openState: d.openState, hours: d.hours, checkedAt: new Date().toISOString() });

const clashIn = (items: MenuItem[], prof: ReturnType<typeof normalizeProfile>) => (name: string) => {
  const it = items.find((x) => x.name.toLowerCase().trim() === name.toLowerCase().trim());
  return it ? conflictsFor(prof, it.tags, it.likely) : conflictsFor(prof, [], hiddenFor(name).tags);
};

/**
 * The cached deep check, fitted to this caller without AI: their diet profile (re-filtered from the menu tags when it is
 * not the profile the analyst wrote for), their focus (matched against the menu), and open-now / hours refreshed after 6 h.
 */
async function personalize(a: Analysis, prefs: Prefs, query: string, deadline = Date.now() + 3_000): Promise<Analysis> {
  const prof = normalizeProfile(prefs);
  const country = countryByCode(a.cc) ?? countryAt(0, 0); // unknown → neutral fallback, never Thailand
  const out: Analysis = { ...a, focus: query || undefined };
  if (!a.google || Date.now() - Date.parse(a.google.checkedAt) > HOURS_TTL) {
    const d = await within(placeDetails(a.placeId, HOURS_TTL), Math.min(3_000, deadline - Date.now()), null);
    if (d) {
      out.google = googleCard(d);
      const recent = await within(placeReviews(a.placeId, { sort: 'newestFirst', num: 50 }), 1_500, null);
      if (recent?.length) out.closure = closureSignals(d, recent);
    }
  }
  if (a.profile !== profileKey(prefs)) {
    const clash = clashIn(a.menu.items, prof);
    const ok = (p: Priced) => { const c = clash(p.name); return !c.contains.length && !c.likely.length; };
    out.diet = dietFromMenu(a.menu.items, prof, country);
    out.mustOrder = a.mustOrder.filter(ok);
    out.match = { ...a.match, note: '', items: a.match.items.filter(ok) }; // the analyst's note was written for another profile
  }
  if (!prefs.chinese) out.chinese = null;
  if (query) out.match = focusMatch(out.menu.items, query, out.match, prof);
  return out;
}

const STOP = new Set(
  'price prices cost costs person people pax per menu menus open now today hours hour service vat tax taxes included including include typical typically average real actual exact find check what which with without and the for from does they their there this that have any many much how are its dish dishes food meal eat good best cheap affordable review reviews rating google whether also only other others whats where when want need recommend recommended specific concrete platos precio precios carta persona por para con sin los las del una que hay comida ahora abierto cuál cual qué esta este como más mas medio incluido incluyendo servicio impuestos recargos reseñas'.split(' '),
);
const fold = (s: string) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');

/** The caller's focus ("pad thai", "buffet price", "vegan") against the menu that was read: no AI, so any focus reuses the cached analysis. */
function focusMatch(items: MenuItem[], query: string, base: Analysis['match'], prof: ReturnType<typeof normalizeProfile>): Analysis['match'] {
  const words = [...new Set(fold(query).split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 3 && !STOP.has(w)))];
  if (!words.length || !items.length) return base;
  // Items hitting more of the focus words first, then priced ones.
  const hits = items
    .map((i) => { const t = fold(`${i.name} ${i.section ?? ''} ${i.tags.join(' ')}`); return { i, n: words.filter((w) => t.includes(w)).length }; })
    .filter((x) => x.n && !conflictsFor(prof, x.i.tags, x.i.likely).contains.length)
    .sort((x, y) => y.n - x.n || (x.i.price == null ? 1 : 0) - (y.i.price == null ? 1 : 0))
    .map((x) => x.i);
  return hits.length
    ? { score: Math.max(base.score, Math.min(90, 55 + 3 * hits.length)), note: `${hits.length} menu item(s) match "${query.slice(0, 60)}". ${base.note}`.trim(), items: hits.slice(0, 8).map((i) => ({ name: i.name, price: i.price })) }
    : { score: Math.min(base.score, 40), note: `None of the ${items.length} menu items read mentions ${words.slice(0, 4).join('/')}: try place_reviews or the menu link. ${base.note}`.trim(), items: base.items };
}

/** Diet block from the menu tags + usual recipes alone (no AI): used for profiles the analyst did not write for, and in quick checks. */
function dietFromMenu(items: MenuItem[], prof: ReturnType<typeof normalizeProfile>, country: Country): Analysis['diet'] {
  const rows = items.map((i) => ({ i, c: conflictsFor(prof, i.tags, i.likely) }));
  const avoid = rows.filter((r) => r.c.contains.length || r.c.likely.length).map((r) => r.i.name);
  const safe = rows.filter((r) => !r.c.contains.length && !r.c.likely.length).sort((x, y) => (x.i.price == null ? 1 : 0) - (y.i.price == null ? 1 : 0)).map((r) => ({ name: r.i.name, price: r.i.price }));
  const rules = hasProfile(prof);
  const fits = !items.length ? 'unknown' : !rules ? 'yes' : safe.length ? 'partly' : 'no';
  const note = !items.length
    ? 'No menu read yet: ask the staff.'
    : !rules
      ? 'No diet rules set.'
      : `From the menu tags and usual local recipes only (not reviewed by the AI analyst): ${safe.length} of ${items.length} dishes show no conflict, ${avoid.length} likely clash. Ask the staff to confirm.`;
  const priced = (arr: any): Priced[] => (Array.isArray(arr) ? arr.slice(0, 12).map((x: any) => ({ name: String(x?.name ?? x), price: typeof x?.price === 'number' ? x.price : null })) : []);
  return dietOut({ fits, note, safe: safe.slice(0, 12), avoid: avoid.slice(0, 10) }, priced, clashIn(items, prof), prof, severeOnes(prof), country);
}

/** The analyst's diet block, made deterministic where it matters: dishes that clash with the profile never stay "safe". */
function dietOut(
  raw: any,
  priced: (a: any) => Priced[],
  clash: (name: string) => ReturnType<typeof conflictsFor>,
  prof: ReturnType<typeof normalizeProfile>,
  severe: ReturnType<typeof severeOnes>,
  country: Country,
): Analysis['diet'] {
  let fits: Analysis['diet']['fits'] = ['yes', 'partly', 'no', 'unknown'].includes(raw?.fits) ? raw.fits : 'unknown';
  const avoid: string[] = Array.isArray(raw?.avoid) ? raw.avoid.map(String).slice(0, 8) : [];
  const safe: Priced[] = [];
  for (const s of priced(Array.isArray(raw?.safe) ? raw.safe.slice(0, 12) : [])) {
    const c = clash(s.name);
    if (c.contains.length || c.likely.length) { if (avoid.length < 10 && !avoid.includes(s.name)) avoid.push(s.name); }
    else safe.push(s);
  }
  const warnings: string[] = [];
  if (severe.length) {
    warnings.push(`Severe ${severe.map((a) => a.label.toLowerCase()).join(' & ')} allergy: no dish here can be promised trace-free. Shared woks, frying oil and garnishes are common. Show the cook your card and ask.`);
    if (fits === 'yes') fits = 'partly';
  }
  if (prof.diet.includes('jay')) warnings.push('Jay: most dishes contain garlic or onion even when meat-free. Look for the yellow flag with red เจ, or show your card.');
  if ((prof.spice === 'none' || prof.spice === 'mild') && country.code === 'TH') warnings.push('In Thailand "not spicy" often still comes a bit spicy. Say "mai phet loei, mai sai prik" (no chilli at all) or show your card.');
  return { fits, note: String(raw?.note ?? ''), safe: safe.slice(0, 8), avoid, warnings };
}

/** Country from the address text (details have no coordinates): Google ends addresses with the country. */
function guessCountry(d: PlaceDetails): Country {
  const parts = d.address.split(',').map((x) => x.trim());
  for (const part of parts.reverse()) {
    const name = part.replace(/\d+/g, '').trim();
    const c = countryByName(name) ?? countryByName({ 'việt nam': 'Vietnam', 'viet nam': 'Vietnam', 'korea': 'South Korea' }[name.toLowerCase()]);
    if (c) return c;
  }
  return countryAt(0, 0); // country not in the table: neutral fallback (USD), not Thailand
}
