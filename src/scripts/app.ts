/**
 * The whole client: one page, four tabs (Explore, Map, Ask AI, Saved) plus sheets (filters, preferences, place
 * details, converter, location, health and scam tips, the "show the cook" card).
 *
 * State lives in localStorage under bocado:* (store below, with size caps so it never fills up). Explore searches
 * /api/search and ranks and filters locally; "AI check" calls /api/analyze; the chat streams NDJSON from /api/chat and
 * reconnects to the same server job after the phone sleeps or the page reloads (see answer()). The map is Leaflet
 * with OpenStreetMap tiles, loaded only when the Map tab opens. No framework: plain DOM and template strings.
 */
import { md, esc } from '../lib/md';
import { hideFollowups, splitFollowups } from '../lib/followups';
import { countryAt, countryByCode } from '../lib/countries';
import { mealNow, mealFit, type MealNow } from '../lib/meals';
import { tipsFor } from '../lib/scams';
import { ALLERGENS, DIET_STYLES, SPICES, TAG_LABEL, conflictsFor, normalizeProfile, hasProfile, severeOnes, type Allergies, type Spice, type Severity, type AllergenKey } from '../lib/dishes';
import { CARD, CARD_LANGS, ASK, ALLERGEN_PHRASES, SEVERITY_LINE, DIET_PHRASES, SPICE_PHRASES, fill, type CardLang } from '../lib/phrases';
import { healthFor, SICK_NOW, SEE_DOCTOR, AQI_TIPS, indoorGuess } from '../lib/health';

/* ======================================================================= types */

type Travel = 'walk' | 'drive' | 'both';
type Prefs = { diet: string[]; notes: string; homeCurrency: string; partySize: number; chinese: boolean; travel?: Travel; allergies?: Allergies; spice?: Spice };
type Loc = { lat: number; lon: number; label: string; cc?: string; gps?: boolean };
type Place = {
  id: string; name: string; rating: number | null; reviews: number; score: number; type: string; types?: string[]; address: string;
  lat: number; lon: number; distanceM: number | null; price: string | null; priceMin: number | null; priceMax: number | null;
  openState: string; openNow: boolean | null; thumbnail: string | null; mapsUrl: string; badges: string[];
  hours?: Record<string, string> | null; cuisine?: string | null; website?: string | null;
  localScore?: number; localWhy?: string[];
  listTrust?: { level: 'solid' | 'ok' | 'low' | 'unknown'; why: string };
};
/** Server trustSignals(): 0-100 score + flags from the histogram and newest reviews. */
type FullTrust = { score: number; flags: string[]; fiveStarShare?: number | null; oneStarShare?: number | null; newAccountShare?: number | null; recentBurst?: boolean; ratings?: number; recentAvg?: number | null; recentN?: number; reddit?: { mentions: number; positive: number; negative: number; delta: number } };
type Priced = { name: string; price: number | null };
type Closure = { status: 'open' | 'maybe-closed' | 'closed' | 'moved' | 'unknown'; reasons: string[]; lastReviewDate?: string; evidence: { quote: string; date: string }[] };
type Scam = { level: 'none' | 'some' | 'many'; count: number; total: number; kinds: string[]; quotes: { text: string; date: string; rating: number }[] };
type Hygiene = Scam & { positives: { label: string; count: number }[] };
type Analysis = {
  placeId: string; name: string; currency: string; verdict: string; headline: string;
  cost: { low: number; typical: number; high: number; includesExtras: boolean; extrasNote: string; typicalOrder: Priced[] };
  reportedSpend: { distribution: { price: string; percentage: number }[]; fromReviews: string[] };
  diet: { fits: string; note: string; safe: Priced[]; avoid: string[]; warnings?: string[] };
  match: { score: number; note: string; items: Priced[] };
  mustOrder: (Priced & { why: string })[];
  trust: FullTrust & { note: string };
  redFlags: string[]; goodToKnow: string[];
  closure?: Closure; scam?: Scam; hygiene?: Hygiene;
  chinese: { summary: string; mentions: number; dishes: string[]; warnings: string[] } | null;
  reddit?: { summary: string; mentions: number; positive: number; negative: number; dishes: string[]; warnings: string[]; threads: { title: string; sub: string; url: string; score: number; date: string; stance: string }[] } | null;
  photos: { visitors: string[]; place: string[] };
  menu: { currency: string; items: { name: string; price: number | null; tags: string[]; likely?: string[] }[]; priceNotes: string; source: string };
  costUsd: number;
  priceLevel?: { ratio: number; matched: number; label: string; examples: { name: string; price: number; typical: number }[] } | null;
};
type Profile = {
  id: string; name: string; address: string; rating: number | null; reviews: number; price: string | null;
  priceDistribution: { price: string; percentage: number }[]; histogram: { stars: number; amount: number }[];
  menuImages: string[]; photos: string[]; hours: Record<string, string> | null; website: string | null; phone: string | null;
  openState: string; type: string; highlights: string[]; snippets: string[];
  busy: { now: string | null; spend: string | null; today: { time: string; score: number }[] } | null;
  mapsUrl: string; directionsUrl: string;
  reviewList?: { rating: number; date: string; text: string; reviewerReviews: number; localGuide: boolean; pricePerPerson?: string; meal?: string; photos: string[] }[];
};
type SortKey = 'smart' | 'near' | 'reviews' | 'rating' | 'cheap' | 'ai' | 'trust' | 'closes' | 'local' | 'mix';
type MixKey = 'rating' | 'popular' | 'near' | 'cheap' | 'ai' | 'local';
type Filters = {
  sort: SortKey; sortDir: 'asc' | 'desc' | null; then: SortKey | 'none'; mix: Record<MixKey, number>;
  distMode: 'any' | 'walk' | 'km'; walkMin: number; meters: number;
  minRev: number; maxRev: number | null; minRating: number; maxPrice: number | null;
  open: 'any' | 'now' | 'early' | 'late' | 'at'; openDay: string; openTime: string;
  cuisines: string[]; local: boolean; chains: boolean; gems: boolean; dietHide: boolean;
};
type FileMeta = { kind: 'image' | 'pdf'; name: string; thumb?: string };
type Turn = { role: 'user' | 'assistant'; content: string; ctx?: string; extras?: string; files?: FileMeta[]; chips?: string[]; vote?: 'up' | 'down'; note?: string };
type Pending = FileMeta & { data: string };

/* ======================================================================= consts */

const DIETS: [string, string][] = [
  ['no-pork', '🐷 No pork'], ['halal', '☪️ Halal'], ['vegetarian', '🥬 Vegetarian'], ['vegan', '🌱 Vegan'], ['jay', '🟡 Jay (เจ)'], ['no-alcohol', '🚫🍺 No alcohol'],
  ['no-beef', '🐄 No beef'], ['no-seafood', '🦐 No seafood'],
]; // nut-allergy / gluten-free / not-spicy moved to allergies + spice (normalizeProfile migrates them)
const TAG_FOR_DIET: Record<string, string[]> = {
  'no-pork': ['pork'], halal: ['pork', 'alcohol'], jay: ['pork', 'beef', 'chicken', 'seafood', 'dairy', 'egg'], vegetarian: ['pork', 'beef', 'chicken', 'seafood'], vegan: ['pork', 'beef', 'chicken', 'seafood', 'dairy', 'egg'],
  'no-alcohol': ['alcohol'], 'no-beef': ['beef'], 'no-seafood': ['seafood'], 'gluten-free': ['gluten'], 'nut-allergy': ['nuts'], 'not-spicy': ['spicy'],
};
const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const CHAINS = /\b(starbucks|mcdonald|kfc|burger king|subway|7-?eleven|family ?mart|lawson|domino|pizza hut|the pizza company|swensen|dunkin|krispy kreme|tim hortons|texas chicken|jollibee|lotteria|cafe amazon|café amazon|black canyon|highlands coffee|phuc long|phúc long|trung nguyen|the coffee house|katinat|mk restaurant|mk gold|s&p|after you|bonchon|sizzler|fuji restaurant|yayoi|shabushi|bar b q plaza|sukishi|chester|daddy dough|auntie anne|baskin|dairy queen|costa coffee|tom n toms|gong cha|chatime|koi th|cha tra mue|chatramue)\b/i;
const WALK_M_PER_MIN = 80; // ~4.8 km/h
const DETOUR = 1.3; // straight line → street distance

const DEFAULT_FILTERS: Filters = {
  sort: 'smart', sortDir: null, then: 'none', mix: { rating: 4, popular: 3, near: 3, cheap: 2, ai: 2, local: 1 }, distMode: 'any', walkMin: 15, meters: 1500, minRev: 50, maxRev: null, minRating: 4.0, maxPrice: null,
  open: 'any', openDay: '', openTime: '19:30', cuisines: [], local: false, chains: false, gems: false, dietHide: true,
};

/* ======================================================================= state */

const store = {
  get<T>(k: string, d: T): T {
    try {
      const v = localStorage.getItem(`bocado:${k}`);
      return v ? (JSON.parse(v) as T) : d;
    } catch {
      return d;
    }
  },
  /** Never throws. On a full quota: trim the big caches (freeSpace), then retry once, with `again()` if given. */
  set(k: string, v: unknown, again?: () => unknown) {
    for (let i = 0; i < 2; i++) {
      try {
        localStorage.setItem(`bocado:${k}`, JSON.stringify(i && again ? again() : v));
        return;
      } catch (e) {
        if (i || !isQuota(e)) return; // private mode / still full
        freeSpace(k);
      }
    }
  },
};
const isQuota = (e: unknown) => e instanceof DOMException && (e.name === 'QuotaExceededError' || e.name === 'NS_ERROR_DOM_QUOTA_REACHED');
/* localStorage caps (the phone gives ~5 MB to everything): chats, chat places and analyses are trimmed when saved.
   After a quota error `tight` halves them for the rest of the session. */
let tight = false;
const CAP = { chats: () => (tight ? 15 : 30), archivedBytes: 8_000, archived: () => (tight ? 0 : 20), analyses: () => (tight ? 60 : 150), chatPlaces: () => (tight ? 20 : 60) };
/** Newest 30 open chats, the open/pending ones, and archived chats only while they are small. */
function capConvs(list: Conv[]) {
  const s = [...list].sort((a, b) => b.updated - a.updated);
  const keep = new Set(s.filter((c) => !c.archived).slice(0, CAP.chats()).map((c) => c.id));
  s.forEach((c) => (c.id === convId || c.pending) && keep.add(c.id));
  s.filter((c) => c.archived && !keep.has(c.id) && JSON.stringify(c).length < CAP.archivedBytes).slice(0, CAP.archived()).forEach((c) => keep.add(c.id));
  return s.filter((c) => keep.has(c.id));
}
/** Analyses as an LRU: insertion order is recency (putAnalysis moves a key to the end). */
function trimAnalyses() {
  const e = Object.entries(analyses);
  if (e.length > CAP.analyses()) analyses = Object.fromEntries(e.slice(-CAP.analyses()));
  return analyses;
}
function putAnalysis(id: string, a: Analysis) {
  delete analyses[id];
  analyses[id] = a;
  store.set('analyses', trimAnalyses(), trimAnalyses);
}
/** Chat places: those a kept chat still shows (data-id in its answer cards) plus the newest few. */
function trimChatPlaces(): [string, Place][] {
  const used = new Set<string>();
  for (const c of convs) for (const t of c.turns) for (const m of t.extras?.matchAll(/data-id="([^"]+)"/g) ?? []) used.add(m[1]);
  const all = [...chatPlaces];
  const keep = all.filter(([id], i) => used.has(id) || i >= all.length - CAP.chatPlaces()).slice(-250);
  if (keep.length < all.length) { chatPlaces.clear(); keep.forEach(([id, p]) => chatPlaces.set(id, p)); }
  return keep;
}
/** Quota hit while saving `skip`: tighten the caps and rewrite the other big keys smaller. */
function freeSpace(skip: string) {
  tight = true;
  const w = (k: string, v: () => unknown) => { if (k !== skip) try { localStorage.setItem(`bocado:${k}`, JSON.stringify(v())); } catch { /* still full */ } };
  try {
    w('lastPlaces', () => places.slice(0, 20));
    w('analyses', trimAnalyses);
    w('chatPlaces', trimChatPlaces);
    w('chats', () => (convs = capConvs(convs)));
  } catch { /* early boot: state not there yet */ }
}

let prefs: Prefs = store.get('prefs', { diet: ['no-pork'], notes: '', homeCurrency: 'EUR', partySize: 2, chinese: true });
{ const n = normalizeProfile(prefs); prefs = { ...prefs, diet: n.diet, allergies: n.allergies, spice: n.spice }; } // old diet strings keep their meaning
let key: string = store.get('key', '');
let loc: Loc | null = store.get('loc', null);
let saved: Record<string, Place> = store.get('saved', {});
let analyses: Record<string, Analysis> = store.get('analyses', {});
/** Full trust scores seen on place pages (signals), so list rows can show them instead of the cheap list guess. */
let trustCache: Record<string, FullTrust> = store.get('trustCache', {});
/* Conversations live on this phone: [{id, title, turns, archived…}]; the old single chat becomes the first one. */
type Conv = { id: string; title: string; created: number; updated: number; archived?: boolean; titled?: boolean; turns: Turn[]; pending?: string /* server job of an answer still running */ };
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
let convs: Conv[] = store.get<Conv[]>('chats', []);
{
  const legacy = store.get<Turn[]>('chat', []);
  if (!convs.length && legacy.length) {
    convs = [{ id: newId(), title: legacy.find((t) => t.role === 'user')?.content.slice(0, 48) ?? 'Chat', created: Date.now(), updated: Date.now(), turns: legacy }];
    store.set('chats', convs);
    store.set('chatId', convs[0].id);
    // drop the old copy only once the new one is really stored (quota/private mode must not lose the chat)
    try { if (localStorage.getItem('bocado:chats')) localStorage.removeItem('bocado:chat'); } catch { /* ignore */ }
  }
}
let convId: string = store.get('chatId', convs.find((c) => !c.archived)?.id ?? '');
if (convId && !convs.some((c) => c.id === convId)) convId = '';
let chatHistory: Turn[] = convs.find((c) => c.id === convId)?.turns ?? [];
let fx: Record<string, number> = store.get('fx', {});
let filters: Filters = { ...DEFAULT_FILTERS, ...store.get<Partial<Filters>>('filters', {}) };
filters.mix = { ...DEFAULT_FILTERS.mix, ...filters.mix };
let places: Place[] = store.get('lastPlaces', []);
/** "Local now" mode: rank by where locals eat at this hour (localScore + mealtime + open now). */
let localNow: boolean = store.get('localNow', false);
let lastQuery: string = store.get('lastQuery', '');
let searchCenter: { lat: number; lon: number } | null = null;
let view = 'explore';
let currentPlace: Place | null = null;

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const ICON = {
  heart: '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20s-7-4.4-7-10a4 4 0 0 1 7-2.6A4 4 0 0 1 19 10c0 5.6-7 10-7 10Z"/></svg>',
  sliders: '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4 6h10M18 6h2M4 12h4M12 12h8M4 18h12"/><circle cx="16" cy="6" r="2"/><circle cx="10" cy="12" r="2"/><circle cx="18" cy="18" r="2"/></svg>',
  nav: '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m3 11 18-8-8 18-2-8-8-2Z"/></svg>',
  spark: '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linejoin="round"><path d="M12 3l1.8 4.6L18 9l-4.2 1.4L12 15l-1.8-4.6L6 9l4.2-1.4z"/><path d="M19 15l.9 2.1L22 18l-2.1.9L19 21l-.9-2.1L16 18l2.1-.9z"/></svg>',
  phone: '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 4h4l2 5-2.5 1.5a11 11 0 0 0 5 5L15 13l5 2v4a2 2 0 0 1-2 2A16 16 0 0 1 3 6a2 2 0 0 1 2-2"/></svg>',
  globe: '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/></svg>',
  share: '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="m8.6 13.5 6.8 4M15.4 6.5l-6.8 4"/></svg>',
  pin: '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 21s-7-6.1-7-11.5a7 7 0 0 1 14 0C19 14.9 12 21 12 21Z"/><circle cx="12" cy="9.5" r="2.5"/></svg>',
  walk: '🚶',
  car: '🚕',
  sort: '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 4v16M3 16l4 4 4-4M17 20V4M13 8l4-4 4 4"/></svg>',
};

/* ======================================================================= utils */

const localCurrency = () => (loc ? (countryByCode(loc.cc)?.currency ?? countryAt(loc.lat, loc.lon).currency) : 'THB');
function toHome(amount: number, from = localCurrency()) {
  const f = fx[from];
  const t = fx[prefs.homeCurrency];
  return f && t ? (amount / f) * t : null;
}
function money(amount: number | null | undefined, cur: string) {
  if (amount == null || !Number.isFinite(amount)) return '?';
  const big = ['VND', 'KRW', 'JPY', 'IDR', 'KHR', 'LAK'].includes(cur);
  const digits = amount >= 100 || big ? 0 : amount < 10 ? 2 : 1;
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency: cur, currencyDisplay: 'narrowSymbol', maximumFractionDigits: digits, minimumFractionDigits: 0 }).format(amount);
  } catch {
    return `${Math.round(amount)} ${cur}`;
  }
}
function both(amount: number | null | undefined, cur = localCurrency()) {
  if (amount == null) return '';
  const h = toHome(amount, cur);
  return `${money(amount, cur)}${h != null && cur !== prefs.homeCurrency ? ` <span class="price">≈ ${money(h, prefs.homeCurrency)}</span>` : ''}`;
}
function haversine(a: { lat: number; lon: number }, b: { lat: number; lon: number }) {
  const r = Math.PI / 180;
  const x = Math.sin(((b.lat - a.lat) * r) / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(((b.lon - a.lon) * r) / 2) ** 2;
  return Math.round(2 * 6371e3 * Math.asin(Math.sqrt(x)));
}
const distOf = (p: Place) => (loc && p.lat ? haversine(loc, p) : p.distanceM);
const walkMin = (m: number) => Math.max(1, Math.round((m * DETOUR) / WALK_M_PER_MIN));
/** City driving (Grab/taxi): ~22 km/h with a longer street detour, plus ~2 min to get going. */
const driveMin = (m: number) => Math.max(3, Math.round((m * 1.4) / 367) + 2);
const travel = (): Travel => prefs.travel ?? 'walk';
/** Minutes in the user's chosen way of getting around ('both': walk when it's short, else Grab). */
function tripMin(m: number): { min: number; icon: string; mode: 'walk' | 'drive' } {
  const w = walkMin(m);
  if (travel() === 'drive' || (travel() === 'both' && w > 20)) return { min: driveMin(m), icon: ICON.car, mode: 'drive' };
  return { min: w, icon: ICON.walk, mode: 'walk' };
}
function distLabel(m: number | null) {
  if (m == null) return '';
  const t = tripMin(m);
  return t.min <= (t.mode === 'walk' ? 40 : 60) ? `${t.icon} ${t.min} min` : m < 10_000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m / 1000)} km`;
}
const metersLabel = (m: number) => (m < 1000 ? `${m} m` : `${(m / 1000).toFixed(1)} km`);

async function api<T>(path: string, body?: unknown, timeoutMs = 0): Promise<T> {
  let r: Response;
  try {
    r = await fetch(path, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', 'x-app-key': key },
      body: body ? JSON.stringify(body) : undefined,
      signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
    });
  } catch (e: any) {
    if (e?.name === 'TimeoutError' || e?.name === 'AbortError') throw new Error('Google is answering very slowly right now. Try again in a moment.');
    throw new Error('No connection. Check your internet and try again.');
  }
  const j = await r.json().catch(() => ({}));
  if (r.status === 401) {
    renderGate();
    throw new Error('Enter the access code first (top of Explore).');
  }
  if (!r.ok) throw new Error(j.error ?? `Request failed (${r.status})`);
  return j as T;
}

function setStatus(text: string, err = false, spin = false) {
  const s = $('status');
  s.hidden = !text;
  s.className = `status${err ? ' err' : ''}`;
  s.innerHTML = `${spin ? '<span class="spinner"></span> ' : ''}${esc(text)}`;
}

/* ===================================================== opening hours parsing */

function parseClock(s: string, forcePm = false): number | null {
  const m = /(\d{1,2})(?::(\d{2}))?\s*(AM|PM)?/i.exec(s);
  if (!m) return null;
  let h = Number(m[1]) % 12;
  const ap = m[3]?.toUpperCase();
  if (ap === 'PM' || (!ap && forcePm)) h += 12;
  return h * 60 + Number(m[2] ?? 0);
}
/** "7 AM–11 PM", "11 AM–2 PM, 5–10 PM", "Open 24 hours", "Closed" → [[start,end]] minutes (end may pass 1440). */
function rangesFor(hours: Record<string, string> | null | undefined, day: string): [number, number][] {
  const raw = hours?.[day];
  if (!raw) return [];
  const s = raw.replace(/[   ]/g, ' ').trim();
  if (/24 hours/i.test(s)) return [[0, 1440]];
  if (/closed/i.test(s)) return [];
  const out: [number, number][] = [];
  for (const part of s.split(',')) {
    const [a, b] = part.split(/[–-]/).map((x) => x.trim());
    if (!a || !b) continue;
    const end = parseClock(b);
    // "5–10 PM": the start inherits PM when it has no AM/PM of its own.
    const start = parseClock(a, !/AM|PM/i.test(a) && /PM/i.test(b));
    if (start == null || end == null) continue;
    out.push([start, end <= start ? end + 1440 : end]);
  }
  return out;
}
function openAt(p: Place, dayIdx: number, minute: number): boolean | null {
  if (!p.hours) return null;
  if (rangesFor(p.hours, DAYS[dayIdx]).some(([a, b]) => minute >= a && minute < b)) return true;
  if (rangesFor(p.hours, DAYS[(dayIdx + 6) % 7]).some(([, b]) => b > 1440 && minute < b - 1440)) return true;
  return false;
}

/* ============================================================== currencies */

async function loadRates() {
  try {
    const r = await api<{ rates: Record<string, number>; updated: string }>('/api/rates');
    fx = r.rates;
    store.set('fx', fx);
    $('fxUpdated').textContent = `Rates updated ${r.updated}`;
  } catch {
    /* offline: cached rates */
  }
  renderFxChip();
  renderAll();
}
function renderFxChip() {
  const cur = localCurrency();
  const step = cur === 'VND' ? 100000 : ['KRW', 'IDR', 'LAK', 'KHR'].includes(cur) ? 10000 : cur === 'JPY' ? 1000 : 100;
  const h = toHome(step, cur);
  const sym = (c: string) => money(0, c).replace(/[\d.,\s]/g, '') || c;
  // full "₫100,000 ≈ €3.20" on wide screens, compact "₫⇄€" on narrow ones (CSS picks), so the place name has room
  $('fxLabel').innerHTML = h != null && cur !== prefs.homeCurrency
    ? `<span class="fx-long">${esc(`${money(step, cur)} ≈ ${money(h, prefs.homeCurrency)}`)}</span><span class="fx-short">${esc(`${sym(cur)}⇄${sym(prefs.homeCurrency)}`)}</span>`
    : esc(prefs.homeCurrency);
}
function fxDialog() {
  let a = localCurrency();
  let b = prefs.homeCurrency;
  const upd = (from: 'A' | 'B') => {
    const src = Number(($(`fxAmt${from}`) as HTMLInputElement).value.replace(',', '.'));
    const [fc, tc] = from === 'A' ? [a, b] : [b, a];
    const v = Number.isFinite(src) && fx[fc] && fx[tc] ? (src / fx[fc]) * fx[tc] : NaN;
    ($(`fxAmt${from === 'A' ? 'B' : 'A'}`) as HTMLInputElement).value = Number.isFinite(v) ? String(+v.toFixed(v < 10 ? 2 : 0)) : '';
  };
  const table = () => {
    const steps = a === 'VND' ? [10000, 25000, 50000, 100000, 200000, 500000] : ['EUR', 'USD', 'GBP'].includes(a) ? [1, 5, 10, 20, 50, 100] : [20, 50, 100, 200, 500, 1000];
    $('fxTable').innerHTML = steps.map((s) => `<span>${money(s, a)}</span><span>${money(fx[a] && fx[b] ? (s / fx[a]) * fx[b] : NaN, b)}</span>`).join('');
  };
  const paint = () => {
    $('fxA').textContent = a;
    $('fxB').textContent = b;
    upd('A');
    table();
  };
  $('fxAmtA').oninput = () => upd('A');
  $('fxAmtB').oninput = () => upd('B');
  $('fxSwap').onclick = () => {
    [a, b] = [b, a];
    paint();
  };
  paint();
  openDialog('fxDlg');
}

/* ================================================================ location */

function setLoc(l: Loc) {
  loc = l;
  store.set('loc', l);
  $('locLabel').textContent = l.label;
  renderFxChip();
  renderGate();
  loadAir();
  dropFarResults();
}
/** Results from another city (user flew / GPS moved far): clear them instead of listing places 10 000 km away.
    The query stays in the box; nothing is searched until the user asks. */
let movedNote = false;
function dropFarResults() {
  if (!loc) return;
  const near = Math.min(...places.filter((p) => p.lat).map((p) => haversine(loc!, p)));
  if (places.length && Number.isFinite(near) && near > 30_000) {
    places = [];
    searchCenter = null;
    store.set('lastPlaces', []);
    movedNote = true;
    $('searchArea').hidden = true;
    map?.setView([loc.lat, loc.lon], 15);
    renderAll();
  }
  if (movedNote) { if (lastQuery) offerSearchHere(); else setStatus(`You moved: search again for places near ${loc.label}`); }
}
/** After a location change: never re-run the last search by itself (it looked like the app relaunching); offer it as one tap. */
function offerSearchHere() {
  if (!lastQuery || !loc) return;
  const s = $('status');
  s.hidden = false;
  s.className = 'status';
  s.innerHTML = `${movedNote ? 'You moved. ' : ''}<button type="button" class="search-here" id="searchHere">Search “${esc(lastQuery)}” near ${esc(loc.label)}</button>`;
  $('searchHere').onclick = () => search(lastQuery);
}
const nominatim = (path: string) => fetch(`https://nominatim.openstreetmap.org/${path}${path.includes('?') ? '&' : '?'}accept-language=en`).then((r) => r.json());
function gps(): Promise<boolean> {
  return new Promise((resolve) => {
    if (!navigator.geolocation) return resolve(false);
    navigator.geolocation.getCurrentPosition(
      async (p) => {
        const l: Loc = { lat: p.coords.latitude, lon: p.coords.longitude, label: 'Near me', cc: loc?.cc, gps: true };
        setLoc(l);
        resolve(true);
        try {
          const j: any = await nominatim(`reverse?format=json&zoom=16&lat=${l.lat}&lon=${l.lon}`);
          const a = j.address ?? {};
          const area = a.suburb || a.neighbourhood || a.quarter || a.city_district;
          const city = a.city || a.town || a.village;
          setLoc({ ...l, cc: a.country_code ?? l.cc, label: [area, city].filter(Boolean).join(', ') || 'Near me' });
        } catch {
          /* keep "Near me" */
        }
      },
      () => resolve(false),
      { enableHighAccuracy: true, timeout: 10_000, maximumAge: 300_000 },
    );
  });
}
// On every open / return to the app: if location is already granted, refresh it silently.
// Never prompts, and leaves a place the user picked by hand (hotel, city) alone.
let lastAutoGps = 0;
async function autoGps() {
  if (!key || (loc && !loc.gps) || Date.now() - lastAutoGps < 120_000) return;
  try {
    const st = await navigator.permissions?.query({ name: 'geolocation' as PermissionName });
    if (st?.state !== 'granted') return;
  } catch {
    return;
  }
  lastAutoGps = Date.now();
  gps();
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) autoGps();
});
let locTimer: number | undefined;
function searchLocationDebounced() {
  clearTimeout(locTimer);
  locTimer = window.setTimeout(async () => {
    const q = ($('locQ') as HTMLInputElement).value.trim();
    if (q.length < 3) return;
    const j: any[] = await nominatim(`search?format=json&addressdetails=1&limit=6&q=${encodeURIComponent(q)}`).catch(() => []);
    $('locResults').innerHTML = '';
    for (const x of j) {
      const li = document.createElement('li');
      const b = document.createElement('button');
      b.type = 'button';
      const parts = String(x.display_name).split(',');
      b.innerHTML = `${esc(parts[0])}<small>${esc(parts.slice(1, 4).join(',').trim())}</small>`;
      b.onclick = () => {
        setLoc({ lat: +x.lat, lon: +x.lon, cc: x.address?.country_code, label: parts.slice(0, 2).join(',').trim() });
        closeDialog('locDlg');
        offerSearchHere();
      };
      li.append(b);
      $('locResults').append(li);
    }
  }, 350);
}

/* ============================================================== dialogs + back */

// Every open sheet pushes a history entry so Android's back button closes it instead of leaving the app.
const openStack: string[] = [];
function openDialog(id: string) {
  const d = $<HTMLDialogElement>(id);
  if (d.open) return;
  d.showModal();
  openStack.push(id);
  history.pushState({ dlg: id }, '');
}
function closeDialog(id: string) {
  const d = $<HTMLDialogElement>(id);
  if (d.open) d.close(); // the 'close' listener pops history
}
let poppingFor: string | null = null;
addEventListener('popstate', () => {
  const top = openStack.at(-1);
  if (!top) return;
  poppingFor = top;
  openStack.pop();
  $<HTMLDialogElement>(top).close();
  poppingFor = null;
});
document.querySelectorAll<HTMLDialogElement>('dialog').forEach((d) => {
  d.addEventListener('close', () => {
    if (poppingFor === d.id) return;
    const i = openStack.lastIndexOf(d.id);
    if (i >= 0) {
      openStack.splice(i, 1);
      history.back();
    }
  });
  d.addEventListener('click', (e) => {
    if (e.target === d && d.classList.contains('sheet-dlg')) d.close();
  });
});

/* ================================================================ gate */

function renderGate() {
  const g = $('gate');
  if (!key) {
    g.hidden = false;
    g.innerHTML = `<b>Enter your access code</b><div class="row"><input id="gateKey" type="password" placeholder="Access code" autocomplete="current-password"><button class="primary" id="gateGo">OK</button></div>`;
    const go = async () => {
      const input = $('gateKey') as HTMLInputElement;
      const k = input.value.trim();
      const ok = await fetch('/api/check', { headers: { 'x-app-key': k } }).then((r) => r.ok).catch(() => false);
      if (!ok) {
        input.value = '';
        input.placeholder = 'Wrong code, try again';
        return;
      }
      key = k;
      store.set('key', key);
      renderGate();
      if (!loc) gps();
    };
    $('gateGo').onclick = go;
    $('gateKey').onkeydown = (e) => e.key === 'Enter' && go();
    return;
  }
  if (!loc) {
    g.hidden = false;
    g.innerHTML = `<b>Where are you eating?</b><div class="row"><button class="primary wide" id="gateGps">📍 Use my location</button><button class="ghost" id="gatePick">Pick</button></div>`;
    $('gateGps').onclick = async () => {
      if (!(await gps())) openDialog('locDlg');
    };
    $('gatePick').onclick = () => openDialog('locDlg');
    return;
  }
  g.hidden = true;
}

/* ============================================================ preferences */

function openPrefs() {
  $('dietChecks').innerHTML = DIETS.map(([k, label]) => `<label><input type="checkbox" value="${k}" ${prefs.diet.includes(k) ? 'checked' : ''}> ${label}</label>`).join('');
  ($('pNotes') as HTMLTextAreaElement).value = prefs.notes;
  ($('pHome') as HTMLInputElement).value = prefs.homeCurrency;
  ($('pParty') as HTMLInputElement).value = String(prefs.partySize);
  ($('pChinese') as HTMLInputElement).checked = prefs.chinese;
  document.querySelectorAll<HTMLInputElement>('input[name="pTravel"]').forEach((r) => (r.checked = r.value === travel()));
  paintAllergyForm();
  ($('pKey') as HTMLInputElement).value = key;
  openDialog('prefsDlg');
}
function savePrefs() {
  prefs = {
    diet: [...document.querySelectorAll<HTMLInputElement>('#dietChecks input:checked')].map((i) => i.value),
    notes: ($('pNotes') as HTMLTextAreaElement).value.trim(),
    homeCurrency: (($('pHome') as HTMLInputElement).value.trim().toUpperCase() || 'EUR').slice(0, 3),
    partySize: Math.max(1, Number(($('pParty') as HTMLInputElement).value) || 2),
    chinese: ($('pChinese') as HTMLInputElement).checked,
    travel: (document.querySelector<HTMLInputElement>('input[name="pTravel"]:checked')?.value as Travel) ?? 'walk',
    ...readAllergyForm(),
  };
  key = ($('pKey') as HTMLInputElement).value.trim();
  store.set('prefs', prefs);
  store.set('key', key);
  renderFxChip();
  renderGate();
  renderAll();
}

const SEV_LABEL: [Severity | '', string][] = [['', '–'], ['avoid', 'Avoid'], ['allergy', 'Allergy'], ['severe', 'Severe']];
const SESAME_SVG = '<svg viewBox="0 0 24 24" aria-hidden="true"><g fill="currentColor"><ellipse cx="8" cy="9" rx="2.2" ry="3.4" transform="rotate(-25 8 9)"/><ellipse cx="15.5" cy="8" rx="2.2" ry="3.4" transform="rotate(20 15.5 8)"/><ellipse cx="11.5" cy="16" rx="2.2" ry="3.4" transform="rotate(-5 11.5 16)"/></g></svg>';
const alIcon = (k: AllergenKey) => ALLERGENS.find((a) => a.key === k)?.icon || SESAME_SVG;
function paintAllergyForm() {
  const al = prefs.allergies ?? {};
  $('allergyRows').innerHTML = ALLERGENS.map((a) => `<div class="al-row"><span class="al-name"><span class="al-ic">${alIcon(a.key)}</span>${esc(a.label)}</span><div class="al-seg">${SEV_LABEL.map(([v, l]) => `<label><input type="radio" name="al-${a.key}" value="${v}" ${(al[a.key] ?? '') === v ? 'checked' : ''}><span>${l}</span></label>`).join('')}</div></div>`).join('');
  $('spiceSeg').innerHTML = SPICES.map((x) => `<label><input type="radio" name="pSpice" value="${x.key}" ${(prefs.spice ?? 'hot') === x.key ? 'checked' : ''}><span>${x.key === 'none' ? '🚫🌶️ ' : x.key === 'hot' ? '🌶️🌶️ ' : '🌶️ '}${x.label}</span></label>`).join('');
}
function readAllergyForm(): { allergies: Allergies; spice: Spice } {
  const allergies: Allergies = {};
  for (const a of ALLERGENS) {
    const v = document.querySelector<HTMLInputElement>(`input[name="al-${a.key}"]:checked`)?.value as Severity | '';
    if (v) allergies[a.key] = v;
  }
  return { allergies, spice: (document.querySelector<HTMLInputElement>('input[name="pSpice"]:checked')?.value as Spice) ?? 'hot' };
}

/* ================================================================ filters */

const brandOf = (n: string) => n.toLowerCase().replace(/[^\p{L}\p{N} ]/gu, '').split(/\s+/).slice(0, 2).join(' ');
let chainCounts = new Map<string, number>();
let chainFor: Place[] | null = null;
function isChain(p: Place) {
  if (chainFor !== places) {
    chainCounts = new Map();
    for (const x of places) chainCounts.set(brandOf(x.name), (chainCounts.get(brandOf(x.name)) ?? 0) + 1);
    chainFor = places;
  }
  return CHAINS.test(p.name) || (chainCounts.get(brandOf(p.name)) ?? 0) >= 2;
}

function priceHome(p: Place): number | null {
  const a = analyses[p.id];
  if (a?.cost.typical) return toHome(a.cost.typical, a.currency);
  if (p.priceMin != null) return toHome((p.priceMin + (p.priceMax ?? p.priceMin)) / 2);
  return null;
}
function maxMetersOf(f: Filters): number | null {
  if (f.distMode === 'walk') return Math.round((f.walkMin * WALK_M_PER_MIN) / DETOUR);
  if (f.distMode === 'km') return f.meters;
  return null;
}

function applyFilters(list: Place[], f: Filters = filters): Place[] {
  const now = new Date();
  const nowDay = now.getDay();
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const maxM = maxMetersOf(f);
  let atDay = nowDay;
  let atMin = nowMin;
  if (f.open === 'at') {
    if (f.openDay) atDay = DAYS.indexOf(f.openDay);
    const [h, m] = (f.openTime || '19:30').split(':').map(Number);
    atMin = h * 60 + (m || 0);
  }
  const filtered = list
    .filter((p) => (p.rating ?? 0) >= f.minRating)
    .filter((p) => p.reviews >= f.minRev && (f.maxRev == null || p.reviews <= f.maxRev))
    .filter((p) => maxM == null || (distOf(p) ?? Infinity) <= maxM)
    .filter((p) => {
      if (f.open === 'any') return true;
      if (f.open === 'now') return p.openNow !== false && openAt(p, nowDay, nowMin) !== false;
      if (f.open === 'at') return openAt(p, atDay, atMin) !== false;
      if (!p.hours) return true;
      const r = rangesFor(p.hours, DAYS[nowDay]);
      return f.open === 'early' ? r.some(([a]) => a <= 8 * 60) : r.some(([, b]) => b >= 22 * 60);
    })
    .filter((p) => !f.cuisines.length || f.cuisines.includes(p.cuisine ?? 'Other'))
    .filter((p) => !f.local || p.badges.includes('local') || p.badges.includes('zh'))
    .filter((p) => !f.chains || !isChain(p))
    .filter((p) => !f.gems || ((p.rating ?? 0) >= 4.6 && p.reviews < 400 && p.reviews >= 30))
    .filter((p) => {
      if (f.maxPrice == null) return true;
      const v = priceHome(p);
      return v == null || v <= f.maxPrice;
    })
    .filter((p) => !f.dietHide || analyses[p.id]?.diet.fits !== 'no');
  // Local now re-ranks the default order; an explicit sort the user picked still wins.
  const ranked = localNow && (f.sort === 'smart' || f.sort === 'local') && f.sortDir == null ? sortLocalNow(filtered) : sortPlaces(filtered, f);
  return indoorOn() ? indoorRank(ranked) : ranked;
}

/* ================================================================== sort */

const VERDICT_RANK: Record<string, number> = { 'must-go': 4, good: 3, ok: 2, skip: 0 };
const SORTS: { k: SortKey; icon: string; label: string; hint: string; dir: 'asc' | 'desc'; up: string; down: string }[] = [
  { k: 'smart', icon: '✨', label: 'Best overall', hint: 'Rating weighted by how many reviews back it', dir: 'desc', up: 'Worst first', down: 'Best first' },
  { k: 'mix', icon: '🎛️', label: 'My mix', hint: 'You decide what matters and how much', dir: 'desc', up: 'Worst first', down: 'Best first' },
  { k: 'near', icon: '📍', label: 'Distance', hint: 'Walking distance from you', dir: 'asc', up: 'Nearest first', down: 'Farthest first' },
  { k: 'rating', icon: '⭐', label: 'Rating', hint: 'Google stars', dir: 'desc', up: 'Lowest first', down: 'Highest first' },
  { k: 'reviews', icon: '💬', label: 'Number of reviews', hint: 'How popular / proven it is', dir: 'desc', up: 'Fewest first', down: 'Most first' },
  { k: 'cheap', icon: '💸', label: 'Price per person', hint: 'AI estimate, else Google price range', dir: 'asc', up: 'Cheapest first', down: 'Priciest first' },
  { k: 'ai', icon: '🤖', label: 'AI verdict', hint: 'Must-go → skip (AI-checked places)', dir: 'desc', up: 'Skip first', down: 'Must-go first' },
  { k: 'trust', icon: '🛡️', label: 'Review trust', hint: 'Most trustworthy ratings first (checked score, else a guess from rating vs reviews)', dir: 'desc', up: 'Least trusted first', down: 'Most trustworthy first' },
  { k: 'closes', icon: '🌙', label: 'Closing time today', hint: 'Who stays open longest', dir: 'desc', up: 'Closes earliest', down: 'Closes latest' },
  { k: 'local', icon: '🧭', label: "Locals' favourite", hint: 'Found by Thai/Vietnamese & Chinese searches', dir: 'desc', up: 'Least local first', down: 'Most local first' },
];
const MIX: { k: MixKey; icon: string; label: string }[] = [
  { k: 'rating', icon: '⭐', label: 'Great rating' }, { k: 'popular', icon: '💬', label: 'Lots of reviews' },
  { k: 'near', icon: '📍', label: 'Close to me' }, { k: 'cheap', icon: '💸', label: 'Cheap' },
  { k: 'ai', icon: '🤖', label: 'AI likes it' }, { k: 'local', icon: '🧭', label: 'Locals go there' },
];
const MIX_WORDS = ['Ignore', 'A little', 'Somewhat', 'Matters', 'A lot', 'Most'];

function closesAt(p: Place): number | null {
  const r = rangesFor(p.hours, DAYS[new Date().getDay()]);
  return r.length ? Math.max(...r.map(([, b]) => b)) : p.hours ? -1 : null;
}
function sortValue(p: Place, k: SortKey, ctx: MixCtx): number | null {
  switch (k) {
    case 'smart': return p.score;
    case 'near': return distOf(p);
    case 'rating': return p.rating;
    case 'reviews': return p.reviews;
    case 'cheap': return priceHome(p);
    case 'ai': return analyses[p.id] ? VERDICT_RANK[analyses[p.id].verdict] ?? 1 : null;
    case 'trust': return trustOf(p).value;
    case 'closes': return closesAt(p);
    case 'local': return p.localScore ?? (p.badges.includes('local') ? 50 : 0) + (p.badges.includes('zh') ? 10 : 0);
    case 'mix': return mixScore(p, ctx);
  }
}
type MixCtx = { maxPrice: number; minPrice: number; f: Filters };
/** Each factor is normalised to 0..1, then weighted by the user's sliders. Unknown factors count as neutral (0.5). */
function mixScore(p: Place, { maxPrice, minPrice, f }: MixCtx) {
  const w = f.mix;
  const d = distOf(p);
  const pr = priceHome(p);
  const a = analyses[p.id];
  const parts: [number, number][] = [
    [w.rating, p.rating ? Math.min(1, Math.max(0, (p.rating - 3.8) / 1.2)) : 0],
    [w.popular, Math.min(1, Math.log10(p.reviews + 1) / 4)],
    [w.near, d == null ? 0.5 : 1 - Math.min(1, d / 3000)],
    [w.cheap, pr == null || maxPrice <= minPrice ? 0.5 : 1 - (pr - minPrice) / (maxPrice - minPrice)],
    [w.ai, a ? (VERDICT_RANK[a.verdict] ?? 1) / 4 : 0.5],
    [w.local, p.localScore != null ? p.localScore / 100 : (p.badges.includes('local') ? 0.5 : 0) + (p.badges.includes('zh') ? 0.5 : 0)],
  ];
  const tw = parts.reduce((s, [x]) => s + x, 0) || 1;
  return parts.reduce((s, [x, v]) => s + x * v, 0) / tw;
}
function sortPlaces(list: Place[], f: Filters): Place[] {
  const prices = list.map(priceHome).filter((x): x is number => x != null);
  const ctx: MixCtx = { maxPrice: Math.max(0, ...prices), minPrice: Math.min(Infinity, ...prices), f };
  const def = (k: SortKey) => SORTS.find((s) => s.k === k)!.dir;
  const keys: [SortKey, 'asc' | 'desc'][] = [[f.sort, f.sortDir ?? def(f.sort)]];
  if (f.then !== 'none' && f.then !== f.sort) keys.push([f.then, def(f.then)]);
  keys.push(['smart', 'desc']);
  const cache = new Map<Place, (number | null)[]>();
  const vals = (p: Place) => cache.get(p) ?? (cache.set(p, keys.map(([k]) => sortValue(p, k, ctx))), cache.get(p)!);
  return [...list].sort((a, b) => {
    const va = vals(a);
    const vb = vals(b);
    for (let i = 0; i < keys.length; i++) {
      const x = va[i];
      const y = vb[i];
      if (x === y) continue;
      if (x == null) return 1; // unknowns always last
      if (y == null) return -1;
      return keys[i][1] === 'asc' ? x - y : y - x;
    }
    return 0;
  });
}
const sortLabel = (f: Filters) => {
  const s = SORTS.find((x) => x.k === f.sort)!;
  const dir = f.sortDir ?? s.dir;
  return f.sort === 'smart' && dir === 'desc' ? 'Best' : f.sort === 'mix' ? 'My mix' : dir === s.dir ? s.label : `${s.label} ↑↓`;
};

/* ---- sort sheet ---- */
let sdraft: Filters = structuredClone(DEFAULT_FILTERS);
function paintSort() {
  const keys = $('sKeys');
  keys.innerHTML = '';
  for (const o of SORTS) {
    const on = sdraft.sort === o.k;
    const dir = sdraft.sortDir ?? o.dir;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `sort-opt${on ? ' on' : ''}`;
    b.innerHTML = `<i>${o.icon}</i><span><b>${esc(o.label)}</b><small>${esc(o.hint)}</small></span>${o.k === 'mix' ? '' : `<span class="dir" role="button" aria-label="Flip order">${dir === 'asc' ? '↑ ' : '↓ '}${esc(dir === o.dir ? (o.dir === 'asc' ? o.up : o.down) : o.dir === 'asc' ? o.down : o.up)}</span>`}`;
    b.onclick = (e) => {
      if (on && (e.target as HTMLElement).closest('.dir') && o.k !== 'mix') sdraft.sortDir = (sdraft.sortDir ?? o.dir) === 'asc' ? 'desc' : 'asc';
      else if (!on) { sdraft.sort = o.k; sdraft.sortDir = null; }
      else sdraft.sortDir = sdraft.sortDir == null ? (o.dir === 'asc' ? 'desc' : 'asc') : null;
      if (o.k === 'mix') sdraft.sortDir = null;
      paintSort();
    };
    keys.append(b);
    if (o.k === 'mix') keys.append($('mixSec')); // sliders open right under "My mix"
  }
  $('mixSec').hidden = sdraft.sort !== 'mix';
  const mix = $('sMix');
  if (!mix.children.length) {
    for (const m of MIX) {
      const l = document.createElement('label');
      l.innerHTML = `<i>${m.icon}</i><span>${esc(m.label)}<input type="range" min="0" max="5" step="1" data-k="${m.k}"></span><output></output>`;
      mix.append(l);
    }
  }
  mix.querySelectorAll<HTMLInputElement>('input').forEach((i) => {
    const k = i.dataset.k as MixKey;
    i.value = String(sdraft.mix[k]);
    (i.closest('label')!.querySelector('output') as HTMLElement).textContent = MIX_WORDS[sdraft.mix[k]];
    i.oninput = () => { sdraft.mix[k] = +i.value; paintSortPreview(); (i.closest('label')!.querySelector('output') as HTMLElement).textContent = MIX_WORDS[+i.value]; };
  });
  $('thenSec').hidden = sdraft.sort === 'mix';
  $('sThen').innerHTML = [{ k: 'none', label: 'Best overall' }, ...SORTS.filter((o) => o.k !== sdraft.sort && o.k !== 'mix' && o.k !== 'smart')]
    .map((o) => `<button type="button" data-v="${o.k}" class="${sdraft.then === o.k ? 'on' : ''}">${'icon' in o ? `${o.icon} ` : ''}${esc(o.label)}</button>`).join('');
  $('sThen').querySelectorAll<HTMLButtonElement>('button').forEach((b) => (b.onclick = () => { sdraft.then = b.dataset.v as Filters['then']; paintSort(); }));
  paintSortPreview();
}
function paintSortPreview() {
  const top = applyFilters(places, sdraft).slice(0, 3);
  $('sPreview').hidden = !top.length;
  $('sPreview').innerHTML = `<b>Top now</b><ol>${top.map((p) => `<li>${esc(p.name)} <small>${p.rating ?? '–'}★ · ${p.reviews.toLocaleString()} · ${distLabel(distOf(p))}</small></li>`).join('')}</ol>`;
}
function openSort() {
  sdraft = structuredClone(filters);
  sdraft.mix = { ...DEFAULT_FILTERS.mix, ...filters.mix };
  paintSort();
  openDialog('sortDlg');
}
function setupSort() {
  $('sReset').onclick = () => { sdraft.sort = 'smart'; sdraft.sortDir = null; sdraft.then = 'none'; sdraft.mix = { ...DEFAULT_FILTERS.mix }; paintSort(); };
  $('sApply').onclick = (e) => {
    e.preventDefault();
    filters = { ...filters, sort: sdraft.sort, sortDir: sdraft.sortDir, then: sdraft.then, mix: sdraft.mix };
    closeDialog('sortDlg');
    saveFilters();
  };
}

function activeFilterCount() {
  const d = DEFAULT_FILTERS;
  return [
    filters.distMode !== 'any', filters.minRev !== d.minRev || filters.maxRev != null, filters.minRating !== d.minRating,
    filters.maxPrice != null, filters.open !== 'any', filters.cuisines.length > 0, filters.local, filters.chains, filters.gems,
  ].filter(Boolean).length;
}

function saveFilters() {
  store.set('filters', filters);
  renderAll();
}

function chipRow(el: HTMLElement) {
  const n = activeFilterCount();
  const toggle = (fn: () => void) => () => { fn(); saveFilters(); };
  const chips: [string, boolean, () => void][] = [
    [`${ICON.sliders} Filters${n ? ` <span class="n">${n}</span>` : ''}`, n > 0, openFilters],
    [`${ICON.sort} ${esc(sortLabel(filters))}`, filters.sort !== 'smart' || filters.sortDir != null || filters.then !== 'none', openSort],
    ['🧭 Local now', localNow, () => { localNow = !localNow; store.set('localNow', localNow); renderAll(); }],
    ...(indoorOn() || airHigh() || indoorMode ? [['🏠 Indoor / AC', indoorOn(), () => setIndoor(!indoorOn())] as [string, boolean, () => void]] : []),
    ['Open now', filters.open === 'now', toggle(() => (filters.open = filters.open === 'now' ? 'any' : 'now'))],
    [`${ICON.walk} ≤ ${filters.walkMin} min`, filters.distMode === 'walk', toggle(() => (filters.distMode = filters.distMode === 'walk' ? 'any' : 'walk'))],
    ['4.5★+', filters.minRating >= 4.5, toggle(() => (filters.minRating = filters.minRating >= 4.5 ? DEFAULT_FILTERS.minRating : 4.5))],
    ["Locals' picks", filters.local, toggle(() => (filters.local = !filters.local))],
    ['Hidden gems', filters.gems, toggle(() => (filters.gems = !filters.gems))],
    ['No chains', filters.chains, toggle(() => (filters.chains = !filters.chains))],
    ['Open late', filters.open === 'late', toggle(() => (filters.open = filters.open === 'late' ? 'any' : 'late'))],
  ];
  if (places.length) chips.unshift(['🎯 Pick for me', false, openPick]);
  if (filters.cuisines.length) {
    chips.splice(places.length ? 2 : 1, 0, [`${esc(filters.cuisines.slice(0, 2).join(', '))}${filters.cuisines.length > 2 ? '…' : ''} ✕`, true, toggle(() => (filters.cuisines = []))]);
  }
  el.innerHTML = '';
  for (const [html, on, fn] of chips) {
    const b = document.createElement('button');
    b.className = `chip${on ? ' on' : ''}${fn === openPick ? ' pick' : ''}`;
    b.innerHTML = html;
    b.onclick = fn;
    el.append(b);
  }
  for (const d of prefs.diet.slice(0, 2)) {
    const s = document.createElement('button');
    s.className = 'chip diet';
    s.textContent = DIETS.find(([k]) => k === d)?.[1] ?? d;
    s.onclick = openPrefs;
    el.append(s);
  }
  edgeFade(el);
}
/* Horizontal rows (filter chips, place actions) fade at the right edge while more is hidden there; the fade goes
   away once scrolled to the end. ResizeObserver catches a row becoming visible (map tab, place sheet). */
const fadeRO = typeof ResizeObserver === 'function' ? new ResizeObserver((es) => es.forEach((e) => setFade(e.target as HTMLElement))) : null;
const setFade = (el: HTMLElement) => el.classList.toggle('more', el.scrollLeft + el.clientWidth < el.scrollWidth - 4);
function edgeFade(el: HTMLElement) {
  if (!el.dataset.fade) {
    el.dataset.fade = '1';
    el.addEventListener('scroll', () => setFade(el), { passive: true });
    fadeRO?.observe(el);
  }
  requestAnimationFrame(() => setFade(el));
}

/* ---- the filters sheet edits a draft; "Show N places" commits it ---- */

let draft: Filters = structuredClone(DEFAULT_FILTERS);
let revCustom = false;
let priceCustom = false;
const REV_PRESETS = [0, 50, 200, 1000];

function pricePresets(): number[] {
  // Friendly round budgets in the home currency (≈ street food → nice dinner).
  const unit = toHome(1, 'EUR') ?? 1;
  const nice = (v: number) => { const p = 10 ** Math.floor(Math.log10(v)); return Math.round(v / p) * p; };
  return [5, 10, 20, 40].map((e) => nice(e * unit));
}

function paintSeg(name: string, value: string) {
  document.querySelectorAll<HTMLButtonElement>(`[data-name="${name}"] button`).forEach((b) => b.classList.toggle('on', b.dataset.v === value));
}

function paintFilters() {
  const hc = prefs.homeCurrency;
  paintSeg('distMode', draft.distMode);
  paintSeg('open', draft.open);
  paintSeg('rating', String(draft.minRating));
  paintSeg('reviews', revCustom ? 'custom' : String(draft.minRev));
  paintSeg('price', priceCustom ? 'custom' : draft.maxPrice == null ? 'any' : String(draft.maxPrice));
  $('walkRow').hidden = draft.distMode !== 'walk';
  $('kmRow').hidden = draft.distMode !== 'km';
  $('openAtRow').hidden = draft.open !== 'at';
  $('revRow').hidden = !revCustom;
  $('priceRow').hidden = !priceCustom;
  ($('fWalk') as HTMLInputElement).value = String(draft.walkMin);
  ($('fKm') as HTMLInputElement).value = String(draft.meters);
  $('fWalkOut').innerHTML = `${draft.walkMin} min walk<small>about ${metersLabel(maxMetersOf({ ...draft, distMode: 'walk' })!)} on foot from you</small>`;
  $('fKmOut').innerHTML = `${metersLabel(draft.meters)} around you<small>about ${tripMin(draft.meters).min} min ${tripMin(draft.meters).mode === 'walk' ? 'walking' : 'by Grab/taxi'}</small>`;
  $('fMaxPriceCur').textContent = hc;
  for (const [id, k] of [['fLocal', 'local'], ['fChains', 'chains'], ['fGems', 'gems'], ['fDiet', 'dietHide']] as const) ($(id) as HTMLInputElement).checked = draft[k];
  $('fCuisines').querySelectorAll<HTMLButtonElement>('button').forEach((b) => b.classList.toggle('on', draft.cuisines.includes(b.dataset.c!)));
  const n = applyFilters(places, draft).length;
  $('fApply').textContent = places.length ? (n ? `Show ${n} place${n === 1 ? '' : 's'}` : 'No places match — loosen a little') : 'Save filters';
  ($('fApply') as HTMLButtonElement).disabled = places.length > 0 && n === 0;
}

function onSeg(name: string, fn: (v: string) => void) {
  document.querySelectorAll<HTMLButtonElement>(`[data-name="${name}"] button`).forEach((b) => (b.onclick = () => { fn(b.dataset.v!); paintFilters(); }));
}

function setupFilters() {
  onSeg('distMode', (v) => (draft.distMode = v as Filters['distMode']));
  onSeg('open', (v) => (draft.open = v as Filters['open']));
  onSeg('rating', (v) => (draft.minRating = Number(v)));
  onSeg('reviews', (v) => {
    revCustom = v === 'custom';
    if (!revCustom) { draft.minRev = Number(v); draft.maxRev = null; }
    else { ($('fMinRev') as HTMLInputElement).value = draft.minRev ? String(draft.minRev) : ''; ($('fMaxRev') as HTMLInputElement).value = draft.maxRev != null ? String(draft.maxRev) : ''; }
  });
  const walk = $<HTMLInputElement>('fWalk');
  const km = $<HTMLInputElement>('fKm');
  walk.oninput = () => { draft.walkMin = +walk.value; paintFilters(); };
  km.oninput = () => { draft.meters = +km.value; paintFilters(); };
  const minRev = $<HTMLInputElement>('fMinRev');
  const maxRev = $<HTMLInputElement>('fMaxRev');
  minRev.oninput = () => { draft.minRev = Math.max(0, Number(minRev.value) || 0); paintFilters(); };
  maxRev.oninput = () => { draft.maxRev = maxRev.value ? Math.max(0, Number(maxRev.value)) : null; paintFilters(); };
  const maxPrice = $<HTMLInputElement>('fMaxPrice');
  maxPrice.oninput = () => { draft.maxPrice = maxPrice.value ? Number(maxPrice.value) : null; paintFilters(); };
  const day = $<HTMLSelectElement>('fOpenDay');
  day.innerHTML = `<option value="">Today</option>` + DAYS.map((d) => `<option value="${d}">${d[0].toUpperCase() + d.slice(1)}</option>`).join('');
  day.onchange = () => { draft.openDay = day.value; paintFilters(); };
  const time = $<HTMLInputElement>('fOpenTime');
  time.oninput = () => { draft.openTime = time.value; paintFilters(); };
  for (const [id, k] of [['fLocal', 'local'], ['fChains', 'chains'], ['fGems', 'gems'], ['fDiet', 'dietHide']] as const) {
    const el = $<HTMLInputElement>(id);
    el.onchange = () => { draft[k] = el.checked; paintFilters(); };
  }
  $('fReset').onclick = () => {
    draft = structuredClone(DEFAULT_FILTERS);
    revCustom = priceCustom = false;
    paintFilters();
  };
  $('fApply').onclick = (e) => {
    e.preventDefault();
    filters = structuredClone(draft);
    closeDialog('filtersDlg');
    saveFilters();
  };
}

function openFilters() {
  draft = structuredClone(filters);
  revCustom = !REV_PRESETS.includes(draft.minRev) || draft.maxRev != null;
  // Budget presets depend on the home currency, so they are rebuilt each time.
  const presets = pricePresets();
  priceCustom = draft.maxPrice != null && !presets.includes(draft.maxPrice);
  const hc = prefs.homeCurrency;
  $('priceSeg').innerHTML = `<button type="button" data-v="any">Any</button>${presets.map((v) => `<button type="button" data-v="${v}">≤ ${money(v, hc)}</button>`).join('')}<button type="button" data-v="custom">Custom</button>`;
  onSeg('price', (v) => {
    priceCustom = v === 'custom';
    if (v === 'any') draft.maxPrice = null;
    else if (!priceCustom) draft.maxPrice = Number(v);
    else ($('fMaxPrice') as HTMLInputElement).value = draft.maxPrice != null ? String(draft.maxPrice) : '';
  });
  ($('fOpenDay') as HTMLSelectElement).value = draft.openDay;
  ($('fOpenTime') as HTMLInputElement).value = draft.openTime;
  // Cuisines come from the current results, most common first.
  const counts = new Map<string, number>();
  for (const p of places) counts.set(p.cuisine ?? 'Other', (counts.get(p.cuisine ?? 'Other') ?? 0) + 1);
  $('cuisineSec').hidden = counts.size < 2;
  const cz = $('fCuisines');
  cz.innerHTML = '';
  [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 16).forEach(([c, n]) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.dataset.c = c;
    b.innerHTML = `${esc(c)}<small>${n}</small>`;
    b.onclick = () => {
      draft.cuisines = draft.cuisines.includes(c) ? draft.cuisines.filter((x) => x !== c) : [...draft.cuisines, c];
      paintFilters();
    };
    cz.append(b);
  });
  ($('filtersForm').querySelector('.finetune') as HTMLDetailsElement).open = revCustom || priceCustom || draft.maxPrice != null || draft.minRev !== DEFAULT_FILTERS.minRev;
  paintFilters();
  openDialog('filtersDlg');
}

/* ================================================================ search */

async function search(q: string, center?: { lat: number; lon: number }) {
  if (!q.trim()) return;
  if (!key) return renderGate();
  if (!loc && !(await gps())) return renderGate();
  const c = center ?? { lat: loc!.lat, lon: loc!.lon };
  lastQuery = q;
  store.set('lastQuery', q);
  ($('q') as HTMLInputElement).value = q;
  $('quick').hidden = true;
  setStatus(`Searching “${q}” in English, the local language and Chinese…`, false, true);
  try {
    const r = await api<{ places: Place[]; queries: { tag: string; q: string }[]; country: { code: string } }>('/api/search', {
      q, lat: c.lat, lon: c.lon, cc: center ? undefined : loc!.cc, openNow: filters.open === 'now',
    });
    if (!center && r.country?.code && r.country.code !== 'XX' && loc!.cc?.toUpperCase() !== r.country.code) setLoc({ ...loc!, cc: r.country.code.toLowerCase() });
    places = r.places;
    searchCenter = c;
    movedNote = false;
    store.set('lastPlaces', places.slice(0, 60));
    const extra = r.queries.filter((x) => x.tag !== 'en').map((x) => `“${x.q}”`).join(' · ');
    setStatus(extra ? `Also searched ${extra}` : '');
    renderAll();
    if (view === 'map') fitMap();
  } catch (e: any) {
    setStatus(e.message, true);
  }
}

const BADGE: Record<string, [string, string]> = {
  local: ['local', "Locals' pick"], zh: ['zh', '中文 pick'], 'hidden-gem': ['gem', '💎 Hidden gem'], 'few-reviews': ['few', 'Few reviews'],
};

/** Google price band in local money and home money: { loc: '฿150–300', home: '€4–8' } (either may be ''). */
function priceBand(p: Place): { loc: string; home: string } {
  if (p.priceMin == null) return { loc: p.price ?? '', home: '' };
  const lc = localCurrency();
  const hc = prefs.homeCurrency;
  const hasMax = p.priceMax != null && p.priceMax !== p.priceMin;
  const loc = `${money(p.priceMin, lc)}${hasMax ? `–${money(p.priceMax!, lc).replace(/^[^\d]+/, '')}` : '+'}`;
  // A Google band is rough: whole units of home money read better than €2.69–5.38.
  const round = (x: number | null) => (x == null ? null : x >= 1 ? Math.round(x) : x);
  const hMin = round(toHome(p.priceMin));
  const hMax = hasMax ? round(toHome(p.priceMax!)) : null;
  const home = lc === hc || hMin == null ? '' : `${money(hMin, hc)}${hMax != null ? `–${money(hMax, hc).replace(/^[^\d]+/, '')}` : '+'}`;
  return { loc, home };
}
/** AI-estimated cost per person in local + home money. */
function aiCost(a: Analysis): { loc: string; home: string } {
  if (!a.cost?.typical) return { loc: '', home: '' };
  const h = toHome(a.cost.typical, a.currency);
  return { loc: `~${money(a.cost.typical, a.currency)}`, home: h != null && a.currency !== prefs.homeCurrency ? money(h, prefs.homeCurrency) : '' };
}
const VERDICT_LABEL: Record<string, string> = { 'must-go': 'Must-go', good: 'Good', ok: 'OK', skip: 'Skip' };
const clockLabel = (m: number) => `${String(Math.floor(m / 60) % 24).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;

function rowEl(p: Place, i?: number): HTMLElement {
  const li = document.createElement('li');
  li.className = 'row';
  const a = analyses[p.id];
  const d = distOf(p);
  const band = priceBand(p);
  const open = p.openState ? p.openState.split('·')[0].trim() : '';
  const rest = p.openState.includes('·') ? p.openState.split('·').slice(1).join('·').trim() : '';
  // Bayesian score drops well below the stars when few reviews back them: say so instead of hiding it.
  const adj = p.rating && p.score && p.rating - p.score >= 0.15 ? `<span class="adj" title="Adjusted for how few reviews back the rating">≈${p.score.toFixed(1)} adj.</span>` : '';
  const ac = a ? aiCost(a) : null;
  const diet = a && prefs.diet.length ? `<span class="tag ${a.diet.fits === 'yes' ? 'gem' : a.diet.fits === 'no' ? 'zh' : 'few'}">${a.diet.fits === 'yes' ? 'Diet ✓' : a.diet.fits === 'no' ? 'Diet ✗' : 'Diet ~'}</span>` : '';
  const badges = p.badges.map((b) => (BADGE[b] ? `<span class="tag ${BADGE[b][0]}">${BADGE[b][1]}</span>` : '')).join('');
  li.innerHTML = `
    <div class="thumb">
      ${p.thumbnail ? `<img class="ph" src="${esc(p.thumbnail)}" alt="" loading="lazy">` : '<div class="ph empty">🍽️</div>'}
      <button class="heart${saved[p.id] ? ' on' : ''}" aria-label="${saved[p.id] ? 'Unsave' : 'Save'}" aria-pressed="${saved[p.id] ? 'true' : 'false'}">${ICON.heart}</button>
    </div>
    <div class="bd">
      <h3>${i != null ? `<span class="rank">${i + 1}</span>` : ''}${esc(p.name)}</h3>
      <div class="ln cu">${esc(p.cuisine || p.type || 'Restaurant')}</div>
      <div class="ln rt">${p.rating ? `<b>${p.rating.toFixed(1)}</b><span class="star">★</span><span class="rc">(${p.reviews.toLocaleString()})</span>${adj}` : '<span class="rc">No rating yet</span>'}</div>
      <div class="ln meta">${band.loc ? `<span class="pr">${esc(band.loc)}${band.home ? ` <small>≈ ${esc(band.home)}</small>` : ''}</span>` : ''}${d != null ? `<span class="ds">${distLabel(d)}${tripMin(d).min <= 40 ? ` <small>${metersLabel(Math.round(d / 10) * 10)}</small>` : ''}</span>` : ''}</div>
      ${open ? `<div class="ln oc"><span class="dot ${p.openNow ? 'open' : 'closed'}"></span><span class="${p.openNow ? 'open' : 'closed'}">${esc(open)}</span>${rest ? ` · ${esc(rest)}` : ''}</div>` : ''}
      ${a ? `<div class="aiv"><span class="tag v-${esc(a.verdict)}">AI · ${esc(VERDICT_LABEL[a.verdict] ?? a.verdict)}</span>${ac?.loc ? `<span class="aic">${esc(ac.loc)}${ac.home ? ` ≈ ${esc(ac.home)}` : ''} <small>pp</small></span>` : ''}</div>` : ''}
      ${diet || badges || closedChip(p) || trustChip(p) ? `<div class="tags">${closedChip(p)}${trustChip(p)}${diet}${badges}</div>` : ''}
      ${localNow && localWhyOf(p, curMeal()).length ? `<div class="ln why-local"><b>Why local:</b> ${esc(localWhyOf(p, curMeal()).slice(0, 3).join(' · '))}</div>` : ''}
    </div>`;
  li.onclick = (e) => {
    if ((e.target as HTMLElement).closest('.heart')) {
      e.stopPropagation();
      toggleSave(p);
      const h = li.querySelector('.heart') as HTMLElement;
      h.classList.toggle('on', !!saved[p.id]);
      h.setAttribute('aria-pressed', saved[p.id] ? 'true' : 'false');
      h.setAttribute('aria-label', saved[p.id] ? 'Unsave' : 'Save');
      return;
    }
    openPlace(p);
  };
  return li;
}

/* ---- Local now (eat like a local) + Just pick for me ---- */
const minuteNow = () => { const d = new Date(); return d.getHours() * 60 + d.getMinutes(); };
const ccNow = () => (loc ? (loc.cc ?? countryAt(loc.lat, loc.lon).code) : 'TH');
/** What locals are eating at this hour on the device clock (the traveller's phone is on local time). */
const curMeal = (): MealNow => mealNow(ccNow(), minuteNow());
/** Open right now: today's hours when we have them (search results can be hours old), else Google's flag. */
function isOpenNow(p: Place): boolean | null {
  return openAt(p, new Date().getDay(), minuteNow()) ?? p.openNow;
}
/** Blend: local signals (server localScore) + review-backed quality + fits the meal locals eat now + open now. */
function localNowScore(p: Place, m: MealNow) {
  const ls = (p.localScore ?? 30) / 100;
  const q = p.score ? Math.min(1, Math.max(0, (p.score - 3.9) / 0.9)) : 0;
  const open = isOpenNow(p);
  return 0.5 * ls + 0.3 * q + 0.15 * mealFit(m.key, p) + (open === false ? -0.5 : open ? 0.05 : 0);
}
function sortLocalNow(list: Place[]): Place[] {
  const m = curMeal();
  const v = new Map(list.map((p) => [p, localNowScore(p, m)]));
  return [...list].sort((a, b) => v.get(b)! - v.get(a)!);
}
/** Short evidence for "why local", plus the meal match when it is clear. */
function localWhyOf(p: Place, m: MealNow): string[] {
  const out = [...(p.localWhy ?? [])];
  if (mealFit(m.key, p) === 1) out.push(`${m.label} spot`);
  return out;
}
function paintLocalHint() {
  const el = $('localHint');
  el.hidden = !localNow;
  if (!localNow) return;
  const m = curMeal();
  el.innerHTML = `<b>🧭 ${esc(m.hint)}</b><small>Ranked by local signals: local-language search, local food, realistic ratings, cheap, no chains. A heuristic, not a guarantee.</small>`;
}

const PORK_RE = /pork|หมู|\bmoo\b|moo ?kata|bacon|\bham\b|heo|lợn|char siu|叉烧|猪/i;
const MEAT_RE = /pork|หมู|beef|เนื้อ|chicken|ไก่|bbq|barbecue|grill|steak|hot ?pot|moo ?kata|seafood|ทะเล|fish|bò|gà|heo|thịt/i;
const SEAFOOD_RE = /seafood|ทะเล|fish|shrimp|crab|oyster|hải sản|ốc|cua|tôm/i;
const BAR_RE = /\bbar\b|pub|brewery|beer|cocktail|wine|bia|nhậu/i;
/** Skip places whose own name/type clashes with the diet (no menu read needed); an AI "diet ✗" always counts. */
function dietClash(p: Place): boolean {
  if (analyses[p.id]?.diet.fits === 'no') return true;
  const t = [p.name, p.type, ...(p.types ?? []), p.cuisine ?? ''].join(' ');
  const d = prefs.diet;
  if ((d.includes('no-pork') || d.includes('halal')) && PORK_RE.test(t)) return true;
  if ((d.includes('vegetarian') || d.includes('vegan')) && MEAT_RE.test(t) && !/vegetarian|vegan|มังสวิรัติ|เจ|chay/i.test(t)) return true;
  if (d.includes('no-seafood') && SEAFOOD_RE.test(t)) return true;
  if ((d.includes('no-alcohol') || d.includes('halal')) && BAR_RE.test(t)) return true;
  return false;
}

let pickList: Place[] = [];
let pickIdx = 0;
let pickNote = '';
/** Rank the current results for ONE decision: open now, within the user's walk/Grab limit, diet-safe, no chains, proven. */
function buildPicks(): { list: Place[]; note: string } {
  const m = curMeal();
  const maxM = maxMetersOf(filters);
  const limitMin = travel() === 'walk' ? 15 : 20;
  const base = applyFilters(places).filter((p) => !isChain(p) && !dietClash(p) && p.reviews >= 30);
  const near = (p: Place, k: number) => { const d = distOf(p); return d != null && (maxM != null ? d <= maxM * k : tripMin(d).min <= limitMin * k); };
  const score = (p: Place) => {
    const d = distOf(p);
    const t = d == null ? limitMin : tripMin(d).min;
    return localNowScore(p, m) + 0.2 * (1 - Math.min(1, t / (limitMin * 2))) + (analyses[p.id] ? ((VERDICT_RANK[analyses[p.id].verdict] ?? 1) - 2) * 0.08 : 0);
  };
  const rank = (l: Place[]) => l.map((p) => [p, score(p)] as const).sort((a, b) => b[1] - a[1]).map(([p]) => p);
  const how = maxM != null ? `your ${filters.distMode === 'walk' ? `${filters.walkMin} min walk` : metersLabel(filters.meters)} limit` : `${limitMin} min ${travel() === 'walk' ? 'walk' : 'by Grab'}`;
  let l = base.filter((p) => isOpenNow(p) === true && near(p, 1));
  if (l.length) return { list: rank(l), note: `Open now · within ${how}` };
  l = base.filter((p) => isOpenNow(p) !== false && near(p, 2));
  if (l.length) return { list: rank(l), note: `Nothing confirmed open within ${how} — widened the radius; check hours` };
  l = base.filter((p) => isOpenNow(p) !== false);
  return { list: rank(l), note: l.length ? 'Nothing close by is open — these are farther away' : '' };
}
function openPick() {
  const r = buildPicks();
  pickList = r.list;
  pickNote = r.note;
  pickIdx = 0;
  paintPick();
  openDialog('pickDlg');
}
function pickReasons(p: Place, m: MealNow): string[] {
  const out: string[] = [];
  const a = analyses[p.id];
  if (a) out.push(`AI check: ${VERDICT_LABEL[a.verdict] ?? a.verdict}${a.headline ? ` — ${a.headline}` : ''}`);
  for (const w of localWhyOf(p, m)) out.push(w[0].toUpperCase() + w.slice(1));
  if (!out.some((x) => x.includes('★')) && p.rating) out.push(`${p.rating.toFixed(1)}★ from ${p.reviews.toLocaleString()} reviews`);
  return out.slice(0, 3);
}
function paintPick() {
  const body = $('pickBody');
  if (!places.length) { body.innerHTML = '<p class="hint">Search first (e.g. “lunch” or “street food”), then I’ll pick one.</p>'; return; }
  if (!pickList.length) { body.innerHTML = `<p class="hint">Nothing fits right now: open, close enough, no chains${prefs.diet.length ? ' and your diet' : ''}. Loosen a filter or search something else.</p>`; return; }
  const n = pickList.length;
  const p = pickList[pickIdx % n];
  const b = n > 1 ? pickList[(pickIdx + 1) % n] : null;
  const m = curMeal();
  const d = distOf(p);
  const t = d != null ? tripMin(d) : null;
  const band = priceBand(p);
  const c = closesAt(p);
  const open = isOpenNow(p);
  const dir = `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(p.name)}&destination_place_id=${encodeURIComponent(p.id)}&travelmode=${t?.mode === 'drive' ? 'driving' : 'walking'}`;
  body.innerHTML = `
    <p class="pick-note">${esc(pickNote)} · pick ${(pickIdx % n) + 1} of ${n}</p>
    <article class="pick-card">
      ${p.thumbnail ? `<img class="pick-ph" src="${esc(p.thumbnail)}" alt="" loading="lazy">` : '<div class="pick-ph empty">🍽️</div>'}
      <div class="pick-bd">
        <h3>${esc(p.name)}</h3>
        <div class="pick-meta">${p.rating ? `<b>${p.rating.toFixed(1)}</b><span class="star">★</span> <span class="rc">(${p.reviews.toLocaleString()})</span>` : ''}${p.cuisine ? ` · ${esc(p.cuisine)}` : ''}${band.loc ? ` · ${esc(band.loc)}` : ''}</div>
        <div class="pick-meta">${d != null ? `${distLabel(d)} <small>${metersLabel(Math.round(d / 10) * 10)} · estimate</small>` : ''}${open != null ? ` · <span class="${open ? 'open' : 'closed'}">${open ? 'Open now' : 'Closed'}${open && c != null && c > 0 ? ` till ${clockLabel(c)}` : ''}</span>` : ''}</div>
        <ul class="pick-why">${pickReasons(p, m).map((r) => `<li>${esc(r)}</li>`).join('')}</ul>
      </div>
    </article>
    <div class="pick-acts">
      <a class="primary" id="pickGo" href="${esc(dir)}" target="_blank" rel="noopener">Go</a>
      <button type="button" class="ghost" id="pickAi">${ICON.spark} AI check</button>
      <button type="button" class="ghost" id="pickNext"${n > 1 ? '' : ' disabled'}>Another one</button>
    </div>
    ${b ? `<button type="button" class="pick-backup" id="pickBackup"><small>Backup</small><b>${esc(b.name)}</b><span>${b.rating ? `${b.rating.toFixed(1)}★` : ''}${distOf(b) != null ? ` · ${distLabel(distOf(b))}` : ''}</span></button>` : ''}`;
  $('pickAi').onclick = () => openPlace(p);
  $('pickNext').onclick = () => { pickIdx = (pickIdx + 1) % n; paintPick(); };
  if (b) $('pickBackup').onclick = () => { pickIdx = (pickIdx + 1) % n; paintPick(); };
}

/* ---- table view: same list, same sort keys, one row per place ---- */
let listView: 'list' | 'table' = store.get<'list' | 'table'>('listView', 'list') === 'table' ? 'table' : 'list';
type Col = { label: string; k: SortKey | null; cls?: string; cell: (p: Place, i: number) => string };
const COLS: Col[] = [
  {
    label: 'Place', k: null, cls: 'nm',
    cell: (p, i) => `<span class="rk">${i + 1}</span><span class="nmx"><b>${esc(p.name)}${saved[p.id] ? ' <span class="sv" aria-label="Saved">♥</span>' : ''}</b><small>${esc(p.cuisine || p.type || '')}</small></span>`,
  },
  { label: 'Score', k: 'smart', cls: 'num', cell: (p) => (p.score ? p.score.toFixed(2) : '–') },
  { label: '★', k: 'rating', cls: 'num', cell: (p) => (p.rating ? p.rating.toFixed(1) : '–') },
  { label: 'Reviews', k: 'reviews', cls: 'num', cell: (p) => p.reviews.toLocaleString() },
  {
    get label() { return travel() === 'drive' ? 'Grab' : travel() === 'both' ? 'Time' : 'Walk'; }, k: 'near', cls: 'num',
    cell: (p) => { const d = distOf(p); if (d == null) return '–'; const t = tripMin(d); return t.min <= 60 ? `${travel() === 'both' ? t.icon + ' ' : ''}${t.min} min` : metersLabel(d); },
  },
  {
    label: 'Price pp', k: 'cheap', cls: 'num',
    cell: (p) => {
      const a = analyses[p.id];
      const ac = a ? aiCost(a) : null;
      if (ac?.loc) return `${esc(ac.loc)}${ac.home ? `<small>≈ ${esc(ac.home)}</small>` : ''}`;
      const b = priceBand(p);
      return b.loc ? `${esc(b.loc)}${b.home ? `<small>≈ ${esc(b.home)}</small>` : ''}` : '–';
    },
  },
  { label: 'AI', k: 'ai', cell: (p) => { const a = analyses[p.id]; return a ? `<span class="tag v-${esc(a.verdict)}">${esc(VERDICT_LABEL[a.verdict] ?? a.verdict)}</span>` : '<span class="mu">–</span>'; } },
  {
    label: 'Closes', k: 'closes', cls: 'num',
    cell: (p) => { const c = closesAt(p); return `<span class="${p.openNow ? 'open' : p.openNow === false ? 'closed' : ''}">${c == null ? '–' : c < 0 ? 'Closed' : clockLabel(c)}</span>`; },
  },
  { label: 'Trust', k: 'trust', cell: (p) => trustChip(p, true) },
  {
    label: 'Local', k: 'local',
    cell: (p) => (p.localScore != null ? `<b class="lscore" title="${esc((p.localWhy ?? []).join(' · ') || 'No local signals')}">${p.localScore}</b>` : '') + [p.badges.includes('local') ? '<span class="tag local">Local</span>' : '', p.badges.includes('zh') ? '<span class="tag zh">中文</span>' : '', p.badges.includes('hidden-gem') ? '<span class="tag gem">💎</span>' : '', p.badges.includes('few-reviews') ? '<span class="tag few">Few</span>' : ''].join('') || '<span class="mu">–</span>',
  },
];

function renderTable(list: Place[]) {
  const wrap = $('resultsTable');
  const s = SORTS.find((x) => x.k === filters.sort)!;
  const dir = filters.sortDir ?? s.dir;
  const head = COLS.map((c) => {
    const on = c.k != null && c.k === filters.sort;
    const aria = on ? ` aria-sort="${dir === 'asc' ? 'ascending' : 'descending'}"` : '';
    const inner = c.k ? `<button type="button" data-k="${c.k}">${esc(c.label)}<i class="ar" aria-hidden="true">${on ? (dir === 'asc' ? '▲' : '▼') : '↕'}</i></button>` : esc(c.label);
    return `<th scope="col" class="${c.cls ?? ''}${on ? ' on' : ''}"${aria}>${inner}</th>`;
  }).join('');
  const rows = list.slice(0, 60).map((p, i) => `<tr data-i="${i}" tabindex="0">${COLS.map((c) => `<td class="${c.cls ?? ''}">${c.cell(p, i)}</td>`).join('')}</tr>`).join('');
  wrap.innerHTML = `<table class="tbl"><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table>`;
  const shown = list.slice(0, 60);
  wrap.onclick = (e) => {
    const t = e.target as HTMLElement;
    const btn = t.closest('th button') as HTMLElement | null;
    if (btn) {
      const k = btn.dataset.k as SortKey;
      const def = SORTS.find((x) => x.k === k)!.dir;
      if (filters.sort === k) {
        const cur = filters.sortDir ?? def;
        const next = cur === 'asc' ? 'desc' : 'asc';
        filters = { ...filters, sortDir: next === def ? null : next };
      } else filters = { ...filters, sort: k, sortDir: null };
      saveFilters();
      return;
    }
    const tr = t.closest('tbody tr') as HTMLElement | null;
    if (tr) openPlace(shown[Number(tr.dataset.i)]);
  };
  wrap.onkeydown = (e) => {
    const tr = (e.target as HTMLElement).closest('tbody tr') as HTMLElement | null;
    if (tr && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openPlace(shown[Number(tr.dataset.i)]); }
  };
}

function paintListView() {
  for (const b of document.querySelectorAll<HTMLElement>('#viewSeg button')) {
    const on = b.dataset.lv === listView;
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
  $('results').hidden = listView !== 'list';
  $('resultsTable').hidden = listView !== 'table';
}
function setupListView() {
  for (const b of document.querySelectorAll<HTMLElement>('#viewSeg button')) {
    b.onclick = () => {
      listView = b.dataset.lv === 'table' ? 'table' : 'list';
      store.set('listView', listView);
      renderResults();
    };
  }
}

function toggleSave(p: Place) {
  if (saved[p.id]) delete saved[p.id];
  else saved[p.id] = p;
  store.set('saved', saved);
  renderSavedCount();
}

function renderResults() {
  const ul = $('results');
  ul.innerHTML = '';
  const list = applyFilters(places);
  if (listView === 'table') renderTable(list);
  else {
    $('resultsTable').innerHTML = '';
    list.slice(0, 60).forEach((p, i) => ul.append(rowEl(p, i)));
  }
  paintListView();
  paintLocalHint();
  paintIndoorHint();
  $('resultsTable').hidden ||= !list.length;
  $('bulk').hidden = !places.length;
  $('resultCount').textContent = places.length ? `${list.length} of ${places.length} places` : '';
  if (places.length && !list.length) setStatus('Nothing passes your filters. Open Filters and loosen one.', true);
  $('quick').hidden = places.length > 0;
}

function renderAll() {
  chipRow($('filterChips'));
  chipRow($('mapChips'));
  renderResults();
  if (view === 'map') renderMarkers();
  if (view === 'saved') renderSaved();
}

/* ============================================================ photo viewer */

/** Google photo URLs end in a size suffix (=k-no is ~384px, =w203-h360-k-no…); swap it for a 1600px version. */
const bigPhoto = (u: string) => (/googleusercontent\.com|ggpht\.com/.test(u) ? u.replace(/=[^/=]*$/, '') + '=w1600-h1600-k-no' : u);

function openViewer(urls: string[], start = 0) {
  const track = $('vTrack');
  track.innerHTML = urls.map((u, i) => `<figure><img src="${esc(bigPhoto(u))}" alt="" ${Math.abs(i - start) > 1 ? 'loading="lazy"' : ''} onerror="this.onerror=null;this.src='${esc(u)}'"></figure>`).join('');
  const count = () => ($('vCount').textContent = urls.length > 1 ? `${Math.round(track.scrollLeft / track.clientWidth) + 1} / ${urls.length}` : '');
  track.onscroll = count;
  openDialog('viewer');
  requestAnimationFrame(() => {
    track.scrollLeft = start * track.clientWidth;
    count();
  });
}

// Any photo in a strip, gallery or analysis opens the viewer with its siblings.
document.addEventListener('click', (e) => {
  const img = (e.target as HTMLElement).closest('img');
  const group = img?.closest('.strip, .gallery, .msgfiles');
  if (!img || !group || img.closest('#viewer')) return;
  e.preventDefault();
  const imgs = [...group.querySelectorAll('img')];
  openViewer(imgs.map((x) => x.getAttribute('src')!), imgs.indexOf(img));
});
document.addEventListener('keydown', (e) => {
  if (!$<HTMLDialogElement>('viewer').open) return;
  const t = $('vTrack');
  if (e.key === 'ArrowRight') t.scrollBy({ left: t.clientWidth, behavior: 'smooth' });
  if (e.key === 'ArrowLeft') t.scrollBy({ left: -t.clientWidth, behavior: 'smooth' });
});

/* ================================================================ profile */

async function openPlace(p: Place) {
  currentPlace = p;
  const body = $('placeBody');
  const d = distOf(p);
  body.innerHTML = `
    <div class="place-top"><button class="round back" aria-label="Back">←</button><button class="round heart-top${saved[p.id] ? ' on' : ''}" aria-label="Save">${ICON.heart}</button></div>
    <div class="gallery" id="pGallery">${p.thumbnail ? `<img src="${esc(p.thumbnail)}" alt="">` : ''}</div>
    <div class="pbody">
      <div>
        <h1>${esc(p.name)}</h1>
        <div class="meta">${p.rating ? `<b>${p.rating.toFixed(1)}</b><span class="star">★</span><span>(${p.reviews.toLocaleString()})</span>` : ''}<span>· ${esc(p.cuisine ?? p.type)}</span>${p.price ? `<span>· ${esc(p.price)}</span>` : ''}${d != null ? `<span>· ${distLabel(d)}${distLabel(d).endsWith(' min') ? ` (${metersLabel(d)})` : ''}</span>` : ''}</div>
        <div class="meta" id="pOpen">${p.openState ? `<span class="${p.openNow ? 'open' : 'closed'}">${esc(p.openState)}</span>` : ''}</div>
        <div class="tags" style="margin-top:6px">${p.badges.map((b) => (BADGE[b] ? `<span class="tag ${BADGE[b][0]}">${BADGE[b][1]}</span>` : '')).join('')}</div>
      </div>
      <div id="pAlert"></div>
      <div class="actions" id="pActions"></div>
      <div id="pTrust"></div>
      <div id="pAi"></div>
      <div id="pMore"></div>
    </div>`;
  (body.querySelector('.back') as HTMLElement).onclick = () => closeDialog('placeDlg');
  const ht = body.querySelector('.heart-top') as HTMLElement;
  ht.onclick = () => { toggleSave(p); ht.classList.toggle('on', !!saved[p.id]); renderAll(); };
  renderActions(p, null);
  renderAiBlock(p);
  openDialog('placeDlg');
  $('placeDlg').scrollTop = 0;

  renderSignals(p, analyses[p.id]?.closure, analyses[p.id]?.scam, analyses[p.id]?.hygiene);
  trustView = { id: p.id, trust: analyses[p.id]?.trust ?? trustCache[p.id] ?? null, hist: null, rating: p.rating };
  renderTrust(p);
  loadSignals(p);
  await loadProfile(p);
}

/* ---- review-trust score (place block, list shield, table column, sort) ---- */

type TrustLevel = 'high' | 'mixed' | 'low' | 'solid' | 'ok' | 'unknown';
const SHIELD = '<svg class="ic shield" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z"/></svg>';
const scoreLevel = (n: number): TrustLevel => (n >= 70 ? 'high' : n >= 45 ? 'mixed' : 'low');
const LEVEL_WORD: Record<TrustLevel, string> = { high: 'High', mixed: 'Mixed', low: 'Low', solid: 'Solid', ok: 'OK', unknown: '?' };

/** Checked score (AI check or place page) if we have one, else the server's cheap rating-vs-review-count guess. */
function trustOf(p: Place): { level: TrustLevel; value: number | null; full: boolean; why: string } {
  const t = analyses[p.id]?.trust ?? trustCache[p.id];
  if (t && typeof t.score === 'number') return { level: scoreLevel(t.score), value: t.score, full: true, why: t.flags[0] ?? 'Checked: no warning signs in the ratings' };
  const g = p.listTrust;
  if (!g || g.level === 'unknown') return { level: 'unknown', value: null, full: false, why: g?.why ?? 'Not checked yet' };
  // Guesses sort below/among checked scores: solid ≈ high, ok ≈ mixed, low ≈ low.
  return { level: g.level === 'low' ? 'low' : g.level, value: g.level === 'solid' ? 70 : g.level === 'ok' ? 55 : 30, full: false, why: `Estimate: ${g.why}` };
}

function trustChip(p: Place, table = false): string {
  const t = trustOf(p);
  if (t.level === 'unknown') return table ? '<span class="mu">–</span>' : '';
  if (!table && !t.full && t.level === 'ok') return ''; // keep list rows quiet when there is nothing to say
  const txt = t.full ? String(t.value) : LEVEL_WORD[t.level] + (t.level === 'low' ? '?' : '');
  return `<span class="tag trust-chip tc-${t.level}${t.full ? ' full' : ''}" title="${esc((t.full ? `Trust ${t.value}/100 · ` : '') + t.why)}">${SHIELD}${esc(txt)}</span>`;
}

function rememberTrust(id: string, t: FullTrust) {
  trustCache[id] = t;
  trustCache = Object.fromEntries(Object.entries(trustCache).slice(-300));
  store.set('trustCache', trustCache);
  if (places.some((x) => x.id === id)) renderResults();
}

/** What the open place page knows so far: trust arrives with signals (or the AI check), the histogram with the profile. */
let trustView: { id: string; trust: FullTrust | null; hist: { stars: number; amount: number }[] | null; rating: number | null } = { id: '', trust: null, hist: null, rating: null };

const TRUST_HOW = `A heuristic from public Google data — a warning sign, not proof. It starts at 75 and moves with what fake ratings usually look like:
<ul><li>fewer than 30 ratings: −15</li><li>over 90% are 5★: −20</li><li>lots of 5★ and 1★ together (polarised): −15</li><li>a natural mix (50–85% 5★): +10</li><li>over half of recent 5★ from accounts with ≤2 reviews: −20 (under a quarter: +10)</li><li>a burst of text-less reviews within 2 days: −15</li><li>newest reviews 0.6★+ below the overall average: −10</li><li>after the AI check, 2+ Reddit threads about the place: mostly positive +5 (4+: +10), mostly negative −10 (3+: −15)</li></ul>High ≥70 · Mixed 45–69 · Low &lt;45.`;

function renderTrust(p: Place) {
  const box = document.getElementById('pTrust');
  if (!box || trustView.id !== p.id) return;
  const t = trustView.trust;
  const hist = (trustView.hist ?? []).filter((h) => h.stars >= 1 && h.stars <= 5);
  const total = hist.reduce((a, h) => a + h.amount, 0);
  const rating = trustView.rating ?? p.rating;
  const lvl: TrustLevel = t ? scoreLevel(t.score) : 'unknown';
  const g = p.listTrust;
  const badge = t
    ? `<span class="trust-badge tb-${lvl}">${SHIELD}${LEVEL_WORD[lvl]} · ${t.score}/100</span>`
    : `<span class="trust-badge tb-pending">${SHIELD}${g && g.level !== 'unknown' ? `Estimate: ${LEVEL_WORD[g.level]}` : 'Checking…'}</span>`;
  // One tiny stacked 5→1★ bar (the full histogram is further down the page).
  const pcts = [5, 4, 3, 2, 1].map((st) => ({ st, pct: total ? ((hist.find((h) => h.stars === st)?.amount ?? 0) / total) * 100 : 0 }));
  const bars = total
    ? `<div class="trust-hist"><div class="th-bar" role="img" aria-label="${pcts.map((x) => `${Math.round(x.pct)}% ${x.st} stars`).join(', ')}">${pcts.map((x) => (x.pct ? `<i class="s${x.st}" style="width:${x.pct.toFixed(1)}%"></i>` : '')).join('')}</div>
        <div class="th-legend">${pcts.map((x) => `<span><i class="s${x.st}"></i>${x.st}★ ${Math.round(x.pct)}%</span>`).join('')}</div></div>`
    : '';
  const lines: string[] = [];
  if (t) {
    for (const f of t.flags) lines.push(`<li class="bad">${esc(f)}</li>`);
    if (t.newAccountShare != null && !t.flags.some((f) => f.includes('accounts with'))) lines.push(`<li>${Math.round(t.newAccountShare * 100)}% of recent 5★ come from accounts with ≤2 reviews</li>`);
    if (t.fiveStarShare != null && !t.flags.some((f) => f.includes('% are 5★'))) lines.push(`<li>${Math.round(t.fiveStarShare * 100)}% of ${(t.ratings ?? total).toLocaleString('en')} ratings are 5★</li>`);
    if (t.reddit && t.reddit.delta > 0) lines.push(`<li class="good">Reddit: ${t.reddit.positive} of ${t.reddit.mentions} threads recommend it (+${t.reddit.delta})</li>`);
    else if (t.reddit && t.reddit.delta === 0) lines.push(`<li>Reddit: ${t.reddit.mentions} thread${t.reddit.mentions === 1 ? '' : 's'} mention it, mixed or too few to count</li>`);
    if (!t.flags.length) lines.unshift('<li class="good">No warning signs found</li>');
  } else if (g && g.level !== 'unknown') lines.push(`<li>${esc(g.why)} <span class="mu">(from rating and review count only)</span></li>`);
  const recent = t?.recentAvg != null && rating ? `<div class="trust-recent">Newest ${t.recentN} reviews average <b>${t.recentAvg.toFixed(1)}★</b> vs <b>${rating.toFixed(1)}★</b> overall</div>` : '';
  const basis = t ? `<div class="small mu">Based on ${(t.ratings ?? total).toLocaleString('en')} ratings${t.recentN ? ` and the newest ${t.recentN} reviews` : ''}.</div>` : '<div class="small mu"><span class="spinner"></span> Reading the newest reviews…</div>';
  box.innerHTML = `<section class="card trust-card">
    <div class="trust-head"><h4>Can you trust this rating?</h4><button type="button" class="trust-info" aria-expanded="false" aria-controls="trustHow" aria-label="How this is worked out">ⓘ</button></div>
    <div class="trust-top">${badge}${recent}</div>
    ${bars}
    ${lines.length ? `<ul class="trust-flags">${lines.join('')}</ul>` : ''}
    ${basis}
    <div class="trust-how small" id="trustHow" hidden>${TRUST_HOW}</div>
  </section>`;
  const btn = box.querySelector('.trust-info') as HTMLButtonElement;
  btn.onclick = () => {
    const how = box.querySelector('.trust-how') as HTMLElement;
    how.hidden = !how.hidden;
    btn.setAttribute('aria-expanded', String(!how.hidden));
  };
}

/* ---- closure + scam signals (place page banner, list chip, "Before you go" sheet) ---- */

/** List rows only know Google's own flag (no reviews there): a small chip, no extra calls. */
function closedChip(p: Place) {
  return /temporarily closed|permanently closed|closed permanently/i.test(p.openState ?? '') ? '<span class="tag closed-chip">Closed?</span>' : '';
}

const curCC = () => (loc ? (countryByCode(loc.cc)?.code ?? countryAt(loc.lat, loc.lon).code) : 'TH');

async function loadSignals(p: Place) {
  const r = await api<{ trust?: FullTrust; closure: Closure; scam: Scam; hygiene?: Hygiene }>(`/api/place?id=${encodeURIComponent(p.id)}&part=signals`, undefined, 60_000).catch(() => null);
  if (r?.trust && r.trust.ratings === 0 && p.reviews >= 30) r.trust = undefined; // histogram missing: no score rather than a false "too few"
  if (r?.trust) rememberTrust(p.id, r.trust);
  if (r && currentPlace?.id === p.id) {
    if (r.trust) { trustView.trust = r.trust; renderTrust(p); }
    renderSignals(p, r.closure, r.scam, r.hygiene);
  }
}

const fmtDate = (iso?: string) => (iso ? new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }) : '');

/** Only warns when there is evidence: status open/unknown and scam level none render nothing. */
function renderSignals(p: Place, c?: Closure | null, s?: Scam | null, h?: Hygiene | null) {
  const box = document.getElementById('pAlert');
  if (!box) return;
  const parts: string[] = [];
  if (c && (c.status === 'maybe-closed' || c.status === 'closed' || c.status === 'moved')) {
    const title = c.status === 'moved' ? 'May have moved' : c.status === 'closed' ? 'Likely closed' : 'May have closed';
    parts.push(`<div class="sig-banner sig-${c.status}" role="alert">
      <div class="sig-head"><span class="sig-ic" aria-hidden="true">⚠️</span><div><b>${title}</b><div class="sig-why">${c.reasons.map(esc).join(' · ')}</div></div></div>
      <div class="sig-tip">Call or check Google Maps before you go.${c.lastReviewDate ? ` Newest review: ${esc(fmtDate(c.lastReviewDate))}.` : ''}</div>
      ${c.evidence.length ? `<details class="sig-ev"><summary>What reviewers said (${c.evidence.length})</summary>${c.evidence.map((e) => `<blockquote>“${esc(e.quote)}”<small>${esc(fmtDate(e.date))}</small></blockquote>`).join('')}</details>` : ''}
    </div>`);
  }
  if (s && s.level !== 'none') {
    parts.push(`<div class="sig-scam${s.level === 'many' ? ' many' : ''}">
      <h4>Scam reports</h4>
      <div class="small">${s.count} of ${s.total} reviews from the last 2 years report ${esc(s.kinds.slice(0, 3).join(', '))}. One-off complaints can be unfair: read them and decide.</div>
      <details class="sig-ev"><summary>Read the reports (${s.quotes.length})</summary>${s.quotes.map((q) => `<blockquote>“${esc(q.text)}”<small>${'★'.repeat(Math.max(1, Math.round(q.rating)))} · ${esc(fmtDate(q.date))}</small></blockquote>`).join('')}</details>
    </div>`);
  }
  if (h && (h.level !== 'none' || h.positives.length)) parts.push(hygieneBox(h));
  const tips = tipsFor(curCC());
  if (tips) parts.push(`<button type="button" class="sig-tips-btn" id="pTipsBtn">🛡️ Before you go: common scams & asking the price in ${esc(tips.name)}</button>`);
  box.innerHTML = parts.join('');
  document.getElementById('pTipsBtn')?.addEventListener('click', () => openTips());
  document.getElementById('pSickBtn')?.addEventListener('click', () => openSick());
}

document.getElementById('tipsOpen')?.addEventListener('click', () => openTips());

/* ============================================================ show the cook */
// Full-screen card in Thai / Vietnamese from the user's allergy & diet profile. Fixed phrases (src/lib/phrases.ts): no AI, works offline.

let cookLang: CardLang = 'th';
let cookPreview: Prefs | null = null; // what the open settings form says (before Save)
function openCookCard(lang?: CardLang, preview: Prefs | null = null) {
  cookPreview = preview;
  cookLang = lang ?? (curCC() === 'VN' ? 'vi' : 'th');
  paintCook();
  openDialog('cookDlg');
}
type CookItem = { icon: string; no: boolean; cls: string; local: string[]; en: string[]; ask: { local: string; en: string } | null };
function cookItems(lang: CardLang): CookItem[] {
  const prefs = cookPreview ?? currentPrefs();
  const out: CookItem[] = [];
  const al = prefs.allergies ?? {};
  const rank = { severe: 0, allergy: 1, avoid: 2 } as const;
  for (const a of ALLERGENS.filter((x) => al[x.key]).sort((x, y) => rank[al[x.key]!] - rank[al[y.key]!])) {
    const sev = al[a.key]!;
    const ph = ALLERGEN_PHRASES[a.key];
    out.push({
      icon: alIcon(a.key), no: true, cls: `sev-${sev}`,
      local: [fill(SEVERITY_LINE[sev][lang], ph.name[lang]), ph.hidden[lang]],
      en: [fill(SEVERITY_LINE[sev].en, ph.name.en), ph.hidden.en],
      ask: { local: fill(ASK[lang], ph.name[lang]), en: fill(ASK.en, ph.name.en) },
    });
  }
  for (const d of DIET_STYLES.filter((x) => prefs.diet.includes(x.key))) {
    const ph = DIET_PHRASES[d.key];
    if (!ph) continue;
    out.push({ icon: d.key === 'jay' ? '<span class="jay-flag">เจ</span>' : d.icon, no: d.key.startsWith('no-'), cls: `diet diet-${d.key}`, local: [ph.line[lang]], en: [ph.line.en], ask: { local: fill(ASK[lang], ph.name[lang]), en: fill(ASK.en, ph.name.en) } });
  }
  if (prefs.spice && prefs.spice !== 'hot') {
    out.push({ icon: '🌶️', no: prefs.spice === 'none', cls: `spice spice-${prefs.spice}`, local: [SPICE_PHRASES[prefs.spice][lang]], en: [SPICE_PHRASES[prefs.spice].en], ask: null });
  }
  return out;
}
function paintCook() {
  const lang = cookLang;
  const L = CARD_LANGS.find((x) => x.key === lang)!;
  $('cookLangs').innerHTML = CARD_LANGS.map((x) => `<button type="button" role="tab" aria-selected="${x.key === lang}" data-lang="${x.key}">${esc(x.label)}</button>`).join('');
  const items = cookItems(lang);
  const body = $('cookBody');
  if (!items.length) {
    body.innerHTML = `<div class="ck-empty"><p>Add your allergies, diet and spice level first. The card is then written in Thai or Vietnamese for the cook.</p><button type="button" class="primary wide" id="ckSetup">Set allergies & diet</button></div>`;
    $('ckSetup').onclick = () => { closeDialog('cookDlg'); openPrefs(); };
    $('cookSpeak').hidden = true;
    return;
  }
  const severe = items.some((i) => i.cls === 'sev-severe');
  const t = (k: keyof typeof CARD) => `<span lang="${L.voice}">${esc(CARD[k][lang])}</span>`;
  const asks = items.filter((i) => i.ask);
  body.innerHTML = `
    <h1 class="ck-title" lang="${L.voice}">${esc(CARD.title[lang])}</h1>
    <p class="ck-en ck-en-title">${esc(CARD.title.en)}</p>
    ${severe ? `<div class="ck-severe"><b>⚠️ ${t('severeHead')}</b><span class="ck-en">${esc(CARD.severeHead.en)}</span></div>` : ''}
    <ul class="ck-list">${items.map((i) => `<li class="ck-item ${i.cls}"><span class="ck-ic${i.no ? ' no' : ''}" aria-hidden="true">${i.icon}</span><div>${i.local.map((x, n) => `<p class="ck-loc${n ? ' sub' : ''}" lang="${L.voice}">${esc(x)}</p>`).join('')}<p class="ck-en">${i.en.map(esc).join(' ')}</p></div></li>`).join('')}</ul>
    ${severe ? `<p class="ck-line"><b>${t('clean')}</b><span class="ck-en">${esc(CARD.clean.en)}</span></p>` : ''}
    <p class="ck-line">${t('cantMake')}<span class="ck-en">${esc(CARD.cantMake.en)}</span></p>
    <p class="ck-thanks">🙏 ${t('thanks')}<span class="ck-en">${esc(CARD.thanks.en)}</span></p>
    ${asks.length ? `<section class="ck-ask"><h2>${t('askHead')} <span class="ck-en">${esc(CARD.askHead.en)}</span></h2>
      ${asks.map((i, n) => `<div class="ck-q"><p><span lang="${L.voice}">${esc(i.ask!.local)}</span><span class="ck-en">${esc(i.ask!.en)}</span></p><div class="ck-yn" role="group"><button type="button" class="yes" data-q="${n}"><b lang="${L.voice}">${esc(CARD.yes[lang])}</b><small>${CARD.yes.en}</small></button><button type="button" class="no" data-q="${n}"><b lang="${L.voice}">${esc(CARD.no[lang])}</b><small>${CARD.no.en}</small></button></div></div>`).join('')}
    </section>` : ''}`;
  paintSpeak();
}
/** A th-TH / vi-VN voice, or null (no speechSynthesis, headless, or no voice installed). */
function cookVoice(): SpeechSynthesisVoice | null {
  try {
    if (!('speechSynthesis' in window)) return null;
    const want = CARD_LANGS.find((x) => x.key === cookLang)!.voice.toLowerCase();
    return speechSynthesis.getVoices().find((v) => v.lang.toLowerCase().replace('_', '-').startsWith(want.slice(0, 2)) && v.lang.toLowerCase().replace('_', '-') === want)
      ?? speechSynthesis.getVoices().find((v) => v.lang.toLowerCase().startsWith(want.slice(0, 2))) ?? null;
  } catch {
    return null;
  }
}
function paintSpeak() {
  const b = document.getElementById('cookSpeak');
  if (b) b.hidden = !cookVoice();
}
try { if ('speechSynthesis' in window) speechSynthesis.addEventListener?.('voiceschanged', paintSpeak); } catch { /* no speech */ }
$('cookSpeak').onclick = () => {
  const v = cookVoice();
  if (!v) return paintSpeak();
  try {
    speechSynthesis.cancel();
    const text = [CARD.title[cookLang], ...cookItems(cookLang).flatMap((i) => i.local), CARD.cantMake[cookLang], CARD.thanks[cookLang]].join('. ');
    const u = new SpeechSynthesisUtterance(text);
    u.voice = v;
    u.lang = v.lang;
    u.rate = 0.9;
    speechSynthesis.speak(u);
  } catch { /* ignore */ }
};
$('cookLangs').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-lang]');
  if (!b) return;
  cookLang = b.dataset.lang as CardLang;
  try { speechSynthesis?.cancel(); } catch { /* ignore */ }
  paintCook();
});
// the cook taps Yes / No: highlight the answer for that question
$('cookBody').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>('.ck-yn button');
  if (!b) return;
  b.parentElement!.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
});
$('cookClose').onclick = () => closeDialog('cookDlg');
const currentPrefs = () => prefs;
$('cookDlg').addEventListener('close', () => { cookPreview = null; try { speechSynthesis?.cancel(); } catch { /* ignore */ } });
document.getElementById('cookOpen')?.addEventListener('click', () => {
  // the card shows what is in the form right now (even before Save)
  openCookCard(undefined, { ...prefs, diet: [...document.querySelectorAll<HTMLInputElement>('#dietChecks input:checked')].map((i) => i.value), ...readAllergyForm() });
});
// chat answers link the card as [..](/#card): open it in place instead of a new tab
document.addEventListener('click', (e) => {
  const a = (e.target as HTMLElement).closest<HTMLAnchorElement>('a[href="/#card"], a[href="#card"]');
  if (!a) return;
  e.preventDefault();
  openCookCard();
});

function openTips() {
  const t = tipsFor(curCC()) ?? tipsFor('TH')!;
  $('tipsBody').innerHTML = `<p class="hint">General patterns travellers report in ${esc(t.name)}, not about any one place.</p>
    <ul class="tips-list">${t.tips.map((x) => `<li><b>${esc(x.title)}</b><span>${esc(x.text)}</span></li>`).join('')}</ul>
    <h3>Ask the price first</h3>
    <ul class="phrases">${t.phrases.map((x) => `<li><span class="en">${esc(x.en)}</span><span class="loc">${esc(x.local)}</span><small>${esc(x.say)}</small></li>`).join('')}</ul>`;
  openDialog('tipsDlg');
}

/* ---- food safety: review signals, "I got sick" sheet (static parts work offline), nearby pharmacies ---- */

function hygieneBox(h: Hygiene) {
  const pos = h.positives.length
    ? `<div class="hyg-pos">${h.positives.map((x) => `<span class="tag gem">✓ ${esc(x.label)}${x.count ? ` · ${x.count} reviews` : ' · on Google'}</span>`).join('')}</div>`
    : '';
  const bad = h.level !== 'none'
    ? `<div class="small">${h.count} of ${h.total} reviews from the last 2 years mention ${esc(h.kinds.slice(0, 3).join(', '))}. Stomach bugs have many causes: read them and decide.</div>
      <details class="sig-ev"><summary>Read the reports (${h.quotes.length})</summary>${h.quotes.map((q) => `<blockquote>“${esc(q.text)}”<small>${'★'.repeat(Math.max(1, Math.round(q.rating)))} · ${esc(fmtDate(q.date))}</small></blockquote>`).join('')}</details>`
    : '<div class="small">No recent reviews mention getting sick. Positive signals from 4–5★ reviews:</div>';
  return `<div class="sig-hyg${h.level === 'many' ? ' many' : h.level === 'none' ? ' ok' : ''}">
    <h4>${h.level === 'none' ? '🧼 Hygiene signals' : '🤢 Food-safety reports'}</h4>${bad}${pos}
    <button type="button" class="link-btn" id="pSickBtn">🤒 Got sick? What to do, pharmacy phrases, numbers</button>
  </div>`;
}

type HealthRow = { id: string; kind: string; name: string; local?: string; km: number; walkMin: number; grabMin: number; timeSource: string; hours?: string; phone?: string; emergency?: boolean; maps: string; directions: string };
type NearbyHealth = { pharmacies: HealthRow[]; doctors: HealthRow[] };

document.getElementById('sickOpen')?.addEventListener('click', () => openSick());

function openSick() {
  const g = healthFor(curCC()) ?? healthFor('TH')!;
  const li = (a: string[]) => a.map((x) => `<li>${esc(x)}</li>`).join('');
  $('sickBody').innerHTML = `
    <div class="sick-call">${g.numbers.map((n) => `<a class="sick-num" href="tel:${esc(n.num)}"><b>${esc(n.num)}</b><small>${esc(n.label)}</small></a>`).join('')}</div>
    <h3>Right now</h3>
    <ul class="sick-list">${li(SICK_NOW)}</ul>
    <p class="sick-ors">🧂 ${esc(g.ors)}</p>
    <h3>Show this at the pharmacy</h3>
    <p class="hint">Tap a phrase to show it big.</p>
    <ul class="phrases sick-phrases">${g.phrases.map((x) => `<li tabindex="0" role="button"><span class="en">${esc(x.en)}</span><span class="loc">${esc(x.local)}</span><small>${esc(x.say)}</small></li>`).join('')}</ul>
    <h3>Nearest pharmacies & hospitals</h3>
    <div id="sickNearby"></div>
    <h3>See a doctor if</h3>
    <ul class="sick-list warn">${li(SEE_DOCTOR)}</ul>
    <details class="sick-tips"><summary>Eating safely in ${esc(g.name)}: ice, fruit, water, street food</summary>
      <ul class="tips-list">${g.tips.map((t) => `<li><b>${t.icon} ${esc(t.title)}</b><span>${esc(t.text)}</span></li>`).join('')}</ul>
    </details>
    <p class="hint">General travel advice, not medical advice. In an emergency call ${esc(g.numbers[0].num)}.</p>`;
  for (const el of $('sickBody').querySelectorAll<HTMLElement>('.sick-phrases li')) {
    const t = () => el.classList.toggle('big');
    el.onclick = t;
    el.onkeydown = (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); t(); } };
  }
  openDialog('sickDlg');
  loadNearbyHealth();
}

function healthRowsHtml(title: string, rows: HealthRow[]) {
  if (!rows.length) return '';
  const t = travel();
  return `<h4 class="sick-h4">${title}</h4><ul class="sick-places">${rows.map((r) => {
    const time = t === 'drive' ? `${ICON.car} ~${r.grabMin} min` : t === 'both' ? `${ICON.walk} ${r.walkMin} min · ${ICON.car} ~${r.grabMin} min` : `${ICON.walk} ${r.walkMin} min${r.walkMin > 25 ? ` · ${ICON.car} ~${r.grabMin} min` : ''}`;
    return `<li><div><b>${esc(r.name)}</b>${r.local ? ` <small class="muted">${esc(r.local)}</small>` : ''}
      <div class="small">${r.kind === 'hospital' ? 'Hospital' : r.kind === 'clinic' ? 'Clinic' : 'Pharmacy'}${r.emergency ? ' · ER' : ''} · ${time}${r.timeSource === 'estimate' ? ' (approx.)' : ''} · ${r.km.toFixed(1)} km</div>
      ${r.hours ? `<div class="small muted">${esc(r.hours)}</div>` : ''}</div>
      <div class="sick-acts"><a class="pill" href="${esc(r.directions)}" target="_blank" rel="noopener">Directions</a>${r.phone ? `<a class="pill" href="tel:${esc(r.phone.replace(/[^\d+]/g, ''))}">Call</a>` : ''}</div></li>`;
  }).join('')}</ul>`;
}

async function loadNearbyHealth() {
  const box = document.getElementById('sickNearby');
  if (!box) return;
  if (!loc) { box.innerHTML = '<p class="hint">Set your location (top left) to see the nearest ones.</p>'; return; }
  const k = `${loc.lat.toFixed(3)},${loc.lon.toFixed(3)}`;
  const prev = store.get<{ k: string; at: number; d: NearbyHealth } | null>('nearbyHealth', null);
  const paint = (d: NearbyHealth, note = '') => {
    box.innerHTML = `${healthRowsHtml('Pharmacies', d.pharmacies)}${healthRowsHtml('Hospitals & clinics', d.doctors)}${!d.pharmacies.length && !d.doctors.length ? '<p class="hint">None found within 3 km on OpenStreetMap. Ask your hotel or call the number above.</p>' : ''}
      <p class="hint">From OpenStreetMap (within 3 km), may be incomplete; hours can be out of date.${note}</p>`;
  };
  if (prev?.k === k) paint(prev.d, navigator.onLine ? '' : ' Saved list (you are offline).');
  if (!navigator.onLine) { if (prev?.k !== k) box.innerHTML = '<p class="hint">You are offline: the list of nearby places loads when you are back online. Tips, phrases and numbers above work offline.</p>'; return; }
  if (prev?.k !== k) box.innerHTML = '<p class="muted"><span class="spinner"></span> Finding pharmacies & hospitals near you…</p>';
  try {
    const d = await api<NearbyHealth>(`/api/nearby-health?lat=${loc.lat}&lon=${loc.lon}`, undefined, 40_000);
    store.set('nearbyHealth', { k, at: Date.now(), d });
    if (document.getElementById('sickNearby') === box) paint(d);
  } catch (e: any) {
    if (prev?.k !== k) box.innerHTML = `<p class="hint">Could not load nearby places: ${esc(e?.message ?? String(e))}</p>`;
  }
}

/* ---- air quality chip (Explore header) + Indoor / AC mode ---- */

type Air = { aqi: number; pm25: number | null; band: string; label: string; time: string };
let air: Air | null = store.get<{ k: string; at: number; a: Air } | null>('air', null)?.a ?? null;
let indoorMode: boolean = store.get('indoorMode', false);
let airLoading = '';

async function loadAir() {
  if (!loc || !key) return renderAirChip();
  const k = `${loc.lat.toFixed(2)},${loc.lon.toFixed(2)}`;
  const prev = store.get<{ k: string; at: number; a: Air } | null>('air', null);
  if (prev?.k === k) air = prev.a;
  else air = null;
  renderAirChip();
  if ((prev?.k === k && Date.now() - prev.at < 30 * 60_000) || airLoading === k || !navigator.onLine) return;
  airLoading = k;
  try {
    const r = await api<{ air: Air | null }>(`/api/air?lat=${loc.lat}&lon=${loc.lon}`, undefined, 15_000);
    if (r.air) { air = r.air; store.set('air', { k, at: Date.now(), a: r.air }); }
  } catch { /* chip stays hidden: never show a guess */ }
  airLoading = '';
  renderAirChip();
  renderAll();
}

const airHigh = () => !!air && air.aqi >= 101;

function renderAirChip() {
  const b = document.getElementById('aqiBtn');
  if (!b) return;
  b.hidden = !air;
  if (!air) return;
  b.className = `pill aqi aqi-${air.band}`;
  b.innerHTML = `<span class="aqi-dot" aria-hidden="true"></span><span class="aqi-word">AQI </span>${air.aqi}`;
  b.setAttribute('aria-label', `Air quality ${air.aqi}, ${air.label}. Details`);
}
document.getElementById('aqiBtn')?.addEventListener('click', () => openAir());

function openAir() {
  if (!air) return;
  const when = air.time ? new Date(air.time).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : '';
  $('airBody').innerHTML = `
    <div class="aqi-big aqi-${air.band}"><b>${air.aqi}</b><div><span>${esc(air.label)}</span><small>US AQI${air.pm25 != null ? ` · PM2.5 ${air.pm25} µg/m³` : ''}${when ? ` · ${when} local` : ''}</small></div></div>
    <div class="aqi-scale" aria-hidden="true"><i class="aqi-good">0–50</i><i class="aqi-moderate">51–100</i><i class="aqi-sensitive">101–150</i><i class="aqi-unhealthy">151–200</i><i class="aqi-very-unhealthy">201+</i></div>
    <ul class="tips-list">${AQI_TIPS.map((t) => `<li><span>${esc(t)}</span></li>`).join('')}</ul>
    <label class="switch"><input type="checkbox" id="indoorToggle" ${indoorMode ? 'checked' : ''} /> <span>🏠 Prefer indoor / AC places in Explore</span></label>
    <p class="hint">A guess from Google's category and name: hides markets, street stalls, rooftops and gardens, and lists cafés, malls and restaurants first. Check photos to be sure.${airHigh() ? ' On while AQI is over 100 unless you turn it off.' : ''}</p>
    <p class="hint">Open-Meteo model estimate for your area (~2 km), not a street sensor. Updates every 30 min.</p>`;
  const t = $('indoorToggle') as HTMLInputElement;
  t.onchange = () => setIndoor(t.checked);
  openDialog('airDlg');
}

/** Effective mode: the user's toggle, or automatically on when AQI ≥ 101 (until they turn it off for this reading). */
function indoorOn() {
  const off = store.get<string>('indoorOff', '');
  return indoorMode || (airHigh() && off !== airKey());
}
const airKey = () => (air ? `${air.time}|${loc?.lat.toFixed(2)}` : '');
function setIndoor(on: boolean) {
  if (airHigh()) {
    store.set('indoorOff', on ? '' : airKey());
    if (!on) indoorMode = false;
  } else indoorMode = on;
  store.set('indoorMode', indoorMode);
  renderAll();
}
/** Hides likely-outdoor places, then lists likely-indoor ones first (order kept within each group). */
function indoorRank(list: Place[]): Place[] {
  const g = list.map((p) => ({ p, v: indoorGuess(p) })).filter((x) => x.v !== false);
  return [...g.filter((x) => x.v === true), ...g.filter((x) => x.v == null)].map((x) => x.p);
}
function paintIndoorHint() {
  const el = document.getElementById('indoorHint');
  if (!el) return;
  el.hidden = !indoorOn() || !places.length;
  if (el.hidden) return;
  el.innerHTML = `<b>🏠 Indoor / AC first${airHigh() ? ` · AQI ${air!.aqi}` : ''}</b><small>A guess from Google's category and name: markets, street stalls, rooftops and gardens are hidden. Not a guarantee.</small>`;
}

/** Photos, hours, menu & reviews from Google. Can be slow (the scraper sometimes takes 30 s+), so say so and allow a retry. */
async function loadProfile(p: Place) {
  $('pMore').innerHTML = `<div class="card"><div class="muted" id="pLoadNote"><span class="spinner"></span> Loading photos, hours & menu from Google…</div><div class="skeleton"></div><div class="skeleton" style="width:70%"></div><div class="skeleton" style="width:50%"></div></div>`;
  const slow = setTimeout(() => {
    const n = document.getElementById('pLoadNote');
    if (n && currentPlace?.id === p.id) n.innerHTML = `<span class="spinner"></span> Google is slow right now, still trying… (the AI check above works independently)`;
  }, 9000);
  try {
    const pr = await api<Profile>(`/api/place?id=${encodeURIComponent(p.id)}`, undefined, 60_000);
    clearTimeout(slow);
    if (currentPlace?.id !== p.id) return;
    if (trustView.id === p.id) { trustView.hist = pr.histogram ?? null; trustView.rating = pr.rating ?? p.rating; renderTrust(p); }
    renderProfile(p, pr);
    const r = await api<{ reviews: NonNullable<Profile['reviewList']> }>(`/api/place?id=${encodeURIComponent(p.id)}&part=reviews`).catch(() => null);
    if (currentPlace?.id !== p.id) return;
    pr.reviewList = r?.reviews ?? [];
    renderProfile(p, pr);
  } catch (e: any) {
    clearTimeout(slow);
    if (currentPlace?.id === p.id) {
      $('pMore').innerHTML = `<div class="card"><p class="diet-no">${esc(e.message)}</p><button class="ghost" id="pRetry">Try again</button></div>`;
      $('pRetry').onclick = () => loadProfile(p);
    }
  }
}

function renderActions(p: Place, pr: Profile | null) {
  const dir = pr?.directionsUrl ?? `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(p.name)}&destination_place_id=${encodeURIComponent(p.id)}`;
  const maps = pr?.mapsUrl ?? p.mapsUrl;
  const web = pr?.website ?? p.website;
  const items = [
    `<a class="act primary-act" href="${esc(dir)}" target="_blank" rel="noopener"><span class="bubble">${ICON.nav}</span>Directions</a>`,
    `<button class="act" id="aAi"><span class="bubble">${ICON.spark}</span>AI check</button>`,
    `<button class="act" data-ask-name="${esc(p.name)}" data-ask-url="${esc(maps)}"><span class="bubble"><svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2Z"/></svg></span>Ask AI</button>`,
    pr?.phone ? `<a class="act" href="tel:${esc(pr.phone.replace(/\s/g, ''))}"><span class="bubble">${ICON.phone}</span>Call</a>` : '',
    web ? `<a class="act" href="${esc(web)}" target="_blank" rel="noopener"><span class="bubble">${ICON.globe}</span>Website</a>` : '',
    `<a class="act" href="${esc(maps)}" target="_blank" rel="noopener"><span class="bubble">${ICON.pin}</span>Google</a>`,
    `<button class="act" id="aCook"><span class="bubble" aria-hidden="true">🪪</span>Cook card</button>`,
    `<button class="act" id="aShare"><span class="bubble">${ICON.share}</span>Share</button>`,
  ].filter(Boolean);
  $('pActions').innerHTML = items.join('');
  edgeFade($('pActions'));
  $('aAi').onclick = () => runAi(p);
  $('aCook').onclick = () => openCookCard();
  const share = document.getElementById('aShare');
  if (share) share.onclick = async () => {
    if (navigator.share) await navigator.share({ title: p.name, url: maps }).catch(() => {});
    else await navigator.clipboard.writeText(maps).catch(() => {});
  };
}

function renderAiBlock(p: Place) {
  const box = $('pAi');
  const a = analyses[p.id];
  if (a) {
    box.innerHTML = `<div class="card"><h2>AI check</h2><div class="analysis" id="pAnalysis"></div></div>`;
    renderAnalysis($('pAnalysis'), a);
    return;
  }
  box.innerHTML = `<button class="ai-cta" id="aiCta">${ICON.spark}<span><b>Check real prices, diet & fake reviews</b><small>Reads menu photos · cost per person in ${esc(localCurrency())} & ${esc(prefs.homeCurrency)} · ~15 s</small></span></button>`;
  $('aiCta').onclick = () => runAi(p);
}

const running = new Set<string>();
async function runAi(p: Place) {
  const box = $('pAi');
  if (analyses[p.id] || running.has(p.id)) {
    box.scrollIntoView({ behavior: 'smooth', block: 'start' });
    return;
  }
  running.add(p.id);
  box.innerHTML = `<div class="card"><div><span class="spinner"></span> Reading the menu photos, reviews and Chinese travellers' notes…</div><div class="skeleton"></div><div class="skeleton" style="width:60%"></div></div>`;
  box.scrollIntoView({ behavior: 'smooth', block: 'center' });
  try {
    const slow = setTimeout(() => {
      const c = box.querySelector('.card > div');
      if (c && currentPlace?.id === p.id) c.innerHTML = `<span class="spinner"></span> Google is slow right now, still working… (up to a minute)`;
    }, 25_000);
    const a = await api<Analysis>('/api/analyze', { placeId: p.id, prefs, query: lastQuery }, 120_000).finally(() => clearTimeout(slow));
    putAnalysis(p.id, a);
    if (a.trust) rememberTrust(p.id, a.trust);
    if (currentPlace?.id === p.id) { if (a.trust) { trustView.trust = a.trust; renderTrust(p); } renderAiBlock(p); if (a.closure || a.scam || a.hygiene) renderSignals(p, a.closure, a.scam, a.hygiene); }
    renderAll();
  } catch (e: any) {
    if (currentPlace?.id === p.id) {
      box.innerHTML = `<div class="card"><p class="diet-no">${esc(e.message)}</p><button class="ghost" id="aiRetry">Try again</button></div>`;
      $('aiRetry').onclick = () => runAi(p);
    }
  } finally {
    running.delete(p.id);
  }
}

function renderProfile(p: Place, pr: Profile) {
  if (pr.photos.length && $('pGallery').children.length < 2) $('pGallery').innerHTML = pr.photos.slice(0, 10).map((u, i) => `<img src="${esc(u)}" alt="" ${i ? 'loading="lazy"' : ''}>`).join('');
  if (pr.openState || pr.busy?.now) {
    const isOpen = /^open|closes/i.test(pr.openState) && !/^closed/i.test(pr.openState);
    $('pOpen').innerHTML = `${pr.openState ? `<span class="${isOpen ? 'open' : 'closed'}">${esc(pr.openState)}</span>` : ''}${pr.busy?.now ? `<span>· ${esc(pr.busy.now)} now</span>` : ''}`;
  }
  renderActions(p, pr);
  const total = pr.histogram.reduce((s, h) => s + h.amount, 0);
  const today = DAYS[new Date().getDay()];
  const nowH = new Date().getHours();
  const cur = localCurrency();
  const parts: string[] = [];

  if (pr.priceDistribution.length) {
    parts.push(`<div class="card"><h4>What visitors spend per person</h4><div class="bars">${pr.priceDistribution
      .map((d) => {
        const [lo, hi] = (d.price.replace(/,/g, '').match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
        const hlo = lo != null ? toHome(lo, cur) : null;
        const hhi = hi != null ? toHome(hi, cur) : null;
        const home = hlo == null || cur === prefs.homeCurrency ? '' : hhi == null ? `≈ ${money(hlo, prefs.homeCurrency)}+` : lo <= 1 ? `≈ up to ${money(hhi, prefs.homeCurrency)}` : `≈ ${money(hlo, prefs.homeCurrency)}–${money(hhi, prefs.homeCurrency)}`;
        return `<div class="bar"><span>${esc(d.price)}${home ? `<small>${esc(home)}</small>` : ''}</span><div class="track"><i style="width:${Math.round(d.percentage)}%"></i></div><span>${Math.round(d.percentage)}%</span></div>`;
      })
      .join('')}</div></div>`);
  }
  if (total) {
    const five = (pr.histogram.find((h) => h.stars === 5)?.amount ?? 0) / total;
    const one = (pr.histogram.find((h) => h.stars === 1)?.amount ?? 0) / total;
    const warn = five > 0.9 && total > 50 ? '⚠️ Suspiciously perfect: over 90% are 5★' : five > 0.75 && one > 0.08 ? '⚠️ Polarised ratings, a common sign of bought reviews' : '✓ Natural-looking rating spread';
    parts.push(`<div class="card"><h4>Ratings (${total.toLocaleString()})</h4><div class="bars">${[5, 4, 3, 2, 1]
      .map((s) => {
        const n = pr.histogram.find((h) => h.stars === s)?.amount ?? 0;
        return `<div class="bar stars"><span>${s} ★</span><div class="track"><i style="width:${(n / total) * 100}%"></i></div><span>${Math.round((n / total) * 100)}%</span></div>`;
      })
      .join('')}</div><div class="small">${warn}</div></div>`);
  }
  if (pr.busy?.today.length) {
    const max = Math.max(...pr.busy.today.map((b) => b.score), 1);
    parts.push(`<div class="card"><h4>How busy today</h4><div class="busy">${pr.busy.today
      .map((b) => `<i class="${Math.floor((parseClock(b.time) ?? -60) / 60) === nowH ? 'now' : ''}" style="height:${Math.max(4, (b.score / max) * 100)}%" title="${esc(b.time)}"></i>`)
      .join('')}</div><div class="small">${esc([pr.busy.now ? `Now: ${pr.busy.now}` : '', pr.busy.spend ?? ''].filter(Boolean).join(' · '))}</div></div>`);
  }
  if (pr.hours) {
    parts.push(`<div class="card"><h4>Opening hours</h4><div class="hours">${DAYS.slice(1).concat(DAYS[0])
      .map((d) => `<span class="${d === today ? 'today' : ''}">${d[0].toUpperCase() + d.slice(1, 3)}</span><span class="${d === today ? 'today' : ''}">${esc(pr.hours![d] ?? '—')}</span>`)
      .join('')}</div></div>`);
  }
  if (pr.highlights.length) parts.push(`<div class="card"><h4>Highlights</h4><div class="hl">${pr.highlights.map((h) => `<span class="tag">${esc(h)}</span>`).join('')}</div></div>`);
  if (pr.menuImages.length) {
    parts.push(`<div class="card"><h4>Menu photos</h4><div class="strip">${pr.menuImages.map((u) => `<a href="${esc(u)}" target="_blank" rel="noopener"><img src="${esc(u)}" alt="Menu" loading="lazy"></a>`).join('')}</div></div>`);
  }
  if (!pr.reviewList) parts.push(`<div class="card"><h4>Reviews</h4><div class="skeleton"></div><div class="skeleton" style="width:80%"></div></div>`);
  else if (pr.reviewList.length) {
    parts.push(`<div class="card"><h4>Reviews</h4>${pr.reviewList
      .map((r) => `<div class="review"><div><span class="star">${'★'.repeat(Math.round(r.rating))}</span><span class="small"> ${esc(r.date?.slice(0, 10) ?? '')}</span></div>${r.text ? `<div>${esc(r.text)}</div>` : ''}<div class="who">${r.localGuide ? 'Local Guide · ' : ''}${r.reviewerReviews} reviews${r.pricePerPerson ? ` · paid ${esc(r.pricePerPerson)}/person` : ''}${r.meal ? ` · ${esc(r.meal)}` : ''}</div>${r.photos.length ? `<div class="strip photos">${r.photos.map((u) => `<img src="${esc(u)}" alt="" loading="lazy">`).join('')}</div>` : ''}</div>`)
      .join('')}<a href="${esc(pr.mapsUrl)}" target="_blank" rel="noopener" class="small">All reviews on Google Maps →</a></div>`);
  }
  parts.push(`<div class="card"><div class="addr">${ICON.pin}<span>${esc(pr.address)}</span></div>${pr.phone ? `<div class="addr">${ICON.phone}<a href="tel:${esc(pr.phone.replace(/\s/g, ''))}">${esc(pr.phone)}</a></div>` : ''}</div>`);
  $('pMore').innerHTML = parts.join('');
}

function pricedList(items: Priced[], cur: string) {
  return items.length ? `<ul class="ul">${items.map((i) => `<li>${esc(i.name)}${i.price != null ? ` · ${both(i.price, cur)}` : ''}</li>`).join('')}</ul>` : '';
}

/** One menu line: allergen chips (listed solid, likely dashed) and, if it clashes with the profile, a red "contains / likely contains" line. */
function menuRow(i: Analysis['menu']['items'][number], c: ReturnType<typeof conflictsFor>, cur: string) {
  const shown = [...i.tags.filter((t) => TAG_LABEL[t]).map((t) => [t, false] as const), ...(i.likely ?? []).filter((t) => TAG_LABEL[t] && !i.tags.includes(t)).map((t) => [t, true] as const)].slice(0, 7);
  const other = i.tags.filter((t) => !TAG_LABEL[t]).slice(0, 1);
  const cls = c.contains.length ? 'mx-bad' : c.likely.length ? 'mx-likely' : '';
  const why = [c.contains.length ? `Contains ${c.contains.join(', ')}` : '', c.likely.length ? `likely contains ${c.likely.join(', ')}` : ''].filter(Boolean).join(' · ');
  return `<li class="${cls}" data-s="${esc((i.name + ' ' + [...i.tags, ...(i.likely ?? [])].join(' ')).toLowerCase())}"><span>${esc(i.name)}
    ${shown.length || other.length ? `<span class="mchips">${other.map((t) => `<span class="mchip">${esc(t)}</span>`).join('')}${shown.map(([t, l]) => `<span class="mchip${l ? ' likely' : ''}" title="${l ? 'likely (usual recipe, not on the menu)' : 'listed on the menu'}">${esc(TAG_LABEL[t])}${l ? '?' : ''}</span>`).join('')}</span>` : ''}
    ${why ? `<span class="mx-why">${c.severe ? '⚠️ ' : ''}${esc(why[0].toUpperCase() + why.slice(1))}</span>` : ''}${c.spicy ? `<span class="mx-spicy">🌶️ Spicy: ask for ไม่เผ็ด</span>` : ''}</span><span class="price">${i.price != null ? both(i.price, cur) : ''}</span></li>`;
}

function renderAnalysis(box: HTMLElement, a: Analysis) {
  const cur = a.currency;
  const prof = { diet: prefs.diet, allergies: prefs.allergies ?? {}, spice: prefs.spice };
  const rows = a.menu.items.map((i) => ({ i, c: conflictsFor(prof, i.tags, i.likely ?? []) }));
  const nClash = rows.filter(({ c }) => c.contains.length || c.likely.length).length;
  const sev = severeOnes(prof);
  const spiceNote = (prefs.spice === 'none' || prefs.spice === 'mild') && curCC() === 'TH' && !a.diet.warnings?.some((w) => /spicy/i.test(w));
  const dietIcon = ({ yes: '✅', partly: '⚠️', no: '⛔', unknown: '❔' } as Record<string, string>)[a.diet.fits] ?? '❔';
  const typicalHome = toHome(a.cost.typical, cur);
  const photos = a.photos.visitors.slice(0, 10);
  box.innerHTML = `
    <div class="verdict"><span class="tag v-${a.verdict}">${esc(a.verdict.replace('-', ' ').toUpperCase())}</span> ${esc(a.headline)}</div>
    <div>
      <h4>Cost per person</h4>
      <div><span class="big2">${a.cost.typical ? money(a.cost.typical, cur) : '?'}</span><span class="home">${typicalHome != null && cur !== prefs.homeCurrency ? `≈ ${money(typicalHome, prefs.homeCurrency)}` : ''}</span></div>
      <div class="small">Range ${money(a.cost.low, cur)}–${money(a.cost.high, cur)}${a.cost.includesExtras ? ' · incl. service & VAT' : ''}${a.cost.extrasNote ? ` · ${esc(a.cost.extrasNote)}` : ''}</div>
      ${a.cost.typicalOrder.length ? `<div class="small">Typical order: ${a.cost.typicalOrder.map((i) => `${esc(i.name)}${i.price ? ` ${money(i.price, cur)}` : ''}`).join(', ')}</div>` : ''}
      ${a.priceLevel ? `<div class="small price-level${a.priceLevel.ratio >= 1.5 ? ' pl-high' : ''}" title="${esc(a.priceLevel.examples.map((x) => `${x.name}: ${money(x.price, cur)} (typical local ${money(x.typical, cur)})`).join('\n'))}">⚖️ ${esc(a.priceLevel.label)} · ${a.priceLevel.matched} dishes compared</div>` : ''}
    </div>
    ${hasProfile(prof) ? `<div><h4>Your diet & allergies</h4><div class="diet-${a.diet.fits}">${dietIcon} ${esc(a.diet.note)}</div>
      ${a.diet.warnings?.length ? `<ul class="al-warn">${a.diet.warnings.map((w) => `<li>${esc(w)}</li>`).join('')}</ul>` : ''}
      ${spiceNote ? `<ul class="al-warn"><li>In Thailand "not spicy" usually still means a bit spicy. Show your card: ไม่เผ็ดเลย (not spicy at all).</li></ul>` : ''}
      ${a.diet.safe.length ? `<div class="small" style="margin-top:6px">${sev.length ? 'Lower-risk picks (still ask the cook)' : 'Safe picks'}</div>${pricedList(a.diet.safe.slice(0, 6), cur)}` : ''}
      ${Object.keys(prof.allergies).length || prof.diet.length ? `<button type="button" class="ghost cook-inline" data-cook="1">🪪 Show the cook card</button>` : ''}
      ${a.diet.avoid.length ? `<div class="small diet-no">Avoid: ${a.diet.avoid.map(esc).join(', ')}</div>` : ''}</div>` : ''}
    ${lastQuery ? `<div><h4>Fits “${esc(lastQuery)}” · ${a.match.score}/100</h4><div class="meter"><i style="width:${a.match.score}%"></i></div><div class="small">${esc(a.match.note)}</div>${pricedList(a.match.items.slice(0, 4), cur)}</div>` : ''}
    ${a.mustOrder.length ? `<div><h4>Order this</h4><ul class="ul">${a.mustOrder.map((m) => `<li><b>${esc(m.name)}</b>${m.price != null ? ` · ${both(m.price, cur)}` : ''}<div class="small">${esc(m.why)}</div></li>`).join('')}</ul></div>` : ''}
    <div><h4>Trust ${a.trust.score}/100</h4><div class="meter"><i style="width:${a.trust.score}%;background:${a.trust.score >= 70 ? 'var(--good)' : a.trust.score >= 45 ? 'var(--warn)' : 'var(--bad)'}"></i></div>
      <div class="small">${esc(a.trust.note)}</div>${a.trust.flags.length ? `<ul class="ul small">${a.trust.flags.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>` : ''}</div>
    ${a.chinese ? `<div class="zh"><h4>中文 Chinese travellers · ${a.chinese.mentions} notes</h4>${esc(a.chinese.summary)}${a.chinese.dishes.length ? `<div class="small">They recommend: ${a.chinese.dishes.map(esc).join(', ')}</div>` : ''}${a.chinese.warnings.length ? `<div class="small diet-no">${a.chinese.warnings.map(esc).join(' · ')}</div>` : ''}</div>` : ''}
    ${a.reddit ? `<div class="rd"><h4>Reddit · ${a.reddit.mentions} thread${a.reddit.mentions === 1 ? '' : 's'}${a.reddit.positive || a.reddit.negative ? ` · <span class="diet-yes">${a.reddit.positive}👍</span> <span class="diet-no">${a.reddit.negative}👎</span>` : ''}</h4>${esc(a.reddit.summary)}${a.reddit.dishes.length ? `<div class="small">They recommend: ${a.reddit.dishes.map(esc).join(', ')}</div>` : ''}${a.reddit.warnings.length ? `<div class="small diet-no">${a.reddit.warnings.map(esc).join(' · ')}</div>` : ''}
      <ul class="ul small">${a.reddit.threads.map((t) => `<li><a href="${esc(t.url)}" target="_blank" rel="noopener noreferrer">${esc(t.title)}</a> <span class="mu">r/${esc(t.sub)}${t.date ? ` · ${esc(t.date.slice(0, 7))}` : ''} · ${t.stance === 'positive' ? '👍' : t.stance === 'negative' ? '👎' : '±'}</span></li>`).join('')}</ul></div>` : ''}
    ${a.redFlags.length ? `<div><h4>Red flags</h4><ul class="ul">${a.redFlags.map((f) => `<li>${esc(f)}</li>`).join('')}</ul></div>` : ''}
    ${a.goodToKnow.length ? `<div><h4>Good to know</h4><ul class="ul">${a.goodToKnow.map((f) => `<li>${esc(f)}</li>`).join('')}</ul></div>` : ''}
    ${photos.length ? `<div><h4>Visitors' photos</h4><div class="strip">${photos.map((u) => `<img src="${esc(u)}" loading="lazy" alt="">`).join('')}</div></div>` : ''}
    ${a.menu.items.length ? `<details${nClash && hasProfile(prof) ? ' open' : ''}><summary>Full menu · ${a.menu.items.length} items${nClash ? ` · <span class="mx-count">${nClash} clash with your profile</span>` : ''}</summary>
      ${a.menu.priceNotes ? `<div class="small">${esc(a.menu.priceNotes)}</div>` : ''}
      <input class="menu-search" placeholder="Search the menu: chocolate, coffee, chicken…">
      ${nClash ? `<div class="small mx-legend"><span class="mchip">listed</span> on the menu · <span class="mchip likely">likely</span> usual recipe, not on the menu (estimate)</div>` : ''}
      <ul class="menu-list">${rows.map(({ i, c }) => menuRow(i, c, cur)).join('')}</ul></details>` : ''}
    <div class="small">AI cost of this check: $${a.costUsd.toFixed(3)}</div>`;
  box.querySelector<HTMLButtonElement>('[data-cook]')?.addEventListener('click', () => openCookCard());
  const ms = box.querySelector('.menu-search') as HTMLInputElement | null;
  ms?.addEventListener('input', () => {
    const q = ms.value.toLowerCase();
    box.querySelectorAll<HTMLElement>('.menu-list li').forEach((x) => (x.hidden = !!q && !x.dataset.s!.includes(q)));
  });
}

async function checkTop() {
  // The 10 best still-unchecked places in the current filtered + sorted order, 4 at a time.
  const list = applyFilters(places).filter((p) => !analyses[p.id]).slice(0, 10);
  if (!list.length) return;
  const btn = $('checkTop') as HTMLButtonElement;
  const label = btn.innerHTML;
  btn.disabled = true;
  let done = 0;
  const tick = () => (btn.innerHTML = `<span class="spinner"></span> Checked ${done}/${list.length}…`);
  tick();
  const queue = [...list];
  await Promise.all([0, 1, 2, 3].map(async () => {
    for (let p = queue.shift(); p; p = queue.shift()) {
      try {
        putAnalysis(p.id, await api<Analysis>('/api/analyze', { placeId: p.id, prefs, query: lastQuery }));
        renderAll();
      } catch {
        /* keep going */
      }
      done++;
      tick();
    }
  }));
  btn.disabled = false;
  btn.innerHTML = label;
  if (filters.sort === 'smart' && filters.sortDir == null) {
    filters.sort = 'ai';
    saveFilters();
  }
}

/* ==================================================================== map */

type Leaflet = typeof import('leaflet');
let L: Leaflet | null = null;
let map: import('leaflet').Map | null = null;
let markerLayer: import('leaflet').LayerGroup | null = null;
let meMarker: import('leaflet').Marker | null = null;
let radius: import('leaflet').Circle | null = null;

async function ensureMap() {
  if (map) {
    map.invalidateSize();
    return;
  }
  const mod: any = await import('leaflet');
  L = (mod.default ?? mod) as Leaflet;
  if (!document.querySelector('link[data-leaflet]')) {
    const link = Object.assign(document.createElement('link'), { rel: 'stylesheet', href: '/vendor/leaflet-1.9.4.css' });
    link.dataset.leaflet = '1';
    document.head.append(link);
    await new Promise((r) => { link.onload = link.onerror = r; });
  }
  const c = loc ?? { lat: 18.7883, lon: 98.9853 };
  map = L.map('map', { zoomControl: false, attributionControl: true }).setView([c.lat, c.lon], 15);
  const dark = matchMedia('(prefers-color-scheme: dark)').matches;
  // OSM's own tiles: free with attribution (CARTO now needs a key). Dark mode = CSS-inverted tiles.
  // OSM blocks tiles without a Referer; the server's Referrer-Policy is same-origin, so send our origin for tiles only.
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '© OpenStreetMap', referrerPolicy: 'strict-origin-when-cross-origin' } as L.TileLayerOptions).addTo(map);
  $('map').classList.toggle('dark-tiles', dark);
  markerLayer = L.layerGroup().addTo(map);
  map.on('moveend', () => {
    if (!searchCenter || !lastQuery || !map) return;
    const ctr = map.getCenter();
    $('searchArea').hidden = haversine(searchCenter, { lat: ctr.lat, lon: ctr.lng }) < 400;
  });
  map.on('click', () => ($('mapCard').hidden = true));
  setTimeout(() => map?.invalidateSize(), 50);
}

function renderMarkers() {
  if (!map || !L || !markerLayer) return;
  const Lf = L;
  markerLayer.clearLayers();
  if (loc) {
    if (meMarker) meMarker.setLatLng([loc.lat, loc.lon]);
    else meMarker = Lf.marker([loc.lat, loc.lon], { icon: Lf.divIcon({ className: '', html: '<div class="me"></div>', iconSize: [18, 18], iconAnchor: [9, 9] }), interactive: false, zIndexOffset: 1000 }).addTo(map);
  }
  radius?.remove();
  radius = null;
  const maxM = maxMetersOf(filters);
  if (loc && maxM) radius = Lf.circle([loc.lat, loc.lon], { radius: maxM, color: matchMedia('(prefers-color-scheme: dark)').matches ? '#f3f1ec' : '#141412', weight: 1, dashArray: '4 4', fillOpacity: 0.04, interactive: false }).addTo(map);
  applyFilters(places).filter((p) => p.lat).slice(0, 60).forEach((p, i) => {
    const a = analyses[p.id];
    const cls = a ? (a.verdict === 'must-go' || a.verdict === 'good' ? 'good' : a.verdict === 'ok' ? 'ok' : 'skip') : '';
    const icon = Lf.divIcon({ className: '', html: `<div class="pin ${cls}"><span>${i + 1}</span></div>`, iconSize: [30, 30], iconAnchor: [15, 30] });
    const m = Lf.marker([p.lat, p.lon], { icon, title: p.name }).addTo(markerLayer!);
    m.on('click', (e) => {
      Lf.DomEvent.stopPropagation(e as any);
      const card = $('mapCard');
      card.innerHTML = '';
      card.append(rowEl(p, i));
      card.hidden = false;
    });
  });
}

function fitMap() {
  if (!map || !L) return;
  if (radius) return void map.fitBounds(radius.getBounds(), { padding: [20, 20] });
  const pts = applyFilters(places).filter((p) => p.lat).slice(0, 25).map((p) => [p.lat, p.lon] as [number, number]);
  if (loc) pts.push([loc.lat, loc.lon]);
  if (pts.length > 1) map.fitBounds(L.latLngBounds(pts), { padding: [40, 40], maxZoom: 16 });
}

/* ================================================================= saved */

function renderSavedCount() {
  const n = Object.keys(saved).length;
  $('savedCount').textContent = n ? String(n) : '';
  $('savedCount').hidden = !n;
}
function renderSaved() {
  const ul = $('savedList');
  ul.innerHTML = '';
  const list = Object.values(saved);
  list.forEach((p) => ul.append(rowEl(p)));
  $('savedEmpty').hidden = list.length > 0;
}

/* ================================================================== chat */

function bubble(role: 'user' | 'bot' | 'step', html: string) {
  const d = document.createElement('div');
  d.className = `msg ${role}`;
  d.innerHTML = html;
  $('chat').append(d);
  return d;
}
/**
 * Bring a chat message into view above the fixed ask bar + tab bar (CSS scroll-margin keeps it clear
 * of them). A long answer is shown from its start so it can be read top-down; a short one is shown whole.
 */
function reveal(el: Element | null, smooth = true) {
  if (!el) return;
  const room = window.innerHeight - (document.querySelector('.askbar')?.getBoundingClientRect().height ?? 0) - 160;
  const long = (el as HTMLElement).offsetHeight > room;
  el.scrollIntoView({ block: long ? 'start' : 'end', behavior: smooth ? 'smooth' : 'auto' });
}
/** True when the reader is already at (or near) the bottom: only then do we follow streaming text. */
const nearBottom = () => window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 220;
const chatPlaces = new Map<string, Place>(store.get<[string, Place][]>('chatPlaces', []));
function renderChat(focus: 'answer' | 'bottom' | 'none' = 'bottom') {
  const c = $('chat');
  c.querySelectorAll('.msg').forEach((m) => m.remove());
  chatHistory = convs.find((x) => x.id === convId)?.turns ?? [];
  (c.querySelector('.hello') as HTMLElement).hidden = chatHistory.length > 0;
  if (!chatHistory.length) paintStarters();
  syncDraft();
  paintChatTop();
  const busy = busyConvs.has(convId);
  if (rewind && rewind.conv !== convId) rewind = null;
  chatHistory.forEach((t, i) => {
    if (t.role !== 'user') return void bubble('bot', (t.extras ?? '') + md(t.content) + answerActions(t, i, busy));
    const b = bubble('user', filesHtml(t.files) + linkify(esc(t.content)));
    b.dataset.i = String(i);
    b.classList.add('rw-able');
    if (editing?.conv === convId && editing.i === i) b.classList.add('rw-editing');
    if (rewind?.i === i) b.after(rewindMenu(i, busy));
  });
  // a running answer keeps its own card + streaming bubble: put them back when this chat is shown again
  const run = runs.get(convId);
  if (run) {
    const live = run.live();
    if (live) $('chat').append(live);
    $('chat').append(run.work);
  }
  for (const q of queues.get(convId) ?? []) {
    const b = bubble('user', filesHtml(q.files) + linkify(esc(q.text)));
    b.classList.add('queued');
    b.insertAdjacentHTML('beforeend', `<div class="q-note"><span>${navigator.onLine ? 'Queued — will be answered next' : 'Offline — will send when you’re back online'}</span><button type="button" class="q-x" data-q="${q.id}" aria-label="Cancel this message">✕</button></div>`);
  }
  if (editing?.conv === convId) {
    const n = bubble('step', `Editing a message: send to replace it and everything after it. <button type="button" class="rw-link" data-rw="edit-cancel">Cancel</button>`);
    n.classList.add('rw-editnote');
  }
  const msgs = c.querySelectorAll('.msg');
  const last = msgs[msgs.length - 1] ?? null;
  if (focus === 'answer') reveal(last);
  else if (focus === 'bottom') last?.scrollIntoView({ block: 'end' });

}
/* ------------------------------------------------------------ conversations */
const busyConvs = new Set<string>();
/* chat queue & rewind: one answer at a time per chat; later messages wait in a queue (kept in memory) */
type Queued = { id: string; text: string; files: Pending[] };
const queues = new Map<string, Queued[]>();
const runs = new Map<string, { work: HTMLElement; live: () => HTMLElement | null }>();
let rewind: { conv: string; i: number; confirm?: boolean } | null = null;
let editing: { conv: string; i: number } | null = null;
function rewindMenu(i: number, busy: boolean) {
  const m = document.createElement('div');
  m.className = 'msg rw-menu';
  const after = chatHistory.length - (i + 2);
  if (busy) m.innerHTML = `<span class="small">Wait for the answer to finish (or stop it) to go back.</span>`;
  else if (rewind?.confirm)
    m.innerHTML = `<span>Remove the ${after} message${after === 1 ? '' : 's'} after this answer? This can't be undone.</span><span class="rw-act"><button type="button" data-rw="back-yes" class="danger">Go back</button><button type="button" data-rw="back-no">Keep</button></span>`;
  else
    m.innerHTML = `<span class="rw-act"><button type="button" data-rw="edit">${ICON_EDIT} Edit &amp; resend</button>${after > 0 ? `<button type="button" data-rw="back">↩ Go back here</button>` : ''}</span>`;
  return m;
}
/* answer actions: copy / share / 👍👎 under each bot answer, follow-up chips + retry on the last one */
let whyOpen: { conv: string; i: number } | null = null;
const ICON_COPY = '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1"/></svg>';
const ICON_UP = '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M7 10v11H4a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1Zm0 0 4-8a3 3 0 0 1 3 3v4h5.5a2 2 0 0 1 2 2.3l-1.4 8A2 2 0 0 1 18.1 21H7"/></svg>';
const ICON_DOWN = '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 14V3h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1Zm0 0-4 8a3 3 0 0 1-3-3v-4H4.5a2 2 0 0 1-2-2.3l1.4-8A2 2 0 0 1 5.9 3H17"/></svg>';
const ICON_RETRY = '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg>';
const isErrorTurn = (t: Turn) => /(^|\n\n)⚠️ /.test(t.content) || t.content === '(no answer)';
function answerActions(t: Turn, i: number, busy: boolean) {
  if (t.content === '(stopped)' && !t.extras) return '';
  const last = i === chatHistory.length - 1 && !busy && !(queues.get(convId)?.length);
  const err = isErrorTurn(t);
  const why = whyOpen?.conv === convId && whyOpen.i === i && t.vote === 'down';
  return `<div class="ans-acts" data-i="${i}">`
    + (err && last ? `<button type="button" class="ans-retry" data-ans="retry">${ICON_RETRY} Try again</button>` : '')
    + `<button type="button" data-ans="copy" aria-label="Copy answer">${ICON_COPY}<span>Copy</span></button>`
    + `<button type="button" data-ans="share" aria-label="Share answer">${ICON.share}<span>Share</span></button>`
    + (err ? '' : `<span class="ans-votes"><button type="button" data-ans="up" aria-label="Good answer" aria-pressed="${t.vote === 'up'}">${ICON_UP}</button><button type="button" data-ans="down" aria-label="Bad answer" aria-pressed="${t.vote === 'down'}">${ICON_DOWN}</button></span>`)
    + `</div>`
    + (why ? `<form class="ans-why" data-i="${i}"><input name="note" maxlength="300" placeholder="What was wrong? (optional)" value="${esc(t.note ?? '')}" enterkeyhint="send" autocomplete="off"><button type="submit">Send</button></form>` : '')
    + (t.vote === 'down' && t.note && !why ? `<p class="ans-thanks">Thanks, noted.</p>` : '')
    + (last && !err && t.chips?.length ? `<div class="ans-chips">${t.chips.map((c) => `<button type="button" class="ans-chip" data-ans="chip" data-chip="${esc(c)}">${esc(c)}</button>`).join('')}</div>` : '');
}
/** Markdown → readable plain text for copy/share (no **, #, link syntax). */
function plainText(s: string) {
  return s
    .replace(/\r/g, '')
    .replace(/```[a-z]*\n?/gi, '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, txt: string, u: string) => (txt === u ? u : `${txt} (${u})`))
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^(\s*)[-*+]\s+/gm, '$1• ')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|[^\w*])\*([^*\n]+)\*(?!\w)/g, '$1$2')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^>\s?/gm, '')
    .replace(/^\s*(---+|\*\*\*+)\s*$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
async function copyText(s: string) {
  try {
    await navigator.clipboard.writeText(s);
    return true;
  } catch {}
  const ta = document.createElement('textarea');
  ta.value = s;
  ta.setAttribute('readonly', '');
  ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
  document.body.append(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch {}
  ta.remove();
  return ok;
}
function flashBtn(b: HTMLElement, label: string) {
  const s = b.querySelector('span');
  if (!s) return;
  const was = s.textContent;
  s.textContent = label;
  b.classList.add('done');
  setTimeout(() => { s.textContent = was; b.classList.remove('done'); }, 1600);
}
function sendFeedback(c: Conv, i: number) {
  const t = c.turns[i];
  const q = [...c.turns.slice(0, i)].reverse().find((x) => x.role === 'user')?.content ?? '';
  fetch('/api/feedback', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-app-key': key ?? '' },
    body: JSON.stringify({ ref: `${c.id}:${i}`, q, answer: t.content.slice(0, 2000), vote: t.vote ?? 'none', note: t.note ?? '', convTitle: c.title }),
  }).catch(() => {});
}
async function onAnswerTap(e: MouseEvent) {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-ans]');
  if (!b) return;
  const act = b.dataset.ans!;
  if (act === 'chip') return void ask(b.dataset.chip ?? '');
  const c = convs.find((x) => x.id === convId);
  const i = Number(b.closest<HTMLElement>('.ans-acts')?.dataset.i);
  const t = c?.turns[i];
  if (!c || !t || t.role !== 'assistant') return;
  const text = plainText(t.content.replace(/\n*\(stopped\)$/, ''));
  if (act === 'copy') return void flashBtn(b, (await copyText(text)) ? 'Copied' : 'Copy failed');
  if (act === 'share') {
    if (navigator.share) {
      try { await navigator.share({ title: c.title || 'Bocado', text }); } catch {}
      return;
    }
    return void flashBtn(b, (await copyText(text)) ? 'Copied' : 'Copy failed');
  }
  if (act === 'up' || act === 'down') {
    t.vote = t.vote === act ? undefined : act;
    if (t.vote !== 'down') t.note = undefined;
    whyOpen = t.vote === 'down' ? { conv: c.id, i } : null;
    saveConvs();
    sendFeedback(c, i);
    renderChat('none');
    if (whyOpen) document.querySelector<HTMLInputElement>('.ans-why input')?.focus({ preventScroll: true });
    return;
  }
  if (act === 'retry') {
    if (busyConvs.has(c.id) || i !== c.turns.length - 1) return;
    const u = c.turns[i - 1];
    if (u?.role !== 'user') return;
    c.turns.splice(i - 1); // drop the failed answer and its question: answer() re-adds the question
    return answer(c, u.content, []);
  }
}
function onAnswerSubmit(e: SubmitEvent) {
  const f = (e.target as HTMLElement).closest<HTMLFormElement>('form.ans-why');
  if (!f) return;
  e.preventDefault();
  const c = convs.find((x) => x.id === convId);
  const i = Number(f.dataset.i);
  const t = c?.turns[i];
  if (!c || !t) return;
  t.note = String(new FormData(f).get('note') ?? '').trim().slice(0, 300) || undefined;
  whyOpen = null;
  saveConvs();
  if (t.note) sendFeedback(c, i);
  renderChat('none');
}
function onChatTap(e: MouseEvent) {
  const t = e.target as HTMLElement;
  const qx = t.closest<HTMLButtonElement>('.q-x');
  if (qx) {
    const list = queues.get(convId) ?? [];
    queues.set(convId, list.filter((q) => q.id !== qx.dataset.q));
    return renderChat('none');
  }
  const act = t.closest<HTMLButtonElement>('button[data-rw]')?.dataset.rw;
  if (act) {
    const c = convs.find((x) => x.id === convId);
    if (act === 'edit-cancel') { editing = null; return renderChat('none'); }
    if (!c || !rewind || busyConvs.has(c.id)) return;
    const i = rewind.i;
    if (act === 'edit') {
      editing = { conv: c.id, i };
      rewind = null;
      askInput.value = c.turns[i]?.content ?? '';
      askInput.dispatchEvent(new Event('input'));
      askInput.focus();
      return renderChat('none');
    }
    if (act === 'back') rewind.confirm = true;
    if (act === 'back-no') rewind = null;
    if (act === 'back-yes') {
      c.turns.splice(i + 2);
      c.updated = Date.now();
      rewind = null;
      if (editing?.conv === c.id && editing.i > i) editing = null;
      saveConvs();
      return renderChat('bottom');
    }
    return renderChat('none');
  }
  const ub = t.closest<HTMLElement>('.msg.user.rw-able');
  if (!ub || t.closest('a')) return;
  const i = +ub.dataset.i!;
  rewind = rewind?.i === i && rewind.conv === convId ? null : { conv: convId, i };
  renderChat('none');
}
function saveConvs() {
  convs = capConvs(convs);
  store.set('chats', convs, () => (convs = capConvs(convs)));
  store.set('chatId', convId);
}
/** The open conversation, created on the first question (titled from it). */
function ensureConv(firstText: string) {
  let c = convs.find((x) => x.id === convId);
  if (!c) {
    c = { id: newId(), title: '', created: Date.now(), updated: Date.now(), turns: [] };
    convs.unshift(c);
    convId = c.id;
  }
  if (!c.titled && !c.turns.length) c.title = firstText.replace(/\s+/g, ' ').trim().slice(0, 48) || 'Photo question';
  if (c.archived) c.archived = false; // writing in an archived chat brings it back
  return c;
}
function paintChatTop() {
  const c = convs.find((x) => x.id === convId);
  $('chatTitle').textContent = c?.title || 'New chat';
  const n = convs.filter((x) => !x.archived).length;
  $('chatsCount').textContent = n ? String(n) : '';
  $('chatTop').hidden = !convs.length && !chatHistory.length;
}
function openConv(id: string) {
  convId = id;
  store.set('chatId', convId);
  editing = null;
  renderChat(); // a running answer's card comes back with it (see runs)
}
function newChat() {
  editing = null;
  convId = '';
  store.set('chatId', '');
  renderChat();
  ($('askInput') as HTMLTextAreaElement).focus();
}
const ago = (t: number) => {
  const m = Math.round((Date.now() - t) / 60000);
  if (m < 1) return 'now';
  if (m < 60) return `${m} min`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h`;
  const d = Math.round(h / 24);
  return d < 7 ? `${d} d` : new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
};
let convQuery = '';
let confirmDel = '';
let renaming = '';
function convRow(c: Conv) {
  const last = [...c.turns].reverse().find((t) => t.role === 'assistant')?.content ?? '';
  const preview = last.replace(/[*_#>`\[\]]|\(https?:[^)]*\)/g, '').replace(/\s+/g, ' ').slice(0, 90);
  const cur = c.id === convId;
  if (confirmDel === c.id)
    return `<li class="conv confirm" data-id="${c.id}"><span>Delete “${esc(c.title || 'New chat')}”? This can't be undone.</span><span class="conv-act"><button type="button" data-a="del-yes" class="danger">Delete</button><button type="button" data-a="del-no">Keep</button></span></li>`;
  return `<li class="conv${cur ? ' current' : ''}" data-id="${c.id}">
    <button type="button" class="conv-open" data-a="open">
      ${renaming === c.id ? `<input class="conv-rename" value="${esc(c.title)}" maxlength="60" aria-label="Chat name">` : `<b>${esc(c.title || 'New chat')}</b>`}
      <span class="small">${busyConvs.has(c.id) ? '<span class="spinner"></span> answering · ' : ''}${ago(c.updated)} · ${((n) => `${n} question${n === 1 ? '' : 's'}`)(c.turns.filter((t) => t.role === 'user').length)}${preview ? ` · ${esc(preview)}` : ''}</span>
    </button>
    <span class="conv-act">
      <button type="button" data-a="rename" aria-label="Rename">${ICON_EDIT}</button>
      <button type="button" data-a="${c.archived ? 'unarchive' : 'archive'}" aria-label="${c.archived ? 'Restore' : 'Archive'}">${c.archived ? ICON_UNARCHIVE : ICON_ARCHIVE}</button>
      <button type="button" data-a="del" aria-label="Delete">${ICON_TRASH}</button>
    </span>
  </li>`;
}
const ICON_EDIT = '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';
const ICON_ARCHIVE = '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8M10 12h4"/></svg>';
const ICON_UNARCHIVE = '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8M12 17v-6M9.5 13.5 12 11l2.5 2.5"/></svg>';
const ICON_TRASH = '<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M6 6l1 14h10l1-14"/></svg>';
function paintConvs() {
  const q = convQuery.toLowerCase();
  const match = (c: Conv) => !q || c.title.toLowerCase().includes(q) || c.turns.some((t) => t.content.toLowerCase().includes(q));
  const act = convs.filter((c) => !c.archived && match(c));
  const arch = convs.filter((c) => c.archived && match(c));
  $('convList').innerHTML = act.length ? act.map(convRow).join('') : `<li class="conv-empty">${q ? 'No chats match.' : 'No chats yet. Ask something to start one.'}</li>`;
  $('convArchived').hidden = !arch.length;
  $('convArchCount').textContent = String(arch.length);
  $('convArchList').innerHTML = arch.map(convRow).join('');
  const inp = document.querySelector<HTMLInputElement>('.conv-rename');
  if (inp) {
    inp.focus();
    inp.select();
    const done = (keep: boolean) => {
      const c = convs.find((x) => x.id === renaming);
      if (keep && c && inp.value.trim()) { c.title = inp.value.trim().slice(0, 60); c.titled = true; store.set('chats', convs); }
      renaming = '';
      paintConvs();
      paintChatTop();
    };
    inp.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); done(true); } if (e.key === 'Escape') { e.preventDefault(); done(false); } };
    inp.onblur = () => renaming && done(true);
    inp.onclick = (e) => e.stopPropagation();
  }
}
/** The ask bar grows (attachments, multi-line text): keep its height in a CSS var for scroll-margin. */
function trackAskbar() {
  const bar = document.querySelector('.askbar') as HTMLElement | null;
  if (!bar || !('ResizeObserver' in window)) return;
  new ResizeObserver(() => document.documentElement.style.setProperty('--askbar-h', `${Math.ceil(bar.getBoundingClientRect().height)}px`)).observe(bar);
}
function setupConvs() {
  $('chat').addEventListener('click', onChatTap);
  $('chat').addEventListener('click', onAnswerTap);
  $('chat').addEventListener('submit', onAnswerSubmit);
  $('chatsBtn').onclick = () => { convQuery = ''; ($('convSearch') as HTMLInputElement).value = ''; confirmDel = ''; renaming = ''; paintConvs(); openDialog('chatsDlg'); };
  $('newChatBtn').onclick = newChat;
  $('convNew').onclick = () => { closeDialog('chatsDlg'); newChat(); };
  ($('convSearch') as HTMLInputElement).oninput = (e) => { convQuery = (e.target as HTMLInputElement).value; paintConvs(); };
  $('chatsDlg').addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-a]');
    const li = b?.closest<HTMLElement>('.conv');
    if (!b || !li) return;
    const id = li.dataset.id!;
    const c = convs.find((x) => x.id === id);
    if (!c) return;
    switch (b.dataset.a) {
      case 'open':
        if (renaming === id) return;
        closeDialog('chatsDlg');
        openConv(id);
        return;
      case 'rename': renaming = id; confirmDel = ''; break;
      case 'archive':
        c.archived = true;
        if (convId === id) { convId = ''; renderChat(); }
        break;
      case 'unarchive': c.archived = false; break;
      case 'del': confirmDel = id; renaming = ''; break;
      case 'del-no': confirmDel = ''; break;
      case 'del-yes':
        convs = convs.filter((x) => x.id !== id);
        queues.delete(id);
        confirmDel = '';
        if (convId === id) { convId = ''; renderChat(); }
        break;
    }
    store.set('chats', convs);
    store.set('chatId', convId);
    paintConvs();
    paintChatTop();
  });
}

function placesStrip(ps: Place[]) {
  ps.forEach((p) => { chatPlaces.delete(p.id); chatPlaces.set(p.id, p); });
  store.set('chatPlaces', trimChatPlaces(), trimChatPlaces);
  return `<div class="minicards">${ps.slice(0, 8).map((p) => `<button data-id="${esc(p.id)}">${p.thumbnail ? `<img src="${esc(p.thumbnail)}" alt="" loading="lazy">` : ''}<b>${esc(p.name)}</b><div class="small">★ ${p.rating ?? '–'} (${p.reviews}) · ${distLabel(distOf(p))}</div></button>`).join('')}</div>`;
}
const linkify = (html: string) => html.replace(/(https?:\/\/[^\s<]+)/g, '<a href="$1" target="_blank" rel="noopener">$1</a>');
function filesHtml(files?: FileMeta[]) {
  if (!files?.length) return '';
  return `<div class="msgfiles">${files.map((f) => (f.thumb ? `<img src="${esc(f.thumb)}" alt="">` : `<span class="pdf">📄 ${esc(f.name)}</span>`)).join('')}</div>`;
}

/* attachments: photos are shrunk on the phone (max 1600 px JPEG), PDFs go as they are (max 8 MB) */
let pending: Pending[] = [];
const readAsDataUrl = (f: Blob) => new Promise<string>((ok, ko) => { const r = new FileReader(); r.onload = () => ok(String(r.result)); r.onerror = () => ko(r.error); r.readAsDataURL(f); });
async function shrink(file: File, max: number, q = 0.85) {
  const bmp = await createImageBitmap(file).catch(() => null);
  if (!bmp) return readAsDataUrl(file);
  const k = Math.min(1, max / Math.max(bmp.width, bmp.height));
  const c = document.createElement('canvas');
  c.width = Math.round(bmp.width * k);
  c.height = Math.round(bmp.height * k);
  c.getContext('2d')!.drawImage(bmp, 0, 0, c.width, c.height);
  return c.toDataURL('image/jpeg', q);
}
async function addFiles(list: FileList | File[]) {
  for (const f of [...list]) {
    if (pending.length >= 4) break;
    if (f.type === 'application/pdf') {
      if (f.size > 8 * 1024 * 1024) { alertChat('That PDF is over 8 MB.'); continue; }
      pending.push({ kind: 'pdf', name: f.name, data: await readAsDataUrl(f) });
    } else if (f.type.startsWith('image/')) {
      pending.push({ kind: 'image', name: f.name, data: await shrink(f, 1600), thumb: await shrink(f, 160, 0.7) });
    }
  }
  paintPending();
}
function alertChat(text: string) {
  const b = bubble('step', esc(text));
  setTimeout(() => b.remove(), 4000);
}
function paintPending() {
  const box = $('askFiles');
  box.hidden = !pending.length;
  box.innerHTML = pending.map((f, i) => `<span class="pf">${f.thumb ? `<img src="${esc(f.thumb)}" alt="">` : `<b>📄 ${esc(f.name)}</b>`}<button type="button" data-i="${i}" aria-label="Remove">✕</button></span>`).join('');
  box.querySelectorAll<HTMLButtonElement>('button').forEach((b) => (b.onclick = () => { pending.splice(+b.dataset.i!, 1); paintPending(); }));
}

/* ------------------------------------------- "working" card while the AI answers
   Same idea as the sdr-stun loaders: one look per kind of job, the step happening now with a sweep, the
   finished ones ticked, and an honest bar that eases to ~90 % at the usual time (learned on this phone). */
type Look = 'radar' | 'scan' | 'pixels' | 'bars' | 'pen' | 'orbit';
const LOOK_N: Record<Look, number> = { radar: 3, scan: 4, pixels: 9, bars: 4, pen: 3, orbit: 2 };
const lookFor = (t: string): Look =>
  /^🔎/u.test(t) ? 'radar' : /^(🧾|💬|🀄|👽)/u.test(t) ? 'scan' : /^(👀|🌐|📍|📷)/u.test(t) ? 'pixels' : /^💱/u.test(t) ? 'bars' : /^(✍️|🎨|📊)/u.test(t) ? 'pen' : 'orbit';
const loaderHtml = (l: Look) => `<span class="ld ld-${l}" aria-hidden="true">${'<i></i>'.repeat(LOOK_N[l])}</span>`;
const WAIT_KEY = 'askWait';
function expectedMs() {
  const xs = store.get<number[]>(WAIT_KEY, []);
  if (xs.length < 2) return 40_000;
  const s = [...xs].sort((a, b) => a - b);
  return Math.min(120_000, Math.max(12_000, s[Math.ceil(0.75 * s.length) - 1] * 1.1));
}
function workCard(onStop?: () => void) {
  const el = document.createElement('div');
  el.className = 'msg work';
  el.setAttribute('role', 'status');
  el.setAttribute('aria-live', 'polite');
  $('chat').append(el);
  el.scrollIntoView({ block: 'end', behavior: 'smooth' });
  const t0 = Date.now();
  const expect = expectedMs();
  const steps: { text: string; n: number }[] = [];
  let look: Look = 'orbit';
  let now = 'Thinking';
  let writingNow = false;
  const clean = (t: string) => t.replace(/^\p{Extended_Pictographic}\uFE0F?\s*/u, '').replace(/…$/, '');
  el.innerHTML = `<div class="ld-head"></div><ol class="ld-steps"></ol><div class="ld-bar"><span></span></div><div class="ld-meta"><span></span><span></span></div><div class="ld-found" hidden></div><div class="ld-stoprow"><button type="button" class="ld-stop">■ Stop</button></div>`;
  const [head, list, bar, meta, foundBox, stopRow] = [...el.children] as HTMLElement[];
  (stopRow.firstElementChild as HTMLButtonElement).onclick = () => onStop?.();
  stopRow.hidden = !onStop;
  const paintSteps = () => {
    head.innerHTML = `${loaderHtml(writingNow ? 'pen' : look)}<span class="ld-now"><span class="ld-shimmer">${esc(writingNow ? 'Writing the answer' : now)}…</span></span>`;
    const ticked = steps.slice(0, writingNow ? steps.length : -1);
    list.hidden = !ticked.length;
    list.innerHTML = ticked.map((x) => `<li><span class="ld-dot">✓</span>${esc(x.text)}${x.n > 1 ? ` <span class="small">×${x.n}</span>` : ''}</li>`).join('');
  };
  const paint = () => {
    const t = Date.now() - t0;
    const pct = writingNow ? 100 : Math.min(97, 3 + 87 * (1 - Math.exp((-2.3 * t) / expect)) + Math.max(0, (t - expect) / expect) * 5);
    const left = (expect - t) / 1000;
    (bar.firstElementChild as HTMLElement).style.width = `${pct}%`;
    meta.children[0].textContent = `${Math.round(t / 1000)}s`;
    meta.children[1].textContent = t < 3000 ? '' : t > expect ? 'Taking longer than usual, still on it…' : left > 55 ? '~1 min left' : `~${Math.max(5, Math.ceil(left / 5) * 5)} s left`;
  };
  paintSteps();
  paint();
  const iv = setInterval(() => !writingNow && paint(), 500);
  return {
    el,
    step(text: string) {
      writingNow = false;
      el.classList.remove('writing');
      const c = clean(text);
      const last = steps.at(-1);
      if (last?.text === c) last.n++;
      else steps.push({ text: c, n: 1 });
      now = c;
      look = lookFor(text);
      paintSteps();
    },
    places(html: string) {
      foundBox.hidden = false;
      foundBox.innerHTML = `<span class="small">Found so far: tap one to open it</span>${html}`;
    },
    writing() {
      if (writingNow) return;
      writingNow = true;
      el.classList.add('writing'); // the answer itself is now streaming above: only the Stop button stays
    },
    stop() {
      clearInterval(iv);
      const ms = Date.now() - t0;
      if (ms > 1500) store.set(WAIT_KEY, [...store.get<number[]>(WAIT_KEY, []), ms].slice(-8));
    },
  };
}

async function ask(text: string) {
  const files = pending;
  if (!text.trim() && !files.length) return;
  if (!text.trim()) text = files.some((f) => f.kind === 'pdf') ? '¿Qué me dices de esto?' : '¿Qué me dices de esta foto?';
  if (!key || !loc) {
    show('explore');
    return renderGate();
  }
  pending = [];
  paintPending();
  const conv = ensureConv(text);
  // Edit & resend: drop the edited message and everything after it, then ask again (not while answering)
  if (editing?.conv === conv.id && !busyConvs.has(conv.id)) conv.turns.splice(editing.i);
  editing = null;
  rewind = null;
  buzz(10);
  // one answer at a time per chat: a message sent meanwhile waits its turn, so turns stay user/assistant/user…
  // offline: it waits in the same queue and goes out on the 'online' event (see flushQueues)
  if (busyConvs.has(conv.id) || !navigator.onLine) {
    queues.set(conv.id, [...(queues.get(conv.id) ?? []), { id: newId(), text, files }]);
    saveConvs();
    return renderChat('bottom');
  }
  return answer(conv, text, files);
}
/** An error the server reported (or a request it refused): no point reconnecting. */
class Fatal extends Error {}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Resolves once the tab is on screen and online again (or after `ms`, to retry a flaky network). */
function comeback(ms: number) {
  return new Promise<void>((done) => {
    const check = () => {
      if (document.hidden || !navigator.onLine) return;
      cleanup();
      done();
    };
    const t = setInterval(check, ms);
    const cleanup = () => {
      clearInterval(t);
      document.removeEventListener('visibilitychange', check);
      removeEventListener('online', check);
    };
    document.addEventListener('visibilitychange', check);
    addEventListener('online', check);
  });
}

/**
 * Answers run as jobs on the server (src/lib/server/jobs.ts): if the phone drops the stream (app in background,
 * network switch, reload), we reconnect and replay from the last event we saw. `resume` = job id of an answer that
 * was still running when the page was closed (see resumePending).
 */
async function answer(conv: Conv, text: string, files: Pending[], resume?: string) {
  const here = loc;
  if (!here && !resume) return;
  const turns = conv.turns;
  if (convId === conv.id) chatHistory = turns;
  busyConvs.add(conv.id);
  const job = resume ?? newId() + newId();
  if (!resume) turns.push({ role: 'user', content: text, files: files.map(({ kind, name, thumb }) => ({ kind, name, thumb })) });
  conv.pending = job;
  saveConvs();
  let stopped = false;
  let failed = false;
  const work = workCard(() => {
    stopped = true;
    ctrl.abort();
    fetch(`/api/chat?job=${job}`, { method: 'DELETE', headers: { 'x-app-key': key } }).catch(() => {}); // no "answer ready" ping
  });
  const step = work.el;
  let extras = '';
  // Live answer bubble (text streams in) + a watchdog so a stuck connection never spins forever.
  let live = null as HTMLElement | null;
  let liveText = '';
  let paintQueued = false;
  let finished = false;
  const paintLive = () => {
    paintQueued = false;
    if (finished) return; // a frame that lands after the answer was saved must not add a stray bubble
    const follow = nearBottom();
    if (!live) {
      live = bubble('bot', '');
      if (step.isConnected) step.before(live);
      else live.remove(); // this chat is not on screen: keep it off-DOM until it is shown again
    }
    live.innerHTML = extras + md(hideFollowups(liveText));
    if (follow) live.scrollIntoView({ block: 'end' });
  };
  let lastEvent = Date.now();
  const ctrl = new AbortController();
  runs.set(conv.id, { work: step, live: () => live });
  if (convId === conv.id) renderChat();
  else step.remove();
  // Watchdog only while on screen: in the background the phone pauses us, the server keeps working.
  const tick = setInterval(() => {
    if (document.hidden) lastEvent = Date.now();
    else if (Date.now() - lastEvent > 100_000) ctrl.abort();
  }, 2000);
  let seen = 0; // events received so far: a reconnect asks for the rest
  // Per-connection abort: coming back to a stream the phone froze in the background, we drop it and reconnect.
  let conn = new AbortController();
  let lastData = Date.now();
  const signal = () => ((AbortSignal as any).any ? (AbortSignal as any).any([ctrl.signal, conn.signal]) : ctrl.signal) as AbortSignal;
  const onVisible = () => {
    if (!document.hidden && Date.now() - lastData > 4000) conn.abort();
  };
  document.addEventListener('visibilitychange', onVisible);
  let answerText = '';
  let ctx = '';
  let chips: string[] = [];
  const onEvent = (e: any) => {
    seen++;
    lastData = Date.now();
    lastEvent = Date.now();
    if (e.t === 'delta') {
      liveText += e.text;
      work.writing();
      if (!paintQueued) {
        paintQueued = true;
        requestAnimationFrame(paintLive);
      }
      return false;
    }
    if (e.t === 'status') {
      work.step(e.text);
      if (live) { live.remove(); live = null; liveText = ''; } // that text was a preamble before more tool calls
    }
    else if (e.t === 'places') {
      extras += placesStrip(e.places);
      work.places(placesStrip(e.places));
    }
    else if (e.t === 'image') extras += `<p><img src="${esc(e.url)}" alt=""></p>`;
    else if (e.t === 'doc') extras += `<p><a class="doclink" href="${esc(e.url)}" target="_blank">${e.kind === 'slides' ? '🖥️' : '📄'} ${esc(e.title)} · open or save as PDF</a></p>`;
    else if (e.t === 'text') {
      const f = splitFollowups(String(e.text ?? '')); // the server strips it already; belt and braces
      answerText = f.text;
      if (f.chips.length && !chips.length) chips = f.chips;
    }
    else if (e.t === 'done') { ctx = e.ctx; return true; }
    else if (e.t === 'chips') chips = Array.isArray(e.items) ? e.items.map(String).slice(0, 4) : [];
    else if (e.t === 'error') throw new Fatal(e.text);
    return false;
  };
  /** Reads one NDJSON response; true once the answer is complete. */
  const consume = async (r: Response) => {
    const reader = r.body!.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let end = false;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (line.trim() && onEvent(JSON.parse(line))) end = true;
      }
    }
    return end;
  };
  // Ask once for notifications; a subscription that comes after the POST is attached with PUT.
  const subP = resume ? Promise.resolve(undefined) : pushSub();
  const subNow = await Promise.race([subP, sleep(300).then(() => undefined)]);
  if (!subNow) subP.then((push) => push && fetch(`/api/chat?job=${job}`, { method: 'PUT', headers: { 'content-type': 'application/json', 'x-app-key': key }, body: JSON.stringify({ push, conv: conv.id }) }).catch(() => {}));
  let accepted = !!resume; // the server has this job (a 404 then means it was lost, not "not sent yet")
  const started = Date.now();
  try {
    for (let attempt = 0; ; attempt++) {
      try {
        conn = new AbortController();
        lastData = Date.now();
        let r: Response;
        if (!accepted) {
          r = await fetch('/api/chat', {
            signal: signal(),
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-app-key': key },
            body: JSON.stringify({ job, conv: conv.id, push: subNow, history: turns.map(({ role, content, ctx }) => ({ role, content, ctx })), attachments: files.map(({ kind, name, data }) => ({ kind, name, data })), lat: here!.lat, lon: here!.lon, city: here!.label, cc: here!.cc, prefs }),
          });
          if (r.status === 413) throw new Fatal('Those files are too big: try fewer photos or a smaller PDF.');
          if (r.status >= 400 && r.status < 500) throw new Fatal((await r.json().catch(() => ({}))).error ?? `Request failed (${r.status})`);
        } else {
          r = await fetch(`/api/chat?job=${job}&from=${seen}`, { signal: signal(), headers: { 'x-app-key': key } });
          if (r.status === 404) throw new Fatal('The server restarted before this answer reached you. Please ask again.');
          if (r.status >= 400 && r.status < 500) throw new Fatal((await r.json().catch(() => ({}))).error ?? `Request failed (${r.status})`);
        }
        if (!r.ok || !r.body) throw new Error(`server busy (${r.status})`); // 5xx: try again
        accepted = true;
        if (await consume(r)) break;
        throw new Error('stream cut');
      } catch (err: any) {
        if (stopped || err instanceof Fatal || ctrl.signal.aborted) throw err; // Stop, server error or watchdog
        if (!document.hidden && conn.signal.aborted) { attempt = -1; continue; } // stale stream after the background: reconnect now
        if (Date.now() - started > 20 * 60_000) throw new Error('Lost the connection to the server. Please ask again.');
        // Dropped (background, network switch, proxy timeout): wait until we are back on screen and online, then resume.
        work.step(document.hidden ? '⏸️ Paused while the app is in the background: the answer keeps going…' : '🔄 Reconnecting…');
        await sleep(Math.min(500 * 2 ** attempt, 4000));
        await comeback(1500);
        lastEvent = Date.now();
      }
    }
    turns.push({ role: 'assistant', content: answerText || '(no answer)', ctx, extras, chips: chips.length ? chips : undefined });
  } catch (err: any) {
    liveText = hideFollowups(liveText).trimEnd();
    if (stopped) turns.push({ role: 'assistant', content: `${liveText ? `${liveText}\n\n` : ''}(stopped)`, extras });
    else {
      failed = true;
      const msg = ctrl.signal.aborted ? 'This is taking too long: the data source seems stuck. Please ask again in a moment.' : err.message;
      turns.push({ role: 'assistant', content: liveText ? `${liveText}\n\n⚠️ ${msg}` : `⚠️ ${msg}`, extras });
    }
  }
  clearInterval(tick);
  document.removeEventListener('visibilitychange', onVisible);
  work.stop();
  if (turns.length > 40) turns.splice(0, turns.length - 40);
  conv.updated = Date.now();
  delete conv.pending;
  finished = true;
  busyConvs.delete(conv.id);
  runs.delete(conv.id);
  saveConvs();
  step.remove();
  live?.remove();
  // next queued message of this chat (still there if the chat was not deleted meanwhile)
  const next = convs.includes(conv) && navigator.onLine ? queues.get(conv.id)?.shift() : undefined;
  if (convId === conv.id) renderChat(next ? 'bottom' : 'answer'); // the user may have switched to another chat meanwhile
  else paintChatTop();
  if (!stopped) answerSignal(failed);
  if (next) answer(conv, next.text, next.files);
}

/** Answers that were still running when the page was closed or reloaded: pick them up from the server. */
function resumePending() {
  for (const c of convs) {
    if (!c.pending || busyConvs.has(c.id)) continue;
    if (c.turns.at(-1)?.role !== 'user') { delete c.pending; continue; } // already saved
    answer(c, '', [], c.pending);
  }
}

/* "your answer is ready" notifications (Web Push via public/sw.js); permission is asked once, on the first question */
async function pushSub(): Promise<PushSubscriptionJSON | undefined> {
  try {
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || typeof Notification === 'undefined') return;
    if (Notification.permission === 'denied') return;
    if (Notification.permission === 'default') {
      if (store.get('pushAsked', false)) return;
      store.set('pushAsked', true);
      if ((await Notification.requestPermission()) !== 'granted') return;
    }
    const reg = await Promise.race([navigator.serviceWorker.ready, sleep(4000).then(() => null)]);
    if (!reg) return;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      const { key: vapid } = await (await fetch('/api/push-key')).json();
      if (!vapid) return;
      const raw = atob(vapid.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (vapid.length % 4)) % 4));
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: Uint8Array.from(raw, (ch) => ch.charCodeAt(0)) });
    }
    return sub.toJSON();
  } catch {
    return;
  }
}

/* =================================================================== wire */

async function show(name: string) {
  view = name;
  document.querySelectorAll<HTMLButtonElement>('.tabbar button').forEach((b) => (b.dataset.view === name ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current')));
  for (const v of ['explore', 'map', 'ask', 'saved']) $(`view-${v}`).hidden = v !== name;
  if (name === 'saved') renderSaved();
  if (name === 'ask') renderChat();
  if (name === 'map') {
    try {
      await ensureMap();
    } catch (e) {
      console.error(e);
      $('map').innerHTML = '<p class="hint" style="padding:80px 20px;text-align:center">Map could not load. Check your connection and tap Map again.</p>';
      return;
    }
    renderMarkers();
    if (places.length) fitMap();
    else if (loc) map?.setView([loc.lat, loc.lon], 15);
  }
}

document.querySelectorAll<HTMLButtonElement>('.tabbar button').forEach((b) => (b.onclick = () => (view === 'ask' && b.dataset.view === 'ask' ? jumpLatest() : show(b.dataset.view!))));
$('searchForm').onsubmit = (e) => {
  e.preventDefault();
  ($('q') as HTMLInputElement).blur();
  search(($('q') as HTMLInputElement).value);
};
$('quick').querySelectorAll<HTMLButtonElement>('button[data-q]').forEach((b) => (b.onclick = () => search(b.dataset.q!)));
$('checkTop').onclick = checkTop;
$('prefsBtn').onclick = openPrefs;
$('prefsSave').onclick = savePrefs;
$('locBtn').onclick = () => openDialog('locDlg');
$('gpsBtn').onclick = async () => {
  if (await gps()) {
    closeDialog('locDlg');
    offerSearchHere();
  }
};
$('locQ').oninput = searchLocationDebounced;
$('fxBtn').onclick = fxDialog;
$('searchArea').onclick = () => {
  if (!map) return;
  const c = map.getCenter();
  $('searchArea').hidden = true;
  search(lastQuery, { lat: c.lat, lon: c.lng });
};
$('recenter').onclick = async () => {
  await gps();
  if (loc && map) map.setView([loc.lat, loc.lon], 16);
};
$('askQuick').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-k]');
  if (b) useStarter(b);
});
const askInput = $('askInput') as HTMLTextAreaElement;
$('askForm').onsubmit = (e) => {
  e.preventDefault();
  stopDictation();
  const v = askInput.value;
  askInput.value = '';
  askInput.style.height = 'auto';
  dropDraft(draftOwner);
  ask(v);
};
// place cards in answers and in the loading card (one delegated handler: cards are re-rendered often)
$('chat').addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>('.minicards button');
  if (!b) return;
  const p = chatPlaces.get(b.dataset.id!) ?? places.find((x) => x.id === b.dataset.id);
  if (p) openPlace(p);
});
$('askAttach').onclick = () => ($('askFile') as HTMLInputElement).click();
let billAutoSend = false;
($('askFile') as HTMLInputElement).addEventListener('cancel', () => (billAutoSend = false));
($('askFile') as HTMLInputElement).onchange = (e) => {
  const inp = e.target as HTMLInputElement;
  const auto = billAutoSend;
  billAutoSend = false;
  if (inp.files) addFiles(inp.files).finally(() => {
    inp.value = '';
    if (auto && pending.length) $<HTMLFormElement>('askForm').requestSubmit();
  });
};
askInput.onpaste = (e) => {
  const fs = [...(e.clipboardData?.files ?? [])];
  if (fs.length) {
    e.preventDefault();
    addFiles(fs);
  }
};
askInput.onkeydown = (e) => {
  // never send while an IME (Chinese/Japanese/Thai input…) is still composing: that Enter picks a word
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
    e.preventDefault();
    $<HTMLFormElement>('askForm').requestSubmit();
  }
};
askInput.oninput = (e) => {
  askInput.style.height = 'auto';
  askInput.style.height = `${Math.min(140, askInput.scrollHeight)}px`;
  if (e.isTrusted && dictating) stopDictation(); // the user types over the dictation: let them
  saveDraft();
};

/* ------------------------------------------------------------ composer & scroll */

/* drafts: unsent text is kept per chat (bocado:draft:<convId>, 'new' for a chat not created yet) */
const draftKey = (id: string) => `draft:${id || 'new'}`;
let draftOwner: string | null = null; // the chat whose draft is in the box right now
function saveDraft() {
  if (draftOwner === null) return;
  if (askInput.value.trim()) store.set(draftKey(draftOwner), askInput.value);
  else dropDraft(draftOwner);
}
function dropDraft(id: string | null) {
  if (id === null) return;
  try { localStorage.removeItem(`bocado:${draftKey(id)}`); } catch { /* private mode */ }
}
/** Called on every chat render: when another chat is shown, park this draft and bring back that one's. */
function syncDraft() {
  if (draftOwner === convId) return;
  saveDraft();
  draftOwner = convId;
  if (editing?.conv === convId) return; // Edit & resend already filled the box
  stopDictation(true);
  askInput.value = store.get(draftKey(convId), '');
  askInput.style.height = 'auto';
  if (askInput.value) askInput.style.height = `${Math.min(140, askInput.scrollHeight)}px`;
}

/* feedback: a tiny buzz on send / answer / error, and a title badge when the answer lands in a background tab */
function buzz(p: number | number[]) {
  try {
    if ('vibrate' in navigator && !matchMedia('(prefers-reduced-motion: reduce)').matches) navigator.vibrate(p);
  } catch { /* unsupported */ }
}
const READY_TITLE = '(1) Answer ready · Bocado';
let titleBeforeBadge = '';
function answerSignal(failed: boolean) {
  buzz(failed ? [30, 40, 30] : 20);
  if (!document.hidden || document.title === READY_TITLE) return;
  titleBeforeBadge = document.title;
  document.title = READY_TITLE;
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && document.title === READY_TITLE) document.title = titleBeforeBadge || 'Bocado';
});

/* offline: messages wait in the chat queue (see ask) and go out when the connection is back */
function flushQueues() {
  for (const [id, list] of queues) {
    const c = convs.find((x) => x.id === id);
    if (!c || busyConvs.has(id) || !list.length) continue;
    const next = list.shift()!;
    answer(c, next.text, next.files);
  }
}
addEventListener('online', () => {
  if (view === 'ask') renderChat('none');
  flushQueues();
});
addEventListener('offline', () => view === 'ask' && renderChat('none'));

/* voice dictation (Web Speech API): fills the box live, keeps listening until tapped again; never auto-sends */
const SpeechRec: any = (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition;
let rec: any = null;
let dictating = false;
function paintMic(note = '') {
  const b = $('askMic');
  b.classList.toggle('on', dictating);
  b.setAttribute('aria-pressed', String(dictating));
  b.setAttribute('aria-label', dictating ? 'Stop dictation' : 'Dictate');
  askInput.placeholder = note || (dictating ? 'Listening… tap the mic to stop' : 'Ask anything…');
  if (note) setTimeout(() => askInput.placeholder === note && paintMic(), 4000);
}
function startDictation() {
  if (!SpeechRec || dictating) return;
  const r = new SpeechRec();
  r.lang = navigator.language || 'en-US';
  r.interimResults = true;
  r.continuous = true;
  let base = askInput.value;
  let starts: number[] = [];
  const join = (a: string, b: string) => (!b ? a : !a.trim() ? b : /\s$/.test(a) ? a + b : `${a} ${b}`);
  r.onresult = (e: any) => {
    if (rec !== r) return; // discarded (sent or switched chat)
    let said = '';
    for (let i = 0; i < e.results.length; i++) said += e.results[i][0].transcript;
    askInput.value = join(base, said.trim());
    askInput.dispatchEvent(new Event('input'));
  };
  r.onerror = (e: any) => {
    const blocked = e.error === 'not-allowed' || e.error === 'service-not-allowed' || e.error === 'audio-capture';
    if (!blocked && e.error !== 'network') return; // 'no-speech' / 'aborted': onend restarts or stops
    dictating = false;
    paintMic(blocked ? 'Microphone blocked: allow it in the browser settings' : 'Dictation needs a connection');
  };
  r.onend = () => {
    if (rec !== r) return;
    if (!dictating) { rec = null; return paintMic(); }
    // the browser stops after a pause: start a new session that appends to what is in the box now
    starts = [...starts.filter((t) => Date.now() - t < 5000), Date.now()];
    if (starts.length > 4) { dictating = false; rec = null; return paintMic(); }
    base = askInput.value;
    try { r.start(); } catch { dictating = false; rec = null; paintMic(); }
  };
  rec = r;
  dictating = true;
  try { r.start(); } catch { dictating = false; rec = null; }
  paintMic();
  if (dictating) buzz(10);
}
/** Tap to stop keeps the last words (they land in onresult); `discard` drops anything still coming. */
function stopDictation(discard = false) {
  if (!rec) return;
  dictating = false;
  const r = rec;
  if (discard) rec = null;
  try { discard ? r.abort() : r.stop(); } catch { /* already stopped */ }
  paintMic();
}

/* empty chat: starter cards built from the time of day, the city and the user's diet */
const STARTERS = new Map<string, string>();
function dietWords() {
  const al = ALLERGENS.filter((a) => prefs.allergies?.[a.key]).map((a) => { const s = prefs.allergies![a.key]; return s === 'avoid' ? `no ${a.label.toLowerCase()}` : `${s === 'severe' ? 'severe ' : ''}${a.label.toLowerCase()} allergy`; });
  const sp = prefs.spice === 'none' ? ['not spicy'] : prefs.spice === 'mild' ? ['mild spice'] : [];
  return [...prefs.diet.map((d) => DIETS.find((x) => x[0] === d)?.[1].replace(/^[^\p{L}]+/u, '').toLowerCase()), ...al, ...sp].filter(Boolean).join(', ');
}
function paintStarters() {
  const h = new Date().getHours();
  const [icon, meal] = h >= 5 && h < 11 ? ['🍳', 'breakfast'] : h >= 11 && h < 15 ? ['🍜', 'lunch'] : h >= 15 && h < 17 ? ['☕', 'coffee & a snack'] : h >= 17 && h < 22 ? ['🍛', 'dinner'] : ['🌙', 'late-night snack'];
  const city = loc?.label?.split(',')[0]?.trim() ?? '';
  const where = city ? `in ${city}` : 'around here';
  const diet = dietWords();
  const cards: [string, string, string, string, string][] = [
    ['meal', icon, `${meal[0].toUpperCase()}${meal.slice(1)} near me, open now`, diet ? `${diet} · ${where}` : where, `Best ${meal} near me ${where} that's open now${diet ? ` (${diet})` : ''}. Give me 3 options with the price per person.`],
    ['pick', '🎯', 'Just pick for me', 'One place + a backup, no list', `Just pick for me: ONE place near me ${where} to eat now (open now, where locals go${diet ? `, ${diet}` : ''}). Commit to one and give one backup — no list.`],
    ['local', '🥘', 'Must-try local dishes', `What ${city || 'this place'} is known for`, `What are the must-try local dishes ${where}, and where near me do they do them best${diet ? ` (${diet})` : ''}?`],
    ['plan', '🗺️', "Plan tomorrow's food day", 'A printable guide with photos', `Plan tomorrow's food day ${where} as a printable guide with photos${diet ? ` (${diet})` : ''}.`],
    ['card', '🪪', 'Show the cook my card', 'Allergies & diet in Thai / Vietnamese', ''],
    ['traps', '⚠️', 'Scams & tourist traps', `What to avoid ${where}`, `Any food scams or tourist traps to avoid ${where}?`],
    ['sick', '🤒', 'I got sick', 'What to do, pharmacy, is ice safe?', `I think I got food poisoning ${where}. What should I do now, and is the ice / street food here safe?`],
    ['link', '📍', 'Paste a Google Maps link', 'Is it worth it? Real prices', ''],
    ['menu', '📷', 'Send a menu photo', 'What to order & cost per person', ''],
    ['bill', '🧾', 'Check a bill', 'Fair price? Right charges? Tip?', ''],
  ];
  STARTERS.clear();
  cards.forEach(([k, , , , p]) => STARTERS.set(k, p));
  $('askQuick').innerHTML = cards.map(([k, i, t, s]) => `<button type="button" data-k="${k}"><span class="st-i" aria-hidden="true">${i}</span><b>${esc(t)}</b><small>${esc(s)}</small></button>`).join('');
}
function fillBox(text: string) {
  askInput.value = text;
  askInput.dispatchEvent(new Event('input'));
  askInput.focus();
  askInput.setSelectionRange(text.length, text.length);
}
async function useStarter(b: HTMLButtonElement) {
  const k = b.dataset.k!;
  if (k === 'card') return openCookCard();
  if (k === 'bill') {
    // photo of the bill → sent straight away with the prompt (see the askFile onchange)
    fillBox('Check this bill: is it fair, are the charges right, should I tip?');
    billAutoSend = true;
    return ($('askFile') as HTMLInputElement).click();
  }
  if (k === 'menu') {
    const diet = dietWords();
    fillBox(`What should I order here? Price per person in ${prefs.homeCurrency}${diet ? ` (${diet})` : ''}.`);
    return ($('askFile') as HTMLInputElement).click();
  }
  if (k === 'link') {
    // if a Maps link is already on the clipboard, use it; otherwise leave the box ready for a paste
    const clip = await navigator.clipboard?.readText?.().catch(() => '') ?? '';
    const url = clip.match(/https?:\/\/(?:maps\.app\.goo\.gl|goo\.gl\/maps|(?:www\.)?google\.[a-z.]+\/maps)\S*/i)?.[0];
    if (url) return submitText(`Is this place worth it? ${url}`);
    return fillBox('Is this place worth it? ');
  }
  const p = STARTERS.get(k);
  if (p) submitText(p);
}
/** Starters go through the box (so they look typed), unless there is a draft in it: then they are sent alone. */
function submitText(text: string) {
  if (askInput.value.trim()) return ask(text);
  askInput.value = text;
  $<HTMLFormElement>('askForm').requestSubmit();
}
/** ?prompt=… (from a shortcut or a shared link) prefills a new chat's box; the URL is cleaned right away. */
function takePromptParam() {
  const u = new URL(location.href);
  const p = u.searchParams.get('prompt');
  if (p === null) return;
  u.searchParams.delete('prompt');
  history.replaceState(history.state, '', u.pathname + u.search + u.hash);
  if (!p.trim()) return;
  show('ask');
  if (chatHistory.length) newChat();
  fillBox(p.slice(0, 2000));
}

/* scroll pill: shown when the reader is away from the bottom; says "New answer" if one landed out of sight */
const chatMsgs = () => [...$('chat').querySelectorAll<HTMLElement>('.msg:not(.rw-menu)')];
const askbarTop = () => document.querySelector('.askbar')?.getBoundingClientRect().top ?? innerHeight;
let pillNew = false;
let pillSig = '';
let pillRaf = 0;
let pillT = 0;
function paintPill() {
  pillRaf = 0;
  const ms = chatMsgs();
  const away = view === 'ask' && ms.length > 0 && !nearBottom();
  const bots = ms.filter((m) => m.classList.contains('bot'));
  const lastBot = bots[bots.length - 1];
  if (!away || (lastBot && lastBot.getBoundingClientRect().top < askbarTop() - 24)) pillNew = false; // its start is in sight
  const pill = $('scrollPill');
  pill.hidden = !away;
  pill.classList.toggle('new', pillNew);
  pill.innerHTML = pillNew ? '<span aria-hidden="true">↓</span> New answer' : '<span aria-hidden="true">↓</span>';
}
function watchChat() {
  const sig = () => {
    const b = $('chat').querySelectorAll('.msg.bot');
    return `${convId}:${b.length}:${b[b.length - 1]?.textContent?.length ?? 0}`;
  };
  pillSig = sig();
  // after a change settles (smooth scrolls included), flag it as new only if it happened out of sight
  new MutationObserver(() => {
    clearTimeout(pillT);
    pillT = window.setTimeout(() => {
      const s = sig();
      const sameChat = s.split(':')[0] === pillSig.split(':')[0];
      if (s !== pillSig && sameChat && view === 'ask' && !nearBottom()) pillNew = true;
      pillSig = s;
      paintPill();
    }, 450);
  }).observe($('chat'), { childList: true, subtree: true, characterData: true });
  addEventListener('scroll', () => { if (!pillRaf) pillRaf = requestAnimationFrame(paintPill); }, { passive: true });
  addEventListener('resize', () => { if (!pillRaf) pillRaf = requestAnimationFrame(paintPill); }, { passive: true });
}
/** Pill tap / Ask tab re-tap: show the latest answer; if its start is already in view, go to the very end. */
function jumpLatest() {
  const ms = chatMsgs();
  const last = ms[ms.length - 1];
  if (!last) return;
  pillNew = false;
  const smooth = !matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (last.getBoundingClientRect().top > 220) reveal(last, smooth);
  else window.scrollTo({ top: document.documentElement.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  paintPill();
}
function setupComposer() {
  if (SpeechRec) {
    $('askMic').hidden = false;
    $('askMic').onclick = () => (dictating ? stopDictation() : startDictation());
  }
  $('scrollPill').onclick = jumpLatest;
  watchChat();
  // place sheet "Ask AI": open the chat with a question about that place (and its Maps link), not sent yet
  $('placeBody').addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-ask-name]');
    if (!b) return;
    closeDialog('placeDlg');
    show('ask');
    fillBox(`Tell me about ${b.dataset.askName}: is it worth it for me, what to order and price per person? ${b.dataset.askUrl ?? ''}`.trim());
  });
}

// Sticky bars (.sticky-tools, .chat-top) sit right under the header: publish its real height as --header.
{
  const top = document.querySelector<HTMLElement>('.top');
  const set = () => top && document.documentElement.style.setProperty('--header', `${top.offsetHeight}px`);
  set();
  if (top && typeof ResizeObserver === 'function') new ResizeObserver(set).observe(top);
}
// Boot: no popups. The inline gate asks for whatever is missing.
setupFilters();
setupSort();
setupListView();
setupConvs();
trackAskbar();
setupComposer();
$('vClose').onclick = () => closeDialog('viewer');
if (loc) setLoc(loc);
if (lastQuery) ($('q') as HTMLInputElement).value = lastQuery;
renderGate();
renderSavedCount();
renderFxChip();
renderAll();
if (!loc && key) gps();
else autoGps();
loadRates();
takePromptParam();
// Answers still running on the server when the page was closed: resume them; ?chat= / a notification tap opens that chat.
resumePending();
{
  const u = new URL(location.href);
  const c = u.searchParams.get('chat');
  if (c) {
    u.searchParams.delete('chat');
    history.replaceState(history.state, '', u.pathname + u.search + u.hash);
    if (convs.some((x) => x.id === c)) openConv(c);
  }
}
navigator.serviceWorker?.addEventListener('message', (e) => {
  if (e.data?.type !== 'open-chat') return;
  show('ask');
  if (e.data.conv && convs.some((x) => x.id === e.data.conv)) openConv(e.data.conv);
});
import { initPwa } from './pwa'; initPwa({ busy: () => busyConvs.size > 0 || convs.some((c) => !!c.pending) }); // service worker, update + install banners, ?view= deep links
