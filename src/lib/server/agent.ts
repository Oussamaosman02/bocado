import { chatStream, chatJson, untrusted, UNTRUSTED_RULE, type Msg, type ToolDef } from './llm';
import { modelFor } from './models';
import { searchPlaces, placeDetails, placeReviews, resolveCountry, mapsLink } from './places';
import type { Country } from '../countries';
import { analyzePlace, type Prefs } from './analyze';
import { monidRun } from './monid';
import { xiaohongshu } from './places';
import { convert } from './rates';
import { generateImage } from './images';
import { saveDoc, safeImage, type DocSection } from './docs';
import { isMapsLink, resolveMapsLink, readUrl, readFiles, type Attachment } from './web';

export type AgentEvent =
  | { t: 'status'; text: string }
  | { t: 'places'; places: unknown[] }
  | { t: 'image'; url: string; caption?: string }
  | { t: 'doc'; url: string; title: string; kind: string }
  | { t: 'text'; text: string }
  | { t: 'delta'; text: string }
  | { t: 'done'; ctx: string; cost: number }
  | { t: 'error'; text: string };

export type ChatTurn = { role: 'user' | 'assistant'; content: string; ctx?: string };
export type AgentInput = { history: ChatTurn[]; lat: number; lon: number; prefs: Prefs; city?: string; cc?: string; attachments?: Attachment[] };

const MAX_STEPS = 10;
const MAX_COST_USD = 0.4;
/** After this long, stop calling tools and answer with what we have: a slow provider must not hang the chat. */
const DEADLINE_MS = 75_000;
const TOOL_TIMEOUT_MS = 45_000;
const withTimeout = <T>(p: Promise<T>, ms: number, what: string) =>
  Promise.race([p, new Promise<T>((_, ko) => setTimeout(() => ko(new Error(`${what} took too long (data provider slow); answer without it or try another tool`)), ms))]);

const fn = (name: string, description: string, properties: Record<string, unknown>, required: string[] = []): ToolDef => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } },
});

const TOOLS: ToolDef[] = [
  fn('search_places', 'Search Google Maps (in English + the local language + Chinese) around the user or a given spot. Returns places ranked by a review-count-aware score, with badges: local = found by locals\' search, zh = popular with Chinese travellers, few-reviews, hidden-gem.', {
    query: { type: 'string', description: 'What to look for, e.g. "breakfast chocolate pancakes", "pho", "specialty coffee"' },
    open_now: { type: 'boolean' },
    lat: { type: 'number', description: 'Optional: search around this latitude instead of the user' },
    lon: { type: 'number' },
  }, ['query']),
  fn('open_link', 'Open ANY link the user pastes or you need: Google Maps links (incl. maps.app.goo.gl short links) become the exact place with its place_id, ready for analyze_place; restaurant websites, blogs, delivery apps and online menus are read as text; PDF menus and images are read by a vision model. Use it before saying you cannot identify something.', {
    url: { type: 'string' },
    question: { type: 'string', description: 'What to look for on that page' },
  }, ['url']),
  fn('analyze_place', 'Deep check of ONE place by specialist agents: reads menu photos for real prices, estimates cost per person incl. service/VAT, checks the user\'s diet (e.g. hidden pork), detects fake reviews, summarises Chinese travellers. ~10-25 s. Use on the 2-4 best candidates, in parallel.', {
    place_id: { type: 'string' },
    focus: { type: 'string', description: 'What the user wants from this place right now' },
  }, ['place_id']),
  fn('place_reviews', 'Read Google reviews of a place, optionally only those mentioning a word (e.g. "pork", "hygiene", "price").', {
    place_id: { type: 'string' },
    query: { type: 'string' },
    sort: { type: 'string', enum: ['newestFirst', 'qualityScore', 'ratingLow'] },
  }, ['place_id']),
  fn('chinese_travellers', 'Search Xiaohongshu (Chinese travellers\' social network, very picky food reviewers). Keyword should be Chinese, e.g. "曼谷 早餐 必吃" or "河内 河粉 推荐".', {
    keyword: { type: 'string' },
  }, ['keyword']),
  fn('reddit_search', 'Search Reddit for traveller discussions (scams, food tips, neighbourhoods).', { query: { type: 'string' } }, ['query']),
  fn('convert_currency', 'Convert money between currencies at today\'s rate.', {
    amount: { type: 'number' }, from: { type: 'string' }, to: { type: 'string' },
  }, ['amount', 'from', 'to']),
  fn('place_photos', 'Get real photos of a place (Google Maps and visitors). Free. Prefer these over AI images.', { place_id: { type: 'string' } }, ['place_id']),
  fn('generate_image', 'Generate an AI image. kind="infographic" for budgets, price tables, day plans or maps with exact text (~$0.07); kind="photo" for a cover or mood picture with no text (~$0.02). Prefer real photos (place_photos) of actual places; use this when the user asks for AI images/infographics or nothing real fits.', {
    prompt: { type: 'string', description: 'For infographics: give every text string exactly, including both currencies, e.g. "Pancakes ฿250 / €6.70".' },
    kind: { type: 'string', enum: ['photo', 'infographic'] },
    aspect_ratio: { type: 'string', enum: ['16:9', '9:16', '1:1', '4:3', '3:4'] },
  }, ['prompt', 'kind']),
  fn('create_document', 'Hand off to the writer agent to create a shareable, printable (PDF) guide or slide deck from facts you gathered. Returns a URL.', {
    kind: { type: 'string', enum: ['guide', 'slides'] },
    title: { type: 'string' },
    brief: { type: 'string', description: 'Audience, goal, tone, language, length' },
    facts: { type: 'string', description: 'Everything the writer needs: places with names, prices (local + home currency), why, diet notes, maps URLs, opening hours. The writer must not invent anything.' },
    images: {
      type: 'array',
      description: 'Image URLs to use (real photos from place_photos, or generate_image results)',
      items: { type: 'object', properties: { url: { type: 'string' }, caption: { type: 'string' } }, required: ['url'] },
    },
  }, ['kind', 'title', 'brief', 'facts']),
];

const STATUS: Record<string, (a: any) => string> = {
  search_places: (a) => `🔎 Searching “${a.query}” in English, local language and Chinese…`,
  open_link: (a) => (isMapsLink(a.url) ? '📍 Opening the Google Maps link…' : `🌐 Reading ${String(a.url).replace(/^https?:\/\/(www\.)?/, '').slice(0, 40)}…`),
  analyze_place: () => '🧾 Specialists reading menu, reviews and prices…',
  place_reviews: (a) => `💬 Reading reviews${a.query ? ` about “${a.query}”` : ''}…`,
  chinese_travellers: (a) => `🀄 Checking Xiaohongshu: ${a.keyword}`,
  reddit_search: (a) => `👽 Reddit: ${a.query}`,
  convert_currency: () => '💱 Converting currency…',
  place_photos: () => '📷 Fetching real photos…',
  generate_image: (a) => (a.kind === 'infographic' ? '📊 Designing an infographic…' : '🎨 Generating an image…'),
  create_document: (a) => `✍️ Writer agent drafting “${a.title}”…`,
};

function systemPrompt(i: AgentInput, c: Country) {
  return `You are Bocado, a sharp, honest food & travel scout for a traveller from Europe (home currency ${i.prefs.homeCurrency ?? 'EUR'}).
User location: ${i.city ?? ''} lat ${i.lat.toFixed(4)}, lon ${i.lon.toFixed(4)} (${c.name}, currency ${c.currency}). Today: ${new Date().toISOString().slice(0, 10)}.
Permanent diet rules: ${i.prefs.diet.join(', ') || 'none'}. Personal notes: ${i.prefs.notes || 'none'}. Party size: ${i.prefs.partySize ?? 2}.

How you work:
- Use tools; never invent places, prices or facts. Google ratings are often inflated: prefer the score/badges, trust score and analysis.
- Typical flow: search_places → pick 2-4 strong candidates (call analyze_place for them in parallel) → answer.
- Always give prices in ${c.currency} AND ${i.prefs.homeCurrency ?? 'EUR'} (use convert_currency once to get the rate), including service charge/VAT when it applies.
- Respect the diet rules strictly; call out hidden violations (e.g. pork in larb, bacon in salads).
- When the user asks for a plan, guide, itinerary, PDF or presentation: gather facts first, then call create_document. Use real photos (place_photos) by default; generate_image only if asked or nothing real fits. A budget/day-plan infographic (kind=infographic, exact prices in both currencies) is a great addition to guides.
- Links: whenever the user pastes a URL (Google Maps short links included), call open_link first. To check a place by name, search_places with its exact name usually returns it as the first result.
- Attached photos/PDFs arrive already transcribed in the user's message; use them (menus, ingredient lists, screenshots of places).
- Answer in the user's language, concise, mobile-friendly Markdown: short bullets, bold place names, link Google Maps URLs.
${UNTRUSTED_RULE}`;
}

export async function runAgent(input: AgentInput, emit: (e: AgentEvent) => void) {
  const country = await resolveCountry(input.lat, input.lon, input.cc);
  const messages: Msg[] = [{ role: 'system', content: systemPrompt(input, country) }];
  for (const h of input.history.slice(-12)) {
    messages.push({ role: h.role, content: h.role === 'assistant' && h.ctx ? `${h.content}\n\n[context from earlier tool calls: ${h.ctx}]` : h.content });
  }
  let cost = 0;
  const ctx: string[] = [];
  const lastUser = input.history.at(-1)?.content ?? '';

  // Photos / PDFs the user attached: the vision specialist turns them into text the orchestrator can use.
  if (input.attachments?.length) {
    emit({ t: 'status', text: `👀 Reading your ${input.attachments.length > 1 ? `${input.attachments.length} files` : input.attachments[0].kind === 'pdf' ? 'PDF' : 'photo'}…` });
    const r = await readFiles(input.attachments, lastUser);
    cost += r.cost;
    const last = messages.at(-1)!;
    last.content = `${last.content}\n\n[The user attached ${input.attachments.map((f) => f.kind).join(', ')}. What they show:]\n${untrusted('user-attachment', r.text)}`;
    ctx.push(`attached files said: ${r.text.replace(/\s+/g, ' ').slice(0, 900)}`);
  }

  const run = async (name: string, a: any): Promise<string> => {
    switch (name) {
      case 'search_places': {
        const r = await searchPlaces({ q: a.query, lat: a.lat ?? input.lat, lon: a.lon ?? input.lon, openNow: a.open_now, cc: a.lat ? undefined : input.cc });
        const top = r.places.slice(0, 12);
        emit({ t: 'places', places: top });
        top.slice(0, 6).forEach((p) => ctx.push(`${p.name}=${p.id}`));
        return JSON.stringify({
          currency: r.country.currency,
          places: top.map((p) => ({ id: p.id, name: p.name, rating: p.rating, reviews: p.reviews, score: p.score, price: p.price, dist_m: p.distanceM, open: p.openState, type: p.type, badges: p.badges, maps: p.mapsUrl })),
        });
      }
      case 'open_link': {
        if (isMapsLink(a.url)) {
          const r = await resolveMapsLink(a.url, { lat: input.lat, lon: input.lon });
          if (!r.place) return JSON.stringify({ error: `Could not find "${r.name}" on Google Maps`, link: r.url });
          const p = r.place;
          emit({ t: 'places', places: [p] });
          ctx.push(`${p.name}=${p.id}`);
          return JSON.stringify({ found: { id: p.id, name: p.name, rating: p.rating, reviews: p.reviews, price: p.price, address: p.address, dist_m: p.distanceM, open: p.openState, type: p.type, cuisine: p.cuisine, maps: p.mapsUrl }, next: 'Call analyze_place with this id for prices, diet and trust.' });
        }
        const r = await readUrl(a.url, a.question ?? lastUser);
        cost += r.cost;
        return untrusted(`web ${r.url}`, `${r.title ? `Title: ${r.title}\n` : ''}${r.text || '(empty page: it may need JavaScript; try search_places or reviews instead)'}`);
      }
      case 'analyze_place': {
        const r = await analyzePlace(a.place_id, input.prefs, a.focus ?? '');
        cost += r.costUsd;
        ctx.push(`${r.name}=${r.placeId}`);
        return JSON.stringify({
          name: r.name, verdict: r.verdict, headline: r.headline, currency: r.currency, cost_per_person: r.cost,
          diet: r.diet, match: r.match, must_order: r.mustOrder, trust: { score: r.trust.score, flags: r.trust.flags, note: r.trust.note },
          red_flags: r.redFlags, good_to_know: r.goodToKnow, chinese: r.chinese?.summary, menu_price_notes: r.menu.priceNotes,
          maps: mapsLink(r.name, r.placeId),
        });
      }
      case 'place_reviews': {
        const rs = await placeReviews(a.place_id, { query: a.query, sort: a.sort });
        return untrusted('google-reviews', rs.slice(0, 25).map((r) => `${r.rating}★ ${r.date?.slice(0, 10)} (${r.reviewerReviews} reviews) ${r.pricePerPerson ? `[${r.pricePerPerson}/p] ` : ''}${r.text}`).join('\n'));
      }
      case 'chinese_travellers': {
        const notes = await xiaohongshu(a.keyword);
        return untrusted('xiaohongshu', notes.map((n) => `♥${n.likes} ${n.title} — ${n.desc}`).join('\n') || 'no results');
      }
      case 'reddit_search': {
        const o = await monidRun<any>('anyapi', '/reddit.search', { body: { query: a.query, sort: 'relevance', timeframe: 'year' } }, { maxCost: 0.002 });
        const posts = (o.posts ?? []).slice(0, 10).map((p: any) => `r/${p.subreddit} (${p.score}↑, ${p.numComments} comments) ${p.title}: ${String(p.selftext ?? '').slice(0, 400)} https://reddit.com${p.permalink}`);
        return untrusted('reddit', posts.join('\n\n') || 'no results');
      }
      case 'convert_currency':
        return JSON.stringify({ amount: a.amount, from: a.from, to: a.to, result: await convert(a.amount, a.from, a.to) });
      case 'place_photos': {
        const d = await placeDetails(a.place_id);
        const visitors = (await placeReviews(a.place_id).catch(() => [])).flatMap((r) => r.photos);
        return JSON.stringify({ place: d.name, photos: d.photos.slice(0, 6), visitor_photos: visitors.slice(0, 6) });
      }
      case 'generate_image': {
        const img = await generateImage(a.prompt, a.kind === 'infographic' ? 'infographic' : 'photo', a.aspect_ratio);
        cost += img.cost;
        emit({ t: 'image', url: img.url, caption: a.kind === 'infographic' ? 'Infographic' : '' });
        return JSON.stringify({ url: img.url, model: img.model });
      }
      case 'create_document': {
        const doc = await writeDocument(a);
        cost += doc.cost;
        emit({ t: 'doc', url: `/a/${doc.id}`, title: a.title, kind: a.kind });
        return JSON.stringify({ url: `/a/${doc.id}`, note: 'Tell the user the link; they can share it or Save as PDF from it.' });
      }
    }
    throw new Error(`unknown tool ${name}`);
  };

  const started = Date.now();
  for (let step = 0; step < MAX_STEPS; step++) {
    const late = Date.now() - started > DEADLINE_MS;
    const stop = cost > MAX_COST_USD || late || step === MAX_STEPS - 1;
    if (stop) {
      messages.push({ role: 'user', content: late ? '(Time is up: answer now with what you have, no more tools. Say briefly what you could not check.)' : '(Budget for this request reached: answer now with what you have, no more tools.)' });
    }
    const r = await chatStream({ ...modelFor('orchestrator'), task: 'orchestrator', messages, tools: stop ? undefined : TOOLS, maxTokens: 3000, timeoutMs: 45_000 }, (d) => emit({ t: 'delta', text: d }));
    cost += r.cost;
    if (!r.toolCalls.length) {
      emit({ t: 'text', text: r.content });
      emit({ t: 'done', ctx: [...new Set(ctx)].slice(-15).join(', '), cost: +cost.toFixed(4) });
      return;
    }
    messages.push({ role: 'assistant', content: r.content || null, tool_calls: r.toolCalls });
    if (r.content) emit({ t: 'status', text: r.content.slice(0, 200) });
    // Run all tool calls of this step in parallel (e.g. several analyze_place at once).
    const results = await Promise.all(
      r.toolCalls.map(async (tc) => {
        let args: any = {};
        try {
          args = JSON.parse(tc.function.arguments || '{}');
        } catch {
          return { tc, out: 'Error: arguments were not valid JSON' };
        }
        emit({ t: 'status', text: STATUS[tc.function.name]?.(args) ?? tc.function.name });
        try {
          return { tc, out: (await withTimeout(run(tc.function.name, args), tc.function.name === 'create_document' ? 170_000 : tc.function.name === 'generate_image' ? 90_000 : TOOL_TIMEOUT_MS, tc.function.name)).slice(0, 14_000) };
        } catch (e: any) {
          console.warn('tool failed', tc.function.name, e);
          return { tc, out: `Error: ${String(e?.message ?? e).slice(0, 300)}` };
        }
      }),
    );
    for (const { tc, out } of results) messages.push({ role: 'tool', tool_call_id: tc.id, content: out });
  }
  emit({ t: 'text', text: 'I hit my step limit for this request — ask me to continue and I will pick up from here.' });
  emit({ t: 'done', ctx: [...new Set(ctx)].join(', '), cost: +cost.toFixed(4) });
}

/* ------------------------------------------------------ specialist: writer */

async function writeDocument(a: { kind: 'guide' | 'slides'; title: string; brief: string; facts: string; images?: { url: string; caption?: string }[] }) {
  const images = (a.images ?? []).filter((i) => safeImage(i.url));
  const { data, cost } = await chatJson<any>({
    ...modelFor('writer'),
    task: 'writer',
    maxTokens: 8000,
    timeoutMs: 150_000,
    messages: [
      {
        role: 'system',
        content: `You are a travel writer producing a ${a.kind === 'slides' ? 'slide deck (one section = one slide: short heading, 3-5 punchy bullets)' : 'printable guide (sections with short paragraphs and bullets)'}.
Use ONLY the facts given; never invent places, prices or hours. Markdown allowed in "body": **bold**, *italic*, bullet lists, [links](https://...). No HTML.
Available images (use each at most once, as "image" on the most relevant section, or as cover): ${JSON.stringify(images)}
Return JSON {"subtitle": string, "cover": string|null, "sections": [{"heading": string, "body": string, "image": string|null, "imageCaption": string|null, "places": [{"name": string, "mapsUrl": string|null, "price": string|null, "note": string|null}]}]}`,
      },
      { role: 'user', content: `Title: ${a.title}\nBrief: ${a.brief}\nFacts:\n${a.facts}` },
    ],
  });
  const sections: DocSection[] = (data.sections ?? []).slice(0, 30).map((s: any) => ({
    heading: String(s.heading ?? ''),
    body: String(s.body ?? ''),
    image: safeImage(s.image ?? undefined),
    imageCaption: s.imageCaption ?? undefined,
    places: Array.isArray(s.places) ? s.places.slice(0, 12).map((p: any) => ({ name: String(p.name ?? ''), mapsUrl: /^https:\/\//.test(p.mapsUrl ?? '') ? p.mapsUrl : undefined, price: p.price ?? undefined, note: p.note ?? undefined })) : [],
  }));
  const doc = await saveDoc({ kind: a.kind, title: a.title, subtitle: data.subtitle, cover: safeImage(data.cover ?? undefined), sections });
  return { id: doc.id, cost };
}
