import { chatJson, untrusted, UNTRUSTED_RULE, type Part } from './llm';
import { modelFor } from './models';
import { cached, hash, DAY } from './store';
import { countryAt, countryByName, type Country } from '../countries';
import { conflictsFor, hiddenFor, normalizeProfile, profileText, severeOnes, type Allergies, type Spice } from '../dishes';
import { safeFetch, htmlToText, hasPrices, renderPage } from './web';
import { placeDetails, placeReviews, trustSignals, xiaohongshu, closureSignals, scamSignals, scamReviews, hygieneSignals, redditPosts, withReddit, type PlaceDetails, type Review, type Trust, type Closure, type Scam, type Hygiene } from './places';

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

/** One call per menu photo, in parallel (4 photos in one call took ~50 s; one photo takes ~10-15 s), plus the restaurant's own menu link. */
async function readMenu(d: PlaceDetails, country: Country): Promise<Menu & { cost: number }> {
  // Google often has 10-20 menu pages; the sets/platters page is rarely in the first 5.
  const imgs = d.menuImages.slice(0, 12);
  const link = d.menuLink ?? d.website ?? null;
  const textItems = d.menuItems.slice(0, 150).map((i) => `${i.section ? `[${i.section}] ` : ''}${i.title}${i.price ? ` — ${i.price}` : ''}${i.description ? `: ${i.description}` : ''}`);
  const webJobs = link
    ? await webMenuJobs(link, country).catch((e) => {
        console.warn('web menu failed', link, e?.message ?? e);
        return [] as Part[][];
      })
    : [];
  if (!imgs.length && !textItems.length && !webJobs.length) return { currency: country.currency, items: [], priceNotes: '', source: 'none', link, cost: 0 };

  const jobs: Part[][] = [
    ...webJobs,
    ...imgs.map((url): Part[] => [
      { type: 'image_url', image_url: { url } },
      { type: 'text', text: menuPrompt(country, 'This photo is a menu page posted on Google Maps.') },
    ]),
  ];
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
};

export async function analyzePlace(placeId: string, prefs: Prefs, query = ''): Promise<Analysis> {
  const prof = normalizeProfile(prefs);
  const key = hash([placeId, prof.diet.slice().sort(), Object.entries(prof.allergies).sort(), prof.spice, prefs.notes ?? '', !!prefs.chinese, query.trim().toLowerCase()]);
  return cached('analysis2', key, 5 * DAY, () => runAnalysis(placeId, prefs, query));
}

async function runAnalysis(placeId: string, prefs: Prefs, query: string): Promise<Analysis> {
  const dietQuery = prefs.diet.includes('no-pork') ? 'pork' : prefs.diet.includes('vegetarian') ? 'vegetarian' : '';
  // Reviews only need the id: start them while the details/menu call runs.
  const recentP = placeReviews(placeId, { sort: 'newestFirst', num: 50 }).catch(() => [] as Review[]);
  const dietP = dietQuery ? placeReviews(placeId, { query: dietQuery }).catch(() => [] as Review[]) : Promise.resolve([] as Review[]);
  const d = await placeDetails(placeId);
  const country = guessCountry(d);

  const scamP = scamReviews(placeId);
  // Reddit is a bonus too: wait at most 9 s; a slow digest still lands in the cache for next time.
  const redditP = Promise.race([cached('reddit-digest', placeId, 14 * DAY, () => redditDigest(d.name, d.address, country)).catch(() => null), new Promise<null>((ok) => setTimeout(() => ok(null), 9_000))]);
  const [recent, dietReviews, menu, zh, scammy, rd] = await Promise.all([
    recentP,
    dietP,
    // 'menu3': + restaurant's own menu link and up to 12 Google photos ('menu2' read only 5 photos)
    cached('menu3', placeId, 14 * DAY, () => readMenu(d, country)).catch((e) => {
      console.warn('menu reader failed', e);
      return { currency: country.currency, items: [], priceNotes: '', source: 'none' as const, link: d.menuLink ?? d.website ?? null, cost: 0 };
    }),
    // Chinese travellers are a bonus: wait at most 9 s. A slow digest keeps running and lands in the cache for next time.
    prefs.chinese
      ? Promise.race([cached('zh', placeId, 14 * DAY, () => chineseDigest(d.name, country)).catch(() => null), new Promise<null>((ok) => setTimeout(() => ok(null), 9_000))])
      : Promise.resolve(null),
    scamP,
    redditP,
  ]);

  const trust = withReddit(trustSignals(d, recent), rd);
  // Server-computed, deterministic: the model only gets them as facts, it never decides them.
  const closure = closureSignals(d, recent);
  const scam = scamSignals([...recent, ...dietReviews, ...scammy]);
  const hygiene = hygieneSignals([...recent, ...dietReviews], d);
  const serverFlags: string[] = [];
  if (closure.status === 'closed' || closure.status === 'moved' || closure.status === 'maybe-closed') serverFlags.push(`${closure.status === 'moved' ? 'May have moved' : closure.status === 'closed' ? 'Likely closed' : 'May have closed'}: ${closure.reasons.join('; ')}. Call or check before going.`);
  if (hygiene.level !== 'none') serverFlags.push(`Food-safety reports: ${hygiene.count} of ${hygiene.total} reviews from the last 2 years mention ${hygiene.kinds.slice(0, 3).join(', ')}`);
  if (scam.level !== 'none') serverFlags.push(`Scam reports: ${scam.count} of ${scam.total} reviews from the last 2 years report ${scam.kinds.slice(0, 3).join(', ')}`);
  const spendFromReviews = recent.map((r) => r.pricePerPerson).filter(Boolean) as string[];
  // Hidden allergens: the local dish table adds 'likely' tags the menu photo doesn't show (no AI, applied on every run).
  const prof = normalizeProfile(prefs);
  const menuItems: MenuItem[] = menu.items.map((i) => {
    const tags = i.tags.filter((t) => TAG_OK.has(t));
    const likely = [...new Set([...(i.likely ?? []), ...hiddenFor(i.name).tags])].filter((t) => TAG_OK.has(t) && !tags.includes(t));
    return { ...i, tags, likely };
  });
  const clash = (name: string) => {
    const it = menuItems.find((x) => x.name.toLowerCase().trim() === name.toLowerCase().trim());
    return it ? conflictsFor(prof, it.tags, it.likely) : conflictsFor(prof, [], hiddenFor(name).tags);
  };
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
What they are looking for right now: ${JSON.stringify(query || 'a good meal')}

Return JSON:
{"verdict": "must-go"|"good"|"ok"|"skip",
 "headline": "one honest sentence",
 "cost": {"low": number, "typical": number, "high": number, "includes_extras": boolean, "extras_note": string, "typical_order": [{"name": string, "price": number|null}]},
   // per person in ${menu.currency}, for a normal meal matching what they look for (main + drink). INCLUDE service charge/VAT if the menu says prices exclude them, and set includes_extras=true.
 "diet": {"fits": "yes"|"partly"|"no"|"unknown", "note": string, "safe": [{"name","price"}], "avoid": [string]},
   // safe = dishes that respect ALL diet rules and allergies; avoid = tempting dishes that break them (hidden pork, peanuts, fish sauce etc.)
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
    diet: dietOut(data.diet, priced, clash, prof, severe, country),
    match: { score: Math.max(0, Math.min(100, num(data.match?.score))), note: String(data.match?.note ?? ''), items: priced(data.match?.items) },
    mustOrder: Array.isArray(data.must_order) ? data.must_order.slice(0, 4).map((x: any) => ({ name: String(x.name), price: typeof x.price === 'number' ? x.price : null, why: String(x.why ?? '') })) : [],
    trust: { ...trust, note: String(data.trust_note ?? '') },
    redFlags: [...serverFlags, ...(Array.isArray(data.red_flags) ? data.red_flags.map(String).slice(0, 6) : [])],
    goodToKnow: Array.isArray(data.good_to_know) ? data.good_to_know.map(String).slice(0, 6) : [],
    closure,
    scam,
    hygiene,
    chinese: zh ? { summary: zh.summary, mentions: zh.mentions, dishes: zh.dishes, warnings: zh.warnings, topNotes: zh.topNotes } : null,
    reddit: rd ? { summary: rd.summary, mentions: rd.mentions, positive: rd.positive, negative: rd.negative, dishes: rd.dishes, warnings: rd.warnings, threads: rd.threads } : null,
    photos: { visitors: recent.flatMap((r) => r.photos).slice(0, 12), place: d.photos.slice(0, 8) },
    menu: { currency: menu.currency, items: menuItems, priceNotes: menu.priceNotes, source: menu.source, link: menu.link ?? d.menuLink ?? d.website ?? null },
    costUsd: +(cost + (menu.cost ?? 0) + (zh?.cost ?? 0) + (rd?.cost ?? 0)).toFixed(4),
    generatedAt: new Date().toISOString(),
  };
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
  return countryAt(13.75, 100.5);
}
