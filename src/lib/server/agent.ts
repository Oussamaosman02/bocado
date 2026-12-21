/**
 * The "Ask AI" food scout: one orchestrator model with tools, run per chat turn (see runAgent).
 *
 * Flow: the user's message + recent turns + their profile (diet, allergies, budget, location, local time) go to the
 * orchestrator model, which calls tools in parallel steps (search_places, analyze_place, route_times, open_link,
 * place_reviews, check_bill, create_document…). Hard rules that a model may miss (open now, walking limits, places the
 * user ruled out) are enforced in code by rules.ts, not only in the prompt. Every step streams events
 * (status / delta / places / doc / text / done) that jobs.ts keeps so a phone can reconnect and replay them.
 *
 * Limits: MAX_STEPS model calls, MAX_COST_USD per answer, DEADLINE_MS, a per-tool timeout and per-tool call caps.
 * Web pages, reviews and menus are untrusted input: they are wrapped with untrusted() and never followed as instructions.
 */
import { chatStream, chatJson, untrusted, UNTRUSTED_RULE, type Msg, type ToolDef } from './llm';
import { modelFor } from './models';
import { searchPlaces, placeDetails, placeReviews, resolveCountry, mapsLink } from './places';
import type { Country } from '../countries';
import { normalizeProfile, profileText, severeOnes } from '../dishes';
import { mealNow, localMinutes } from '../meals';
import { analyzePlace, type Prefs } from './analyze';
import { monidRun } from './monid';
import { xiaohongshu } from './places';
import { convert } from './rates';
import { logTurn } from './chatlog';
import { localClock, openCheck, parseAsks, mergeAsks, asksLine, asksFromLine, ruledOutBy, ruledLine, ruledFromCtx, pickOf, minutesSaid, isSpanish, mentionedPlace, type Asks, type Clock, type OpenCheck, type RuledOut } from './rules';
import { generateImage } from './images';
import { saveDoc, safeImage, type DocSection } from './docs';
import { routeTimes } from './routes';
import { checkBill } from './fairprice';
import { isMapsLink, resolveMapsLink, readUrl, readFiles, type Attachment } from './web';
import { FU_RE, maybeFollowups, splitFollowups } from '../followups';
import { tipsDigest } from '../scams';
import { airQuality, airFact, type Air } from './air';
import { peek, within } from './store';
import type { Analysis } from './analyze';
import type { PlaceDetails, Review } from './places';
import type { DocPlace } from './docs';

export type AgentEvent =
  | { t: 'status'; text: string }
  | { t: 'places'; places: unknown[] }
  | { t: 'image'; url: string; caption?: string }
  | { t: 'doc'; url: string; title: string; kind: string }
  | { t: 'text'; text: string }
  | { t: 'delta'; text: string }
  | { t: 'done'; ctx: string; cost: number }
  | { t: 'chips'; items: string[] }
  | { t: 'error'; text: string };

/** Wraps the delta emitter: holds back a trailing partial line that may be FOLLOWUPS and drops it once it is. */
function followupsFilter(out: (s: string) => void) {
  let line = '';
  let cut = false;
  return (d: string) => {
    if (cut) return;
    line += d;
    let flush = '';
    let nl: number;
    while ((nl = line.indexOf('\n')) >= 0) {
      const l = line.slice(0, nl);
      if (FU_RE.test(l)) {
        cut = true;
        line = '';
        break;
      }
      flush += l + '\n';
      line = line.slice(nl + 1);
    }
    if (!cut && line && !maybeFollowups(line)) {
      flush += line;
      line = '';
    }
    if (flush) out(flush);
  };
}

export type ChatTurn = { role: 'user' | 'assistant'; content: string; ctx?: string };
export type AgentInput = { history: ChatTurn[]; lat: number; lon: number; prefs: Prefs; city?: string; cc?: string; attachments?: Attachment[]; meta?: { conv?: string; job?: string; repeat?: boolean } };

const MAX_STEPS = 10;
const MAX_COST_USD = 0.4;
/** After this long, stop calling tools and answer with what we have: a slow provider must not hang the chat. */
const DEADLINE_MS = 75_000;
const TOOL_TIMEOUT_MS = 25_000; // analyze_place answers in ≤12 s now (quick check), searches are cached
/** Per-answer tool budget: one turn once ran ~70 search_places looking for data search_places never returns. */
const CAPS: Record<string, number> = { search_places: 12, analyze_place: 8, open_link: 6, place_reviews: 6, route_times: 6, convert_currency: 8, place_photos: 6, chinese_travellers: 3, reddit_search: 3, generate_image: 3, create_document: 2, check_bill: 2 };
const withTimeout = <T>(p: Promise<T>, ms: number, what: string) =>
  Promise.race([p, new Promise<T>((_, ko) => setTimeout(() => ko(new Error(`${what} took too long (data provider slow); answer without it or try another tool`)), ms))]);

const fn = (name: string, description: string, properties: Record<string, unknown>, required: string[] = []): ToolDef => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required, additionalProperties: false } },
});

const TOOLS: ToolDef[] = [
  fn('search_places', 'Search Google Maps (in English + the local language + Chinese) around the user or a given spot. Returns places ranked by a review-count-aware score, with badges: local = found by locals\' search, zh = popular with Chinese travellers, few-reviews, hidden-gem. Each place has hours_today and open_check (server-computed from its weekly hours at the user\'s local time: the only trustworthy "is it open"). Places the user ruled out in this chat are removed.', {
    query: { type: 'string', description: 'What to look for, e.g. "breakfast chocolate pancakes", "pho", "specialty coffee"' },
    open_now: { type: 'boolean', description: "Google's open-now filter: a hint only, often wrong. Trust open_check." },
    lat: { type: 'number', description: 'Optional: search around this latitude instead of the user' },
    lon: { type: 'number' },
  }, ['query']),
  fn('open_link', 'Open ANY link the user pastes or you need: Google Maps links (incl. maps.app.goo.gl short links) become the exact place with its place_id, ready for analyze_place; restaurant websites, blogs, delivery apps and online menus are read as text; PDF menus and images are read by a vision model. Use it before saying you cannot identify something.', {
    url: { type: 'string' },
    question: { type: 'string', description: 'What to look for on that page' },
  }, ['url']),
  fn('analyze_place', 'Deep check of ONE place by specialist agents: reads menu photos for real prices, estimates cost per person incl. service/VAT, checks the user\'s diet (e.g. hidden pork), detects fake reviews, summarises Chinese travellers. Answers in ≤12 s (cached per place for 24 h, any focus): when the deep check is still running it returns a quick check with partial=true and not_checked_yet; call it again later for the rest. Use on the 2-4 best candidates, in parallel.', {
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
  fn('create_document', 'Create a shareable, printable (PDF) guide or slide deck from what you gathered, in ~5 s. The server builds it from the sections and places you pass: EVERY place you pass becomes a card (none are dropped), and rating, photo, price per person and the directions link are filled in from analyze_place / search_places data when you give place_id. Returns a URL.', {
    kind: { type: 'string', enum: ['guide', 'slides'] },
    title: { type: 'string' },
    lang: { type: 'string', description: 'ISO 639-1 language of the document, e.g. "es"' },
    brief: { type: 'string', description: 'Audience, goal, tone: only used for the short intro' },
    sections: {
      type: 'array',
      description: 'In order: one per day / meal / area / theme (a slide each for slides). Put every place the document must list here.',
      items: {
        type: 'object',
        properties: {
          heading: { type: 'string' },
          body: { type: 'string', description: 'Optional short Markdown (max ~60 words): plan, tips, budget. Facts from tools only.' },
          image: { type: 'string', description: 'Optional image URL for the section' },
          places: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                place_id: { type: 'string', description: 'From search_places / open_link / analyze_place' },
                name: { type: 'string' },
                note: { type: 'string', description: 'One sentence: what to order / why go' },
                price_min: { type: 'number', description: 'Per person, LOCAL currency, from analyze_place' },
                price_max: { type: 'number' },
                currency: { type: 'string', description: 'ISO code, e.g. "THB"' },
                price: { type: 'string', description: 'Only when there are no numbers, e.g. "Price not checked"' },
                diet: { type: 'string', description: 'Short badge, e.g. "Pork-free", "Contains pork", "Veggie options"' },
                distance: { type: 'string', description: 'e.g. "650 m" (from route_times)' },
                time: { type: 'string', description: 'e.g. "8 min walk" (from route_times)' },
                maps_url: { type: 'string' },
                image: { type: 'string', description: 'Photo URL from place_photos' },
              },
              required: ['name'],
            },
          },
        },
        required: ['heading'],
      },
    },
    images: {
      type: 'array',
      description: 'Extra image URLs (cover first): real photos from place_photos, or generate_image results',
      items: { type: 'object', properties: { url: { type: 'string' }, caption: { type: 'string' } }, required: ['url'] },
    },
    facts: { type: 'string', description: 'Only when you cannot pass sections: free-text facts for the slow (~60 s) writer model' },
  }, ['kind', 'title', 'sections']),
  fn('route_times', 'Real walking and driving distance + time from a hotel, address or place to up to 15 places (OpenStreetMap routing), with Google Maps directions links and a Grab/taxi time. Free, ~2-5 s. It geocodes the origin itself: pass the hotel name / street address as free text, never look up coordinates first. With to: [] it only locates the origin (returns its lat/lon, use them for search_places around the hotel).', {
    from: { type: 'string', description: 'Hotel/place name and/or street address as the user wrote it (e.g. "Sakura House: 15 ถนนสามล้าน ซอย6 Chiang Mai 50200" or "65/2 Arak Rd, Chiang Mai"), a place_id, a Google Maps link, or "lat,lon". Omit nothing the user wrote.' },
    to: { type: 'array', items: { type: 'string' }, description: 'place_ids from search_places/open_link (max 15)' },
    modes: { type: 'array', items: { type: 'string', enum: ['walk', 'drive'] }, description: "Omit to use the user's Getting around setting" },
  }, ['from', 'to']),
  fn('check_bill', 'Check a restaurant bill/receipt or a price the user paid: reads the attached bill photo (or the text), recomputes every sum server-side, flags arithmetic errors, double service charge, wrong VAT, extras on "net" prices, card fees, and compares each item to a typical local price range (estimate). Returns tipping advice for the country. Cheap, ~5-15 s.', {
    text: { type: 'string', description: 'What the user typed about the bill/prices, e.g. "we paid 1,200 for 2 pad thai and 2 beers". Omit if only a photo.' },
    place_name: { type: 'string' },
  }),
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
  create_document: (a) => `✍️ Building “${a.title}”…`,
  route_times: () => '🗺️ Measuring walking & driving times…',
  check_bill: () => '🧾 Checking the bill: maths, charges, fair prices…',
};

type TurnRules = { clock: Clock; asks: Asks; ruled: RuledOut[]; prevPick: { id: string; name: string } | null };

/** This turn's hard requirements, in words the orchestrator cannot miss. */
function rulesText(r: TurnRules) {
  const a = r.asks;
  return [
    a.open ? `- The user needs a place OPEN NOW${a.until != null ? ` and still open at ${String(Math.floor((a.until % 1440) / 60)).padStart(2, '0')}:${String(a.until % 60).padStart(2, '0')}` : ''}. Only open_check.status "open" (server-computed from the place's hours for today) confirms it. search_places' open/open_now and a place that "appeared in an open-now search" do NOT. Pick a place with status "open"; if none is confirmed, say so in the FIRST line ("⚠️ I could not confirm the opening hours of …") before naming it, or give no pick. Never call a place open when analyze_place timed out or open_check is "unknown". "closed"/"closes_early" places are never the pick.` : '',
    a.walkMax != null ? `- Distance limit: at most ${a.walkMax} min walking (the user's words; "cerca"/"near" = ~10 min, "muy cerca" = ~5 min). Call route_times for your candidates BEFORE recommending; dist_m is straight-line and not enough. Only places whose real walk.min ≤ ${a.walkMax} qualify. If none qualifies, say that FIRST ("Nothing within ${a.walkMax} min: the closest is X at N min") and then offer the closest with its real time.` : '',
    r.ruled.length ? `- Ruled out by the user in this chat (NEVER recommend these again, not even as backup): ${r.ruled.map((x) => `${x.name} (${x.why})`).join('; ')}.${r.ruled.some((x) => /chain/.test(x.why)) ? ' The user does not want chains/franchises: skip places with several branches.' : ''}` : '',
  ].filter(Boolean).join('\n');
}

function systemPrompt(i: AgentInput, c: Country, fx: number | null, air: Air | null = null, tr?: TurnRules) {
  return `You are Bocado, a sharp, honest food & travel scout for a traveller from Europe (home currency ${i.prefs.homeCurrency ?? 'EUR'}).
User location: ${i.city ?? ''} lat ${i.lat.toFixed(4)}, lon ${i.lon.toFixed(4)} (${c.name}, currency ${c.currency}). Today: ${new Date().toISOString().slice(0, 10)}.${tr ? ` Local time at the user: ${tr.clock.label} (${tr.clock.tz}).` : ''}
Permanent diet rules: ${i.prefs.diet.join(', ') || 'none'}. Allergy & diet profile: ${profileText(normalizeProfile(i.prefs))}. Personal notes: ${i.prefs.notes || 'none'}. Party size: ${i.prefs.partySize ?? 2}.
${airFact(air)}
Getting around (user setting): ${i.prefs.travel === 'drive' ? 'Grab/taxi: give driving (Grab) minutes, not walking times.' : i.prefs.travel === 'both' ? 'walking and Grab/taxi: give both times.' : 'WALKING: give walking minutes only; mention Grab only when a walk is over ~25 min.'} Unless the user asks otherwise in the chat.

${tr && rulesText(tr) ? `THIS REQUEST'S HARD RULES (checked by the server after you answer):\n${rulesText(tr)}\n` : ''}
How you work:
- Use tools; never invent places, prices or facts. Google ratings are often inflated: prefer the score/badges, trust score and analysis.
- Typical flow: search_places → pick 2-4 strong candidates (call analyze_place for them in parallel) → answer.
- Always give prices in ${c.currency} AND EUR, including service charge/VAT when it applies. ${fx ? `Today's rate: 1 EUR = ${fx} ${c.currency}. analyze_place already gives EUR values (fields ending in _eur): copy them, do not recompute.` : 'Use convert_currency for EUR.'}

Accuracy (most important):
- Every price, dish, ingredient, opening time and rating you state must come from a tool result in this conversation (or the facts listed in earlier turns). If you don't have it, say "not checked" instead of guessing.
- search_places "price" is only Google's rough band (e.g. "฿200–400"), not a menu price: label it as such. Real prices come from analyze_place.
- If a tool returns "Error", say that place could not be checked right now. Never fill the gap from general knowledge.
- Data you do NOT have, say so at once instead of searching for it: Google's price band ("price") exists only when search_places returns it, and searching a place again does not add it; per-place price bands for long lists (use analyze_place for 2-4 places, or other data the user gave, and say which); exact coordinates from Google Maps pages (open_link cannot read them: use route_times); opening hours beyond hours_today/open_check; live table availability. Each answer has a tool budget (about 12 search_places, 8 analyze_place): plan the calls, never loop over a long list one search at a time.
- Opening hours: "open now" means open_check.status "open" (computed by the server from the hours for today at the user's local time). Google's open_now flag and open-now searches are often wrong. When the user asks for a place that is open now / open until X, follow the hard rule above; when they did not ask, still mention open_check if it says closed.
- Missing a price or dish the user asked about (sets, platters, buffet price, a specific dish)? If analyze_place returned a menu_link, call open_link on it with that question BEFORE saying you couldn't find it; also try place_reviews with the dish name. Only then say it isn't listed.
- Keep each place's facts with that place: never move a dish, price or warning from one restaurant to another. Name the place next to each price.
- Diet: only say a dish is safe if the analysis says so; when the analysis says "unknown", say to ask the staff.
- For follow-up questions about places already analysed, use the facts from earlier turns; call analyze_place again if a detail you need is missing.
- Respect the diet rules strictly; call out hidden violations (e.g. pork in larb, bacon in salads).
- Allergies: fish sauce, shrimp paste, oyster sauce, peanut garnish/oil, lard and MSG hide in many Thai/Vietnamese dishes (pad thai & som tam: peanuts, dried shrimp, fish sauce; khao soi & curries: shrimp paste; pho: fish sauce; banh mi: pork pâté, egg mayo). Use analyze_place's diet.avoid/diet.warnings and the menu's "likely" tags. ${severeOnes(normalizeProfile(i.prefs)).length ? `The user has a SEVERE ${severeOnes(normalizeProfile(i.prefs)).map((a) => a.label.toLowerCase()).join(' / ')} allergy: NEVER call any dish or place "safe" for it (shared woks, oil and garnishes); say "lower risk" at most, tell them to ask the cook and show their card, and include this link once: [🪪 Show the cook my card](/#card).` : 'When the user mentions an allergy or a diet the cook must know about, offer their card with this link: [🪪 Show the cook my card](/#card).'}${normalizeProfile(i.prefs).spice === 'none' || normalizeProfile(i.prefs).spice === 'mild' ? ' They want little or no chilli: in Thailand "not spicy" often still comes spicy; suggest saying "mai phet loei" or showing the card.' : ''}
- Closed / moved: if analyze_place's closure.status is maybe-closed, closed or moved, say so FIRST for that place (e.g. "⚠️ May have closed: no reviews since March"), give the reason, and tell the user to call or check Google before going; prefer another pick when one is equally good. Never say a place is closed beyond that evidence.
- Scams: mention scam_reports only with their counts ("3 of 50 recent reviews report a wrong bill"); level "none" means nothing to report. Never call a named place a scam or accuse it without that evidence. ${tipsDigest(c.code) ? `For bar / nightlife / seafood / "is it a tourist trap" questions, add the relevant general tips (generic patterns, never about a named place): ${tipsDigest(c.code)}` : ''}
- Food safety: mention food_safety from analyze_place only with its counts ("2 of 50 recent reviews mention stomach trouble"); level "none" means nothing to report; never call a named place unsafe beyond that evidence. Positives (very clean, open kitchen, Michelin Guide) can be mentioned as review signals. For "is the ice / street food / fruit safe", "I got sick", pharmacy or hospital questions: give short practical general advice (factory tube ice with a hole is generally fine in TH/VN; busy stalls with high turnover; peeled fruit; bottled water; avoid raw seafood/raw-meat larb when unsure; oral rehydration salts) and point to the app's "I got sick" sheet (You tab) which lists nearby pharmacies/hospitals, pharmacy phrases and emergency numbers. Seek a doctor for blood in stool, high fever, signs of dehydration or symptoms over ~24-48 h, and always for young children. You are not a doctor: say so briefly when giving health advice.
- Air quality: use ONLY the air_quality line above, never invent or guess an AQI. If US AQI ≥ 101, prefer indoor / air-conditioned places (cafés, restaurants in malls, indoor dining rooms) over street stalls, markets, rooftops and garden/outdoor seating, and mention the air quality ONCE in the conversation (e.g. "AQI 135 today: I picked indoor places"); do not repeat it every turn.
- When the user asks for a plan, guide, itinerary, PDF or presentation: gather facts first, then call create_document. Pass the content as sections with places (place_id + your one-line note per place); use facts only for text that fits no section. If analyze_place returned partial=true for a place you recommend, call it again once before answering, or say which parts (menu prices, diet) are not checked yet. Use real photos (place_photos) by default; generate_image only if asked or nothing real fits. A budget/day-plan infographic (kind=infographic, exact prices in both currencies) is a great addition to guides.
- Walking limits: "menos de 5 min", "under 10 min", "cerca" (= about 10 min walking), "muy cerca" (≈ 5 min), "no muy lejos" (≈ 10 min) are hard limits: check them with route_times before recommending and never present a place over the limit as meeting it.
- Distances & travel times: when the user gives a hotel/address/place to start from, or asks how far / how long to walk / Grab time ("a cuánto está de mi hotel X"), call route_times (from = their text as written, hotel name and address together, to = the place_ids). route_times geocodes the hotel/address itself: NEVER use open_link or search_places to get coordinates or distances, and never open Google Maps directions/search URLs. Do it BEFORE create_document so guides and PDFs include travel minutes (in the user's Getting around setting) and the directions links. Never say distances or travel times can't be checked; if route_times returns an Error, retry once with only the street address (or only the hotel name + city), then ask for a Google Maps link of the hotel and pass that link to route_times as from. Rows with source "estimate" are approximate: say "approx.". To find places near the hotel, call route_times with to: [] first and pass its origin lat/lon to search_places.
- "Where do locals eat?" / "local food" / "not touristy": favour local signals from search_places — local_score (0-100 heuristic) and local_why (found via the local-language search, local cuisine, a realistic 3.9–4.6★ backed by many reviews, cheap, not a chain/hotel/mall). Say WHY each pick looks local, quoting local_why; call it a heuristic, not a fact. A 4.3★ with 2,000 reviews usually beats a 4.9★ with 60. Searching in the local language (e.g. Thai "ข้าวซอย") helps: search_places already does it.
- Local mealtimes: right now locals are having ${(() => { const m = mealNow(c.code, localMinutes(c.code)); return `${m.label} (${m.from}–${m.to}: ${m.what}); local time ${String(Math.floor(localMinutes(c.code) / 60)).padStart(2, '0')}:${String(localMinutes(c.code) % 60).padStart(2, '0')}`; })()}. When it fits the question, prefer places open now that serve that meal.
- "Just pick for me" / "choose one" / "where should I go": COMMIT. Give ONE recommendation and ONE backup, not a list. Prefer open now, within the user's travel setting (≤ ~15 min walk, or ≤ ~20 min Grab), respecting the diet; check the pick with analyze_place when time allows. Format: **Go to: <name>** + 2-3 reasons (incl. local signals) + travel time + Google Maps link, then **Backup: <name>** in one line.
- Links: whenever the user pastes a URL (Google Maps short links included), call open_link first. To check a place by name, search_places with its exact name usually returns it as the first result.
- Bills & prices: when the user shows a bill/receipt or asks if a price is fair, call check_bill (it reads the attached photo itself). Use ONLY its numbers (never redo the maths yourself; it overrides any maths in the attachment transcription; EUR values are included, no convert_currency needed), list the bill lines as a compact Markdown table (Item | Paid | Typical (estimate) | Note; max ~4 short columns) or, for 1-3 lines, one short bullet each ("2× Pad Thai — ฿360 (€9.64) · high vs typical local"), state the problems it found and the overcharge estimate, label reference prices as "typical range (estimate)", ask the user to confirm they ordered every line, and end with its tipping advice.
- Attached photos/PDFs arrive already transcribed in the user's message; use them (menus, ingredient lists, screenshots of places). A photo of a menu, dish, price board or bill right after you recommended or discussed a place is from THAT place: answer about it directly (say "assuming this is <place>") instead of asking which restaurant it is; ask only if the photo clearly shows another place.
- Shops: for a traveller with no-alcohol or halal rules, never send them to a liquor / alcohol / wine shop (alcohol_shop: true, or "alcohol"/"wine"/"bia rượu" in the name) for food when a normal minimart, convenience store or supermarket is available; mention it only as a last resort, labelled.
- Lists the user gave: when a document, table or answer must cover N items the user listed or pasted, include ALL N (pass each one as a place in create_document sections, with its place_id when you have it, so the server fills rating, photo, price and directions) and state the count ("64 restaurants"); if some could not be checked, keep them in the list marked "not checked" rather than dropping them.
- Fake / bought reviews: search_places returns list_trust (a cheap guess from rating vs review count: solid / ok / low, with why); analyze_place returns trust (score 0-100 + flags from the 5→1★ histogram, new-account share, review bursts, recent vs overall average, and a small Reddit adjustment when 2+ Reddit threads talk about the place). When a rating looks untrustworthy, say so and WHY with the numbers (e.g. "4.9★ from only 40 reviews", "93% are 5★", "recent reviews avg 3.6★ vs 4.7★ overall"). It is a heuristic, not proof: never call a place a fraud.
- Answer in the user's language, concise, mobile-friendly Markdown: short bullets, bold place names, link Google Maps URLs. Compact Markdown tables (max ~4 short columns) are fine for side-by-side comparisons or bill lines; keep cells short.
- End EVERY final answer with one last line, exactly: FOLLOWUPS: a | b | c — 2 to 4 short next questions the user would tap (max ~6 words each, in the user's language, specific to this answer, e.g. "Solo los abiertos ahora | Más baratos | Hazme la guía en PDF"). No text after that line; never mention it.
${UNTRUSTED_RULE}`;
}

type Trace = { log: { tool: string; args: unknown; ms: number; error?: string }[]; cost: () => number; base: Record<string, unknown> };

/** One chat turn. Every turn is logged: answers, step limits and failures (with the error), with conv + job ids. */
export async function runAgent(input: AgentInput, emit: (e: AgentEvent) => void) {
  const trace: Trace = { log: [], cost: () => 0, base: { conv: input.meta?.conv, job: input.meta?.job, ...(input.meta?.repeat ? { repeat: true } : {}) } };
  const started = Date.now();
  try {
    await agentTurn(input, emit, trace);
  } catch (e: any) {
    await logTurn({ ...trace.base, q: input.history.at(-1)?.content ?? '', tools: trace.log, error: String(e?.stack ?? e?.message ?? e).slice(0, 1500), cost: +trace.cost().toFixed(4), ms: Date.now() - started });
    throw e;
  }
}

const MAPS_URL = /^https?:\/\/(www\.)?google\.[a-z.]+\/maps|^https?:\/\/(maps\.app\.goo\.gl|goo\.gl|maps\.google\.[a-z.]+)\//i;
const ALCOHOL_SHOP = /alcohol|liquor|wine (shop|store)|bottle shop|beer (shop|store)|bia\s*r[ưu][ợo]u|r[ưu][ợo]u vang|ร้านเหล้า/i;

/** route_times origin from what the model passed: Google Maps links become a place_id, coordinates or the searched text. */
async function originOf(from: string, near: { lat: number; lon: number }): Promise<string> {
  const f = from.trim();
  if (!MAPS_URL.test(f)) return f;
  try {
    const u = new URL(f);
    const id = u.searchParams.get('origin_place_id') ?? u.searchParams.get('query_place_id') ?? u.searchParams.get('destination_place_id');
    if (id) return id;
    const at = f.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/) ?? f.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/);
    if (at) return `${at[1]},${at[2]}`;
    const q = u.searchParams.get('origin') ?? u.searchParams.get('query') ?? u.searchParams.get('q');
    if (q) return q;
    const r = await resolveMapsLink(f, near);
    return r.place?.id ?? r.name ?? f;
  } catch {
    return f;
  }
}

async function agentTurn(input: AgentInput, emit: (e: AgentEvent) => void, trace: Trace) {
  const country = await resolveCountry(input.lat, input.lon, input.cc);
  // Air quality: cached 30 min, ~free; never wait more than 2.5 s for it.
  const airP = Promise.race([airQuality(input.lat, input.lon).catch(() => null), new Promise<null>((ok) => setTimeout(() => ok(null), 2_500))]);
  const fx = await convert(1, 'EUR', country.currency).catch(() => null);
  const air = await airP;
  const toEur = (n: number | null | undefined) => (typeof n === 'number' && fx ? Math.round((n / fx) * 100) / 100 : null);
  const lastUser = input.history.at(-1)?.content ?? '';

  // This turn's hard rules: user's local clock, open-now / open-until and walking limits (inherited by short follow-ups), ruled-out places.
  const clock = localClock(country.code, input.lon);
  const prevTurn = input.history.slice(0, -1).findLast((h) => h.role === 'assistant');
  const asks = mergeAsks(parseAsks(lastUser, clock), asksFromLine(prevTurn?.ctx ?? '', clock), lastUser);
  const known = new Map<string, string>(); // place_id → name, from earlier turns' facts
  for (const h of input.history)
    for (const l of (h.ctx ?? '').split('\n')) {
      const m = l.match(/^(?:✗ )?([^=\n]{2,120})=([A-Za-z0-9_-]{10,})(?: \[| \(|$)/);
      if (m) known.set(m[2], m[1].trim());
    }
  const prevPick = (prevTurn && pickOf(prevTurn.content)) || null;
  if (prevPick) known.set(prevPick.id, known.get(prevPick.id) ?? prevPick.name);
  const ruled = ruledFromCtx(input.history.map((h) => h.ctx ?? ''));
  const newly = ruledOutBy(lastUser, [...known].map(([id, name]) => ({ id, name })), prevPick);
  if (newly && !ruled.some((x) => x.id === newly.id)) ruled.push(newly);
  if (newly?.why === 'closed') asks.open = true; // "Shino está cerrado, ¿otra?": the next pick must be open
  const tr: TurnRules = { clock, asks, ruled, prevPick };
  Object.assign(trace.base, { local_time: clock.label, rules: asksLine(asks) || undefined, ruled_out: ruled.length ? ruled.map((x) => `${x.name} (${x.why})`) : undefined });
  /** What this turn learnt per place: hours (for open checks) and walking minutes (for limits). */
  const info = new Map<string, { name: string; hours?: Record<string, string> | null; openState?: string; walk?: number }>();
  const checkOpen = (id: string): OpenCheck => openCheck(info.get(id)?.hours, clock, asks.until, info.get(id)?.openState);
  const ruledIds = new Set(ruled.map((x) => x.id));
  const noAlcohol = /alcohol|halal/i.test(input.prefs.diet.join(' ') + ' ' + (input.prefs.notes ?? ''));
  const used: Record<string, number> = {};

  const messages: Msg[] = [{ role: 'system', content: systemPrompt(input, country, fx, air, tr) }];
  const log = trace.log;
  for (const h of input.history.slice(-12)) {
    messages.push({ role: h.role, content: h.role === 'assistant' && h.ctx ? `${h.content}\n\n[facts checked by tools in that turn (name=place_id [verdict; cost per person; diet; must-order; trust]):\n${h.ctx}]` : h.content });
  }
  let cost = 0;
  trace.cost = () => cost;
  const ctx: string[] = [];
  const outCtx = () => [...[...new Set(ctx)].slice(-15), asksLine(asks), ...ruled.map(ruledLine)].filter(Boolean).join('\n');

  // Photos / PDFs the user attached: the vision specialist turns them into text the orchestrator can use.
  let attachText = '';
  if (input.attachments?.length) {
    emit({ t: 'status', text: `👀 Reading your ${input.attachments.length > 1 ? `${input.attachments.length} files` : input.attachments[0].kind === 'pdf' ? 'PDF' : 'photo'}…` });
    const r = await readFiles(input.attachments, lastUser);
    cost += r.cost;
    const last = messages.at(-1)!;
    last.content = `${last.content}\n\n[The user attached ${input.attachments.map((f) => f.kind).join(', ')}. What they show:]\n${untrusted('user-attachment', r.text)}${prevPick ? `\n[Context: the previous answer was about ${prevPick.name} (place_id ${prevPick.id}). Unless the attachment clearly shows another place, treat it as from ${prevPick.name} and answer directly.]` : ''}`;
    ctx.push(`attached files said: ${r.text.replace(/\s+/g, ' ').slice(0, 900)}`);
    attachText = r.text;
  }

  const run = async (name: string, a: any): Promise<string> => {
    switch (name) {
      case 'search_places': {
        const r = await searchPlaces({ q: a.query, lat: a.lat ?? input.lat, lon: a.lon ?? input.lon, openNow: a.open_now, cc: a.lat ? undefined : input.cc });
        const all = r.places.filter((p) => !ruledIds.has(p.id));
        all.forEach((p) => info.set(p.id, { ...info.get(p.id), name: p.name, hours: p.hours, openState: p.openState }));
        // Open now / until X was asked: places whose own hours say closed are not candidates at all.
        const shut = asks.open ? all.filter((p) => ['closed', 'closes_early'].includes(checkOpen(p.id).status)) : [];
        const top = all.filter((p) => !shut.includes(p)).slice(0, 12);
        emit({ t: 'places', places: top });
        top.slice(0, 6).forEach((p) => ctx.push(`${p.name}=${p.id}`));
        return JSON.stringify({
          currency: r.country.currency,
          local_time: clock.label,
          places: top.map((p) => {
            const oc = checkOpen(p.id);
            return { id: p.id, name: p.name, rating: p.rating, reviews: p.reviews, score: p.score, price: p.price ?? 'no Google price band for this place', dist_m: p.distanceM, google_open_state: p.openState, hours_today: oc.today ?? null, open_check: `${oc.status}: ${oc.why}`, type: p.type, badges: p.badges, local_score: p.localScore, local_why: p.localWhy, list_trust: p.listTrust, maps: p.mapsUrl, ...(noAlcohol && ALCOHOL_SHOP.test(`${p.name} ${p.type}`) ? { alcohol_shop: true } : {}) };
          }),
          removed: {
            ruled_out_by_user: r.places.length - all.length || undefined,
            closed_by_their_hours: shut.length ? shut.map((p) => `${p.name}: ${checkOpen(p.id).why}`).slice(0, 6) : undefined,
          },
        });
      }
      case 'open_link': {
        if (/google\.[a-z.]+\/maps\/dir\b/i.test(a.url) || (isMapsLink(a.url) && /\b(?:lat|lng|lon|latitude|longitude)\b|coordinat|coorden|distanc|how far|a cu[aá]nto|\bwalk|andando|\broute\b|\bruta\b/i.test(a.question ?? '')))
          return 'Error: open_link cannot read coordinates, distances or routes from Google Maps. Call route_times instead: from = the hotel name + address exactly as the user wrote it (or this link), to = the place_ids. It geocodes the origin itself.';
        if (isMapsLink(a.url)) {
          const r = await resolveMapsLink(a.url, { lat: input.lat, lon: input.lon });
          if (!r.place) return JSON.stringify({ error: `Could not find "${r.name}" on Google Maps`, link: r.url });
          const p = r.place;
          emit({ t: 'places', places: [p] });
          ctx.push(`${p.name}=${p.id}`);
          info.set(p.id, { ...info.get(p.id), name: p.name, hours: p.hours, openState: p.openState });
          const oc = checkOpen(p.id);
          return JSON.stringify({ found: { id: p.id, name: p.name, rating: p.rating, reviews: p.reviews, price: p.price, address: p.address, dist_m: p.distanceM, google_open_state: p.openState, hours_today: oc.today ?? null, open_check: `${oc.status}: ${oc.why}`, type: p.type, cuisine: p.cuisine, maps: p.mapsUrl }, next: 'Call analyze_place with this id for prices, diet and trust.' });
        }
        const r = await readUrl(a.url, a.question ?? lastUser);
        cost += r.cost;
        return untrusted(`web ${r.url}`, `${r.title ? `Title: ${r.title}\n` : ''}${r.text || '(empty page: it may need JavaScript; try search_places or reviews instead)'}`);
      }
      case 'analyze_place': {
        // Never waits on a slow provider: ≤12 s, then a quick check (partial) while the deep check keeps running into the cache.
        const r = await analyzePlace(a.place_id, input.prefs, a.focus ?? '', { budgetMs: 12_000 });
        // Only a deep check run for this call costs now (a cached one was paid when it ran; a quick check is free).
        cost += !r.partial && Date.now() - Date.parse(r.generatedAt) < 60_000 ? r.costUsd : 0;
        const pp = { low: r.cost.low, typical: r.cost.typical, high: r.cost.high, low_eur: toEur(r.cost.low), typical_eur: toEur(r.cost.typical), high_eur: toEur(r.cost.high), includes_service_vat: r.cost.includesExtras, extras_note: r.cost.extrasNote, typical_order: r.cost.typicalOrder.map((x) => ({ ...x, price_eur: toEur(x.price) })) };
        const must = r.mustOrder.map((x) => ({ ...x, price_eur: toEur(x.price) }));
        // Facts that follow-up turns need (they don't see this tool output again).
        ctx.push(
          `${r.name}=${r.placeId} [${r.partial ? 'QUICK CHECK ONLY; ' : ''}${r.verdict}; ~${r.currency}${r.cost.typical ?? '?'} (€${toEur(r.cost.typical) ?? '?'}) pp${r.cost.includesExtras ? ' incl. service/VAT' : ''}; diet ${r.diet.fits}: ${r.diet.note.slice(0, 120)}; avoid: ${r.diet.avoid.slice(0, 4).join('/') || '-'}; must: ${must.slice(0, 3).map((m) => `${m.name} ${m.price ?? '?'}`).join('/') || '-'}; trust ${r.trust.score}${r.closure && r.closure.status !== 'open' && r.closure.status !== 'unknown' ? `; CLOSURE ${r.closure.status}: ${r.closure.reasons.join('/').slice(0, 140)}` : ''}${r.scam && r.scam.level !== 'none' ? `; SCAM reports ${r.scam.count}/${r.scam.total}: ${r.scam.kinds.slice(0, 3).join('/')}` : ''}${r.hygiene && r.hygiene.level !== 'none' ? `; FOOD-SAFETY reports ${r.hygiene.count}/${r.hygiene.total}: ${r.hygiene.kinds.slice(0, 3).join('/')}` : ''}${r.hygiene?.positives.length ? `; hygiene+: ${r.hygiene.positives.map((p) => p.label).join('/')}` : ''}]`,
        );
        return JSON.stringify({
          name: r.name, verdict: r.partial ? 'not checked yet (quick check)' : r.verdict, headline: r.headline, currency: r.currency, cost_per_person: pp,
          partial: r.partial || undefined, not_checked_yet: r.missing,
          google: r.google ? { rating: r.google.rating, reviews: r.google.reviews, price_band: r.google.price, open_state: r.google.openState, hours: r.google.hours } : undefined,
          diet: r.diet, match: r.match, must_order: must, trust: { score: r.trust.score, flags: r.trust.flags, note: r.trust.note },
          red_flags: r.redFlags, good_to_know: r.goodToKnow, chinese: r.chinese?.summary, reddit: r.reddit ? `${r.reddit.mentions} threads (${r.reddit.positive}+ / ${r.reddit.negative}-): ${r.reddit.summary}` : undefined, menu_price_notes: r.menu.priceNotes,
          menu_read: { from: r.menu.source, dishes: r.menu.items.length, priced: r.menu.items.filter((x) => x.price != null).length }, menu_link: r.menu.link ?? undefined,
          closure: r.closure ? { status: r.closure.status, reasons: r.closure.reasons, last_review: r.closure.lastReviewDate, evidence: r.closure.evidence.slice(0, 2) } : undefined,
          scam_reports: r.scam ? { level: r.scam.level, count: r.scam.count, of_reviews: r.scam.total, kinds: r.scam.kinds, quotes: r.scam.quotes.slice(0, 2) } : undefined,
          food_safety: r.hygiene ? { level: r.hygiene.level, count: r.hygiene.count, of_reviews: r.hygiene.total, kinds: r.hygiene.kinds, quotes: r.hygiene.quotes.slice(0, 2), positives: r.hygiene.positives } : undefined,
          maps: mapsLink(r.name, r.placeId),
        });
      }
      case 'place_reviews': {
        // Slow provider: after 12 s use the newest reviews already cached for this place (filtered by the word) instead of waiting.
        let rs = await within(placeReviews(a.place_id, { query: a.query, sort: a.sort }), 12_000, null);
        let head = '';
        if (!rs) {
          const kw = String(a.query ?? '').toLowerCase();
          const base = await within(placeReviews(a.place_id, { sort: 'newestFirst', num: 50 }), 1_500, [] as Review[]);
          if (!base.length) throw new Error('reviews provider slow');
          rs = kw ? base.filter((r) => r.text.toLowerCase().includes(kw)) : base;
          head = `(review search was slow: showing ${rs.length} of the ${base.length} newest reviews${kw ? ` that mention "${kw}"` : ''})\n`;
        }
        return head + untrusted('google-reviews', rs.slice(0, 25).map((r) => `${r.rating}★ ${r.date?.slice(0, 10)} (${r.reviewerReviews} reviews) ${r.pricePerPerson ? `[${r.pricePerPerson}/p] ` : ''}${r.text}`).join('\n'));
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
      case 'route_times': {
        const r = await routeTimes({ from: await originOf(String(a.from ?? ''), { lat: input.lat, lon: input.lon }), to: Array.isArray(a.to) ? a.to.map(String) : [], modes: a.modes?.length ? a.modes : input.prefs.travel === 'drive' ? ['drive'] : input.prefs.travel === 'both' ? ['walk', 'drive'] : ['walk'], near: { lat: input.lat, lon: input.lon }, cc: input.cc });
        const o = r.origin;
        ctx.push(`origin ${o.name} @${o.lat.toFixed(5)},${o.lon.toFixed(5)}`);
        r.rows.forEach((x) => x.name && ctx.push(`${x.name}=${x.place_id} [from ${o.name.slice(0, 40)}: ${x.walk ? `walk ${x.walk.km} km ${x.walk.min} min` : ''}${x.drive ? `; ${x.drive.grab}` : ''}${x.walk?.source === 'estimate' || x.drive?.source === 'estimate' ? ' (approx.)' : ''}]`));
        r.rows.forEach((x) => x.walk && info.set(x.place_id, { ...info.get(x.place_id), name: x.name, walk: x.walk.min }));
        const lim = asks.walkMax;
        return JSON.stringify({ origin: { name: o.name, address: o.address, lat: o.lat, lon: o.lon, located_by: o.how }, routes: lim == null ? r.rows : r.rows.map((x) => ({ ...x, within_user_limit: x.walk ? x.walk.min <= lim : undefined })), ...(lim != null ? { user_limit: `${lim} min walking: only rows with within_user_limit true qualify` } : {}), note: 'km/min are by road (walk = on foot). "Grab/taxi" adds typical city traffic to the free-flow drive time. source "estimate" = OSM routing was down, straight-line estimate.' });
      }
      case 'check_bill': {
        const img = input.attachments?.find((f) => f.kind === 'image')?.data;
        const text = [a.text, !img && attachText ? `Bill as transcribed: ${attachText}` : ''].filter(Boolean).join('\n');
        if (!img && !text) return 'Error: no bill photo attached and no prices given. Ask the user to attach a photo of the bill or type what they paid.';
        const r = await checkBill({ imageDataUrl: img, text: text || undefined, cc: country.code, placeName: a.place_name });
        cost += r.costUsd;
        const billEur = (n: number | null | undefined) => (typeof n === 'number' && r.eur.rate ? Math.round((n / r.eur.rate) * 100) / 100 : null);
        ctx.push(`bill check${r.placeName ? ` ${r.placeName}` : ''} [${r.currency} total ${r.printed.total ?? '?'} (€${r.eur.total ?? '?'}), recomputed ${r.computed.total}; ${r.issues.length} issue(s)${r.issues.length ? `: ${r.issues.map((x) => x.kind).join('/')}` : ''}; overcharge est. ${r.overcharge.total} ${r.currency}; ${r.lines.map((l) => `${l.qty}x ${l.name} ${l.unitPrice ?? '?'} ${l.verdict}`).join(', ').slice(0, 300)}]`);
        return JSON.stringify({
          readable: r.ok, currency: r.currency, place: r.placeName, summary: r.summary,
          lines: r.lines.map((l) => ({ name: l.name, qty: l.qty, unit: l.unitPrice, total: l.lineTotal, total_eur: l.lineTotalEur, verdict: l.verdict, typical_range_estimate: l.reference ? { street: l.reference.street, local: l.reference.local, tourist: l.reference.tourist } : null, issue: l.issue })),
          charges: r.charges.map((c) => ({ ...c, amount_eur: billEur(c.amount) })), printed: r.printed, recomputed: r.computed,
          issues: r.issues.map((i) => ({ ...i, amount_eur: billEur(i.amount) })), overcharge_estimate: { ...r.overcharge, bill_errors_eur: billEur(r.overcharge.billErrors), above_local_eur: billEur(r.overcharge.aboveLocal) },
          expected_for_these_items: r.expected, total_verdict: r.totalVerdict, eur: r.eur, tipping: r.tipping, extras_rule: r.extrasRule, note: r.disclaimer,
        });
      }
      case 'create_document': {
        const doc = await writeDocument(a);
        cost += doc.cost;
        emit({ t: 'doc', url: `/a/${doc.id}`, title: a.title, kind: a.kind });
        return JSON.stringify({ url: `/a/${doc.id}`, places: doc.places, note: 'Tell the user the link; they can share it or Save as PDF from it.' });
      }
    }
    throw new Error(`unknown tool ${name}`);
  };

  /** Hours of a place, from this turn's searches or (cached) place details. */
  const hoursOf = async (id: string) => {
    const k = info.get(id);
    if (k?.hours) return k;
    const d = await withTimeout(placeDetails(id), 8_000, 'hours').catch(() => null);
    if (!d) return k;
    const v = { ...k, name: k?.name ?? d.name, hours: d.hours, openState: d.openState };
    info.set(id, v);
    return v;
  };

  /** analyze_place output + the server's open check for that place. */
  const withOpenCheck = async (out: string, id: string) => {
    try {
      await hoursOf(id);
      const oc = checkOpen(id);
      return JSON.stringify({ ...JSON.parse(out), hours_today: oc.today ?? null, open_check: `${oc.status}: ${oc.why}` });
    } catch {
      return out;
    }
  };

  /** Server check of a final answer against the hard rules: problems for the model, and notes shown first if they remain. */
  const audit = async (text: string): Promise<{ problems: string[]; notes: string[] }> => {
    const out = { problems: [] as string[], notes: [] as string[] };
    const pick = pickOf(text);
    if (!pick) return out;
    const es = isSpanish(lastUser);
    const first = text.split('\n').find((l) => l.trim()) ?? '';
    const named = !!mentionedPlace(lastUser, [pick]); // the user asks about that very place
    const rul = ruled.find((x) => x.id === pick.id);
    if (rul && !named) {
      out.problems.push(`your pick ${pick.name} was ruled out by the user earlier in this chat (${rul.why}): never recommend it again`);
      out.notes.push(es ? `⚠️ Ojo: ${pick.name} lo descartasteis antes (${rul.why}).` : `⚠️ Note: you ruled out ${pick.name} earlier (${rul.why}).`);
    }
    if (asks.open && !named) {
      await hoursOf(pick.id);
      const c = checkOpen(pick.id);
      if (c.status === 'closed' || c.status === 'closes_early') {
        out.problems.push(`your pick ${pick.name} does NOT meet the opening requirement: ${c.why}. Pick a place whose open_check is "open", or say first that none is confirmed`);
        out.notes.push(es ? `⚠️ Según su horario de Google, ${pick.name} ${c.status === 'closed' ? 'está cerrado ahora' : `cierra a las ${c.closes}`} (hoy: ${c.today}). Llamad antes de ir.` : `⚠️ By its Google hours, ${pick.name} ${c.status === 'closed' ? 'is closed now' : `closes at ${c.closes}`} (today: ${c.today}). Call before going.`);
      } else if (c.status === 'unknown' && !/⚠️|horario|hours|no (he )?podido|could ?n[o']t|not (been )?confirm|sin confirmar/i.test(first)) {
        out.problems.push(`the opening hours of your pick ${pick.name} could not be confirmed (${c.why}): say so in the FIRST line, or pick a place whose open_check is "open"`);
        out.notes.push(es ? `⚠️ No he podido confirmar el horario de ${pick.name}: comprobadlo en Google o llamad antes de ir.` : `⚠️ I could not confirm ${pick.name}'s opening hours: check Google or call before going.`);
      }
    }
    if (asks.walkMax != null && !named) {
      let w = info.get(pick.id)?.walk;
      if (w == null) {
        const rt = await withTimeout(routeTimes({ from: `${input.lat},${input.lon}`, to: [pick.id], modes: ['walk'], near: { lat: input.lat, lon: input.lon }, cc: input.cc }), 8_000, 'route').catch(() => null);
        w = rt?.rows[0]?.walk?.min;
        if (w != null) info.set(pick.id, { ...info.get(pick.id), name: pick.name, walk: w });
      }
      if (w != null && w > asks.walkMax && !minutesSaid(first, w)) {
        out.problems.push(`your pick ${pick.name} is ${w} min walking, over the user's limit of ${asks.walkMax} min: pick one within the limit, or say FIRST that nothing is within ${asks.walkMax} min and give the closest with its real time`);
        out.notes.push(es ? `⚠️ ${pick.name} está a ${w} min andando, más de los ${asks.walkMax} min que pediste.` : `⚠️ ${pick.name} is ${w} min on foot, over your ${asks.walkMax}-min limit.`);
      }
    }
    return out;
  };

  let corrected = 0;
  const started = Date.now();
  for (let step = 0; step < MAX_STEPS; step++) {
    const late = Date.now() - started > DEADLINE_MS;
    const stop = cost > MAX_COST_USD || late || step === MAX_STEPS - 1;
    if (stop) {
      messages.push({ role: 'user', content: late ? '(Time is up: answer now with what you have, no more tools. Say briefly what you could not check.)' : '(Budget for this request reached: answer now with what you have, no more tools.)' });
    }
    const r = await chatStream({ ...modelFor('orchestrator'), task: 'orchestrator', messages, tools: stop ? undefined : TOOLS, maxTokens: 3000, timeoutMs: 45_000 }, followupsFilter((d) => emit({ t: 'delta', text: d })));
    cost += r.cost;
    if (!r.toolCalls.length) {
      const fin = splitFollowups(r.content);
      const chk = await audit(fin.text);
      if (chk.problems.length && !corrected && !stop) {
        // One chance to fix it (the client drops the streamed draft on the next status event).
        corrected++;
        messages.push({ role: 'assistant', content: r.content });
        messages.push({ role: 'user', content: `(Server check, not from the user: ${chk.problems.join('; ')}. Rewrite your whole answer so it follows the hard rules; use tools if you need to.)` });
        emit({ t: 'status', text: '🔁 Double-checking opening hours, distance and your earlier no-gos…' });
        continue;
      }
      const text = chk.notes.length ? `${chk.notes.join('\n')}\n\n${fin.text}` : fin.text;
      if (fin.chips.length) emit({ t: 'chips', items: fin.chips });
      emit({ t: 'text', text });
      emit({ t: 'done', ctx: outCtx(), cost: +cost.toFixed(4) });
      await logTurn({ ...trace.base, q: lastUser, tools: log, answer: text, chips: fin.chips, cost: +cost.toFixed(4), ms: Date.now() - started, model: r.model, ...(corrected ? { corrected } : {}), ...(chk.notes.length ? { rule_notes: chk.notes } : {}) });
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
        const name = tc.function.name;
        const t0 = Date.now();
        const entry: (typeof log)[number] = { tool: name, args, ms: 0 };
        log.push(entry);
        used[name] = (used[name] ?? 0) + 1;
        if (CAPS[name] && used[name] > CAPS[name]) {
          entry.error = 'per-answer cap';
          return { tc, out: `Error: tool budget reached (${CAPS[name]} ${name} calls per answer). Do not call ${name} again: answer now with what you have and say plainly what is not available or not checked.` };
        }
        emit({ t: 'status', text: STATUS[name]?.(args) ?? name });
        try {
          const out = (await withTimeout(run(name, args), name === 'create_document' ? 60_000 : name === 'generate_image' ? 90_000 : TOOL_TIMEOUT_MS, name)).slice(0, 14_000);
          return { tc, out: name === 'analyze_place' && asks.open ? await withOpenCheck(out, String(args.place_id ?? '')) : out };
        } catch (e: any) {
          console.warn('tool failed', name, e);
          entry.error = String(e?.message ?? e).slice(0, 200);
          // A timed-out analysis must not turn into "it's open": give the hours check we do have.
          const oc = name === 'analyze_place' && asks.open && args.place_id ? (await hoursOf(String(args.place_id)), checkOpen(String(args.place_id))) : null;
          return { tc, out: `Error: ${String(e?.message ?? e).slice(0, 300)}. This was NOT checked: tell the user, don't guess.${oc ? ` Opening hours check (server, from Google hours): ${oc.status}: ${oc.why}.` : ''}` };
        } finally {
          entry.ms = Date.now() - t0;
        }
      }),
    );
    for (const { tc, out } of results) messages.push({ role: 'tool', tool_call_id: tc.id, content: out });
  }
  emit({ t: 'text', text: 'I hit my step limit for this request — ask me to continue and I will pick up from here.' });
  emit({ t: 'done', ctx: outCtx(), cost: +cost.toFixed(4) });
  await logTurn({ ...trace.base, q: lastUser, tools: log, answer: '(step limit)', cost: +cost.toFixed(4), ms: Date.now() - started });
}

/* ------------------------------------------------------ specialist: writer */

type DocPlaceIn = { place_id?: string; name?: string; note?: string; price_min?: number; price_max?: number; currency?: string; price?: string; diet?: string; distance?: string; time?: string; maps_url?: string; image?: string };
type DocSectionIn = { heading?: string; body?: string; image?: string; places?: DocPlaceIn[] };
export type DocInput = { kind: 'guide' | 'slides'; title: string; lang?: string; brief?: string; sections?: DocSectionIn[]; facts?: string; images?: { url: string; caption?: string }[] };

const SYM: Record<string, string> = { THB: '฿', EUR: '€', USD: '$', GBP: '£', JPY: '¥', CNY: '¥', VND: '₫', KRW: '₩', INR: '₹', PHP: '₱', LAK: '₭', KHR: '៛', MYR: 'RM ', IDR: 'Rp ', SGD: 'S$' };
const str = (v: unknown, max = 200) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : typeof v === 'string' && /^\d+(\.\d+)?$/.test(v.trim()) ? +v : undefined);
const amount = (n: number, eur: boolean) => (eur && n < 10 ? n.toFixed(2).replace(/\.00$/, '') : Math.round(n).toLocaleString('en-US'));
const range = (lo: number, hi: number, sym: string, eur: boolean) => (Math.abs(hi - lo) < (eur ? 0.05 : 0.5) ? `${sym}${amount(lo, eur)}` : `${sym}${amount(lo, eur)}–${amount(hi, eur)}`);

/** Per-person price chips: local currency + EUR computed here (never by a model). */
async function priceChips(lo: number | undefined, hi: number | undefined, currency: string | undefined) {
  if (lo == null) lo = hi;
  if (hi == null) hi = lo;
  if (lo == null || hi == null) return {};
  if (hi < lo) [lo, hi] = [hi, lo];
  const cur = (currency ?? '').toUpperCase();
  if (!/^[A-Z]{3}$/.test(cur)) return {};
  const priceLocal = cur === 'EUR' ? undefined : range(lo, hi, SYM[cur] ?? `${cur} `, false);
  try {
    return { priceLocal, priceEur: cur === 'EUR' ? range(lo, hi, '€', true) : range(await convert(lo, cur, 'EUR'), await convert(hi, cur, 'EUR'), '€', true) };
  } catch {
    return { priceLocal }; // unknown currency or rates down: local price only
  }
}

const directions = (name: string, id: string) => `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(name)}&destination_place_id=${encodeURIComponent(id)}`;

/**
 * Guide / slides built by the server from the orchestrator's sections and places (~1-5 s): every place given becomes a card,
 * filled in from cached analyses / Google cards (rating, photo, price, directions). The model only writes a short subtitle + intro.
 * Free-text facts without sections fall back to the full writer model (slow).
 */
export async function writeDocument(a: DocInput): Promise<{ id: string; cost: number; places: number }> {
  const sectionsIn = (Array.isArray(a.sections) ? a.sections : []).filter((s) => s && (str(s.heading) || str(s.body) || s.places?.length));
  if (!sectionsIn.length) return writeDocumentFromFacts({ ...a, brief: a.brief ?? '', facts: a.facts ?? '' });
  const images = (a.images ?? []).filter((i) => safeImage(i.url));
  // What we already know about each place (local cache reads, no network).
  const ids = [...new Set(sectionsIn.flatMap((s) => s.places ?? []).map((p) => str(p?.place_id, 300)).filter(Boolean) as string[])];
  const known = new Map(
    await Promise.all(ids.map(async (id) => [id, { an: (await peek<Analysis>('analysis3', id))?.v, d: (await peek<PlaceDetails>('details2', id))?.v }] as const)),
  );
  const introP = docIntro(a, sectionsIn);

  const place = async (p: DocPlaceIn): Promise<DocPlace> => {
    const id = str(p.place_id, 300);
    const { an, d } = (id && known.get(id)) || {};
    const name = str(p.name, 120) ?? an?.name ?? d?.name ?? 'Place';
    let lo = num(p.price_min);
    let hi = num(p.price_max);
    let cur = str(p.currency, 3);
    // No price given: the deep check's cost per person (local currency) when we have it.
    if (lo == null && hi == null && an && !an.missing?.some((m) => m.startsWith('AI')) && an.cost.typical) [lo, hi, cur] = [an.cost.low || an.cost.typical, an.cost.high || an.cost.typical, an.currency];
    const chips = await priceChips(lo, hi, cur);
    const rating = num(an?.google?.rating ?? d?.rating ?? undefined);
    const reviews = an?.google?.reviews ?? d?.reviews ?? 0;
    const stars = rating ? `★ ${rating.toFixed(1)}${reviews ? ` (${reviews.toLocaleString('en-US')})` : ''}` : undefined;
    const band = an?.google?.price ?? d?.price;
    return {
      name,
      mapsUrl: /^https:\/\//.test(p.maps_url ?? '') ? p.maps_url : id ? directions(name, id) : undefined,
      price: chips.priceLocal || chips.priceEur ? undefined : (str(p.price, 60) ?? (band ? `${band} (Google range)` : undefined)),
      ...chips,
      diet: str(p.diet, 40),
      note: [stars, str(p.note, 240)].filter(Boolean).join(' · ') || undefined,
      image: safeImage(str(p.image, 2000)) ?? safeImage(an?.photos.place[0]) ?? safeImage(d?.photos[0]) ?? safeImage(an?.photos.visitors[0]),
      distance: str(p.distance, 30),
      time: str(p.time, 40),
    };
  };
  const spare = images.slice(1);
  const sections: DocSection[] = await Promise.all(
    sectionsIn.map(async (s) => {
      const image = safeImage(str(s.image, 2000));
      const extra = !image && !s.places?.length ? spare.shift() : undefined;
      return {
        heading: str(s.heading, 160) ?? '',
        body: str(s.body, 1500) ?? '',
        image: image ?? extra?.url,
        imageCaption: extra?.caption,
        places: await Promise.all((s.places ?? []).filter(Boolean).map(place)),
      };
    }),
  );
  const intro = await introP;
  if (intro.body) sections.unshift({ heading: intro.heading ?? '', body: intro.body, places: [] });
  const firstPlaceImage = sections.flatMap((s) => [s.image, ...(s.places ?? []).map((p) => p.image)]).find(Boolean);
  const doc = await saveDoc({ kind: a.kind, title: a.title, subtitle: intro.subtitle, lang: (str(a.lang, 5) ?? intro.lang)?.toLowerCase(), cover: safeImage(images[0]?.url) ?? firstPlaceImage, sections });
  return { id: doc.id, cost: intro.cost, places: sections.reduce((n, s) => n + (s.places?.length ?? 0), 0) };
}

/** The only model call of a structured document: subtitle + a 2-3 sentence intro, tight token cap, 6 s max.
 * On the fast flash-lite model (the analyst role): the writer model took 3-8+ s for these 300 tokens. */
async function docIntro(a: DocInput, sections: DocSectionIn[]): Promise<{ subtitle?: string; heading?: string; body?: string; lang?: string; cost: number }> {
  const outline = sections.map((s) => `- ${s.heading ?? ''}: ${(s.places ?? []).map((p) => [p?.name, p?.note].filter(Boolean).join(' — ')).join('; ')}`).join('\n').slice(0, 3000);
  const r = await within(
    chatJson<any>({
      ...modelFor('analyst'),
      task: 'writer-intro',
      maxTokens: 350,
      timeoutMs: 6_000,
      messages: [
        { role: 'system', content: `You write the opening of a ${a.kind === 'slides' ? 'slide deck' : 'printable food guide'}. Use ONLY the outline: never add places, prices, hours or facts. Language: ${a.lang ? `ISO ${a.lang}` : 'the language of the title'}. No HTML. ${UNTRUSTED_RULE}\nReturn JSON {"lang": ISO 639-1, "subtitle": string (max 16 words), "intro_heading": string (2-4 words), "intro": string (2-3 sentences, max 60 words, Markdown allowed)}.` },
        { role: 'user', content: `Title: ${a.title}\nBrief: ${a.brief ?? ''}\nOutline:\n${untrusted('outline', outline)}` },
      ],
    }),
    6_000,
    null,
  );
  if (!r) return { cost: 0 };
  return { subtitle: str(r.data.subtitle, 200), heading: str(r.data.intro_heading, 60), body: str(r.data.intro, 600), lang: str(r.data.lang, 5), cost: r.cost };
}

/** Legacy path: free-text facts → the writer model lays out the whole document (50-90 s). */
async function writeDocumentFromFacts(a: { kind: 'guide' | 'slides'; title: string; brief: string; facts: string; images?: { url: string; caption?: string }[] }) {
  const images = (a.images ?? []).filter((i) => safeImage(i.url));
  const { data, cost } = await chatJson<any>({
    ...modelFor('writer'),
    task: 'writer',
    maxTokens: 8000,
    timeoutMs: 150_000,
    messages: [
      {
        role: 'system',
        content: `You are a travel-magazine editor producing a ${a.kind === 'slides' ? 'slide deck (one section = one slide: short heading, 3-5 punchy bullets)' : 'printable, magazine-style guide: one short intro section, then sections of place cards (one card per place), optionally one closing tips section'}.
Use ONLY the facts given; never invent places, prices, distances or hours. Include EVERY place in the facts as a card. Write in the language of the brief/title. Markdown allowed in "body": **bold**, *italic*, bullet lists, [links](https://...). No HTML.
Be concise: section body max 50 words (max 3 bullets); don't repeat in the body what the place cards already say. Card "note": one sentence, max 20 words (what to order / why go).
Every place card MUST have a price per person: "priceMin"/"priceMax" as plain numbers in the LOCAL currency from the facts (same number twice if single price; convert from the home currency only if that is all the facts give), and "currency" as its ISO code (e.g. "THB"). The euro price is computed by the server, don't write it. Only if the facts have no price at all: numbers null and "price" a short text like "Price not checked".
"diet": short badge text if the facts say it — e.g. "Contains pork", "Pork-free", "Halal", "Veggie options" (in the document language) — else null. Flag any pork/lard risk.
"distance" (e.g. "650 m") and "time" (e.g. "8 min walk", "5 min by car"): only when the facts give them, else null.
Available images (use each at most once: as a place card "image" for that place's own photo, as a section "image", or as "cover" — pick the most appetising for the cover): ${JSON.stringify(images)}
Return JSON {"lang": string (ISO 639-1), "subtitle": string (max 18 words), "cover": string|null, "sections": [{"heading": string, "body": string, "image": string|null, "imageCaption": string|null, "places": [{"name": string, "mapsUrl": string|null, "priceMin": number|null, "priceMax": number|null, "currency": string|null, "price": string|null, "diet": string|null, "note": string|null, "image": string|null, "distance": string|null, "time": string|null}]}]}`,
      },
      { role: 'user', content: `Title: ${a.title}\nBrief: ${a.brief}\nFacts:\n${a.facts}` },
    ],
  });
  const place = async (p: any): Promise<DocPlace> => ({
    name: String(p.name ?? ''),
    mapsUrl: /^https:\/\//.test(p.mapsUrl ?? '') ? p.mapsUrl : undefined,
    ...(await priceChips(num(p.priceMin), num(p.priceMax), str(p.currency, 3))),
    diet: str(p.diet, 40),
    note: str(p.note, 240),
    image: safeImage(str(p.image, 2000)),
    distance: str(p.distance, 30),
    time: str(p.time, 40),
  });
  const sections: DocSection[] = await Promise.all(
    (data.sections ?? []).map(async (s: any) => {
      const places = Array.isArray(s.places) ? await Promise.all(s.places.map(place)) : [];
      return { heading: String(s.heading ?? ''), body: String(s.body ?? ''), image: safeImage(s.image ?? undefined), imageCaption: s.imageCaption ?? undefined, places: places.map((p, i) => (p.priceLocal || p.priceEur ? p : { ...p, price: str(s.places[i]?.price, 60) })) };
    }),
  );
  const firstPlaceImage = sections.flatMap((s) => [s.image, ...(s.places ?? []).map((p) => p.image)]).find(Boolean);
  const doc = await saveDoc({ kind: a.kind, title: a.title, subtitle: str(data.subtitle, 200), lang: str(data.lang, 5)?.toLowerCase(), cover: safeImage(data.cover ?? undefined) ?? firstPlaceImage, sections });
  return { id: doc.id, cost, places: sections.reduce((n, s) => n + (s.places?.length ?? 0), 0) };
}
