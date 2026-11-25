import { md, esc } from '../lib/md';
import { hideFollowups, splitFollowups } from '../lib/followups';
import { countryAt, countryByCode } from '../lib/countries';

/* ======================================================================= types */

type Travel = 'walk' | 'drive' | 'both';
type Prefs = { diet: string[]; notes: string; homeCurrency: string; partySize: number; chinese: boolean; travel?: Travel };
type Loc = { lat: number; lon: number; label: string; cc?: string };
type Place = {
  id: string; name: string; rating: number | null; reviews: number; score: number; type: string; types?: string[]; address: string;
  lat: number; lon: number; distanceM: number | null; price: string | null; priceMin: number | null; priceMax: number | null;
  openState: string; openNow: boolean | null; thumbnail: string | null; mapsUrl: string; badges: string[];
  hours?: Record<string, string> | null; cuisine?: string | null; website?: string | null;
};
type Priced = { name: string; price: number | null };
type Analysis = {
  placeId: string; name: string; currency: string; verdict: string; headline: string;
  cost: { low: number; typical: number; high: number; includesExtras: boolean; extrasNote: string; typicalOrder: Priced[] };
  reportedSpend: { distribution: { price: string; percentage: number }[]; fromReviews: string[] };
  diet: { fits: string; note: string; safe: Priced[]; avoid: string[] };
  match: { score: number; note: string; items: Priced[] };
  mustOrder: (Priced & { why: string })[];
  trust: { score: number; flags: string[]; note: string };
  redFlags: string[]; goodToKnow: string[];
  chinese: { summary: string; mentions: number; dishes: string[]; warnings: string[] } | null;
  photos: { visitors: string[]; place: string[] };
  menu: { currency: string; items: { name: string; price: number | null; tags: string[] }[]; priceNotes: string; source: string };
  costUsd: number;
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
  ['no-pork', '🐷 No pork'], ['halal', '☪️ Halal'], ['vegetarian', '🥬 Vegetarian'], ['vegan', '🌱 Vegan'], ['no-alcohol', '🚫🍺 No alcohol'],
  ['no-beef', '🐄 No beef'], ['no-seafood', '🦐 No seafood'], ['gluten-free', '🌾 Gluten-free'], ['nut-allergy', '🥜 Nut allergy'], ['not-spicy', '🌶️ Not spicy'],
];
const TAG_FOR_DIET: Record<string, string[]> = {
  'no-pork': ['pork'], halal: ['pork', 'alcohol'], vegetarian: ['pork', 'beef', 'chicken', 'seafood'], vegan: ['pork', 'beef', 'chicken', 'seafood', 'dairy', 'egg'],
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
  set(k: string, v: unknown) {
    try {
      localStorage.setItem(`bocado:${k}`, JSON.stringify(v));
    } catch {
      /* private mode / quota */
    }
  },
};

let prefs: Prefs = store.get('prefs', { diet: ['no-pork'], notes: '', homeCurrency: 'EUR', partySize: 2, chinese: true });
let key: string = store.get('key', '');
let loc: Loc | null = store.get('loc', null);
let saved: Record<string, Place> = store.get('saved', {});
let analyses: Record<string, Analysis> = store.get('analyses', {});
/* Conversations live on this phone: [{id, title, turns, archived…}]; the old single chat becomes the first one. */
type Conv = { id: string; title: string; created: number; updated: number; archived?: boolean; titled?: boolean; turns: Turn[] };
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
  $('fxLabel').textContent = h != null && cur !== prefs.homeCurrency ? `${money(step, cur)} ≈ ${money(h, prefs.homeCurrency)}` : prefs.homeCurrency;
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
}
const nominatim = (path: string) => fetch(`https://nominatim.openstreetmap.org/${path}${path.includes('?') ? '&' : '?'}accept-language=en`).then((r) => r.json());
function gps(): Promise<boolean> {
  return new Promise((resolve) => {
    if (!navigator.geolocation) return resolve(false);
    navigator.geolocation.getCurrentPosition(
      async (p) => {
        const l: Loc = { lat: p.coords.latitude, lon: p.coords.longitude, label: 'Near me', cc: loc?.cc };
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
        if (lastQuery) search(lastQuery);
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
  };
  key = ($('pKey') as HTMLInputElement).value.trim();
  store.set('prefs', prefs);
  store.set('key', key);
  renderFxChip();
  renderGate();
  renderAll();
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
  return sortPlaces(filtered, f);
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
  { k: 'trust', icon: '🛡️', label: 'Review trust', hint: 'Least likely to have fake reviews', dir: 'desc', up: 'Least trusted first', down: 'Most trusted first' },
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
    case 'trust': return analyses[p.id]?.trust.score ?? null;
    case 'closes': return closesAt(p);
    case 'local': return (p.badges.includes('local') ? 1 : 0) + (p.badges.includes('zh') ? 1 : 0);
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
    [w.local, (p.badges.includes('local') ? 0.5 : 0) + (p.badges.includes('zh') ? 0.5 : 0)],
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
    ['Open now', filters.open === 'now', toggle(() => (filters.open = filters.open === 'now' ? 'any' : 'now'))],
    [`${ICON.walk} ≤ ${filters.walkMin} min`, filters.distMode === 'walk', toggle(() => (filters.distMode = filters.distMode === 'walk' ? 'any' : 'walk'))],
    ['4.5★+', filters.minRating >= 4.5, toggle(() => (filters.minRating = filters.minRating >= 4.5 ? DEFAULT_FILTERS.minRating : 4.5))],
    ["Locals' picks", filters.local, toggle(() => (filters.local = !filters.local))],
    ['Hidden gems', filters.gems, toggle(() => (filters.gems = !filters.gems))],
    ['No chains', filters.chains, toggle(() => (filters.chains = !filters.chains))],
    ['Open late', filters.open === 'late', toggle(() => (filters.open = filters.open === 'late' ? 'any' : 'late'))],
  ];
  if (filters.cuisines.length) {
    chips.splice(1, 0, [`${esc(filters.cuisines.slice(0, 2).join(', '))}${filters.cuisines.length > 2 ? '…' : ''} ✕`, true, toggle(() => (filters.cuisines = []))]);
  }
  el.innerHTML = '';
  for (const [html, on, fn] of chips) {
    const b = document.createElement('button');
    b.className = `chip${on ? ' on' : ''}`;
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
      ${diet || badges ? `<div class="tags">${diet}${badges}</div>` : ''}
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
  { label: 'Trust', k: 'trust', cls: 'num', cell: (p) => (analyses[p.id]?.trust.score != null ? String(analyses[p.id].trust.score) : '–') },
  {
    label: 'Local', k: 'local',
    cell: (p) => [p.badges.includes('local') ? '<span class="tag local">Local</span>' : '', p.badges.includes('zh') ? '<span class="tag zh">中文</span>' : '', p.badges.includes('hidden-gem') ? '<span class="tag gem">💎</span>' : '', p.badges.includes('few-reviews') ? '<span class="tag few">Few</span>' : ''].join('') || '<span class="mu">–</span>',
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
        <div class="meta">${p.rating ? `<b>${p.rating.toFixed(1)}</b><span class="star">★</span><span>(${p.reviews.toLocaleString()})</span>` : ''}<span>· ${esc(p.cuisine ?? p.type)}</span>${p.price ? `<span>· ${esc(p.price)}</span>` : ''}${d != null ? `<span>· ${distLabel(d)} (${metersLabel(d)})</span>` : ''}</div>
        <div class="meta" id="pOpen">${p.openState ? `<span class="${p.openNow ? 'open' : 'closed'}">${esc(p.openState)}</span>` : ''}</div>
        <div class="tags" style="margin-top:6px">${p.badges.map((b) => (BADGE[b] ? `<span class="tag ${BADGE[b][0]}">${BADGE[b][1]}</span>` : '')).join('')}</div>
      </div>
      <div class="actions" id="pActions"></div>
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

  await loadProfile(p);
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
    `<button class="act" id="aShare"><span class="bubble">${ICON.share}</span>Share</button>`,
  ].filter(Boolean);
  $('pActions').innerHTML = items.join('');
  $('aAi').onclick = () => runAi(p);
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
    analyses[p.id] = a;
    analyses = Object.fromEntries(Object.entries(analyses).slice(-120));
    store.set('analyses', analyses);
    if (currentPlace?.id === p.id) renderAiBlock(p);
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

function renderAnalysis(box: HTMLElement, a: Analysis) {
  const cur = a.currency;
  const bad = new Set(prefs.diet.flatMap((d) => TAG_FOR_DIET[d] ?? []));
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
    </div>
    ${prefs.diet.length ? `<div><h4>Your diet</h4><div class="diet-${a.diet.fits}">${dietIcon} ${esc(a.diet.note)}</div>
      ${a.diet.safe.length ? `<div class="small" style="margin-top:6px">Safe picks</div>${pricedList(a.diet.safe.slice(0, 6), cur)}` : ''}
      ${a.diet.avoid.length ? `<div class="small diet-no">Avoid: ${a.diet.avoid.map(esc).join(', ')}</div>` : ''}</div>` : ''}
    ${lastQuery ? `<div><h4>Fits “${esc(lastQuery)}” · ${a.match.score}/100</h4><div class="meter"><i style="width:${a.match.score}%"></i></div><div class="small">${esc(a.match.note)}</div>${pricedList(a.match.items.slice(0, 4), cur)}</div>` : ''}
    ${a.mustOrder.length ? `<div><h4>Order this</h4><ul class="ul">${a.mustOrder.map((m) => `<li><b>${esc(m.name)}</b>${m.price != null ? ` · ${both(m.price, cur)}` : ''}<div class="small">${esc(m.why)}</div></li>`).join('')}</ul></div>` : ''}
    <div><h4>Trust ${a.trust.score}/100</h4><div class="meter"><i style="width:${a.trust.score}%;background:${a.trust.score >= 70 ? 'var(--good)' : a.trust.score >= 45 ? 'var(--warn)' : 'var(--bad)'}"></i></div>
      <div class="small">${esc(a.trust.note)}</div>${a.trust.flags.length ? `<ul class="ul small">${a.trust.flags.map((f) => `<li>${esc(f)}</li>`).join('')}</ul>` : ''}</div>
    ${a.chinese ? `<div class="zh"><h4>中文 Chinese travellers · ${a.chinese.mentions} notes</h4>${esc(a.chinese.summary)}${a.chinese.dishes.length ? `<div class="small">They recommend: ${a.chinese.dishes.map(esc).join(', ')}</div>` : ''}${a.chinese.warnings.length ? `<div class="small diet-no">${a.chinese.warnings.map(esc).join(' · ')}</div>` : ''}</div>` : ''}
    ${a.redFlags.length ? `<div><h4>Red flags</h4><ul class="ul">${a.redFlags.map((f) => `<li>${esc(f)}</li>`).join('')}</ul></div>` : ''}
    ${a.goodToKnow.length ? `<div><h4>Good to know</h4><ul class="ul">${a.goodToKnow.map((f) => `<li>${esc(f)}</li>`).join('')}</ul></div>` : ''}
    ${photos.length ? `<div><h4>Visitors' photos</h4><div class="strip">${photos.map((u) => `<img src="${esc(u)}" loading="lazy" alt="">`).join('')}</div></div>` : ''}
    ${a.menu.items.length ? `<details><summary>Full menu · ${a.menu.items.length} items</summary>
      ${a.menu.priceNotes ? `<div class="small">${esc(a.menu.priceNotes)}</div>` : ''}
      <input class="menu-search" placeholder="Search the menu: chocolate, coffee, chicken…">
      <ul class="menu-list">${a.menu.items.map((i) => `<li class="${i.tags.some((t) => bad.has(t)) ? 'bad' : ''}" data-s="${esc((i.name + ' ' + i.tags.join(' ')).toLowerCase())}"><span>${esc(i.name)}${i.tags.slice(0, 3).map((t) => `<span class="mtag">${esc(t)}</span>`).join('')}</span><span class="price">${i.price != null ? both(i.price, cur) : ''}</span></li>`).join('')}</ul></details>` : ''}
    <div class="small">AI cost of this check: $${a.costUsd.toFixed(3)}</div>`;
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
        analyses[p.id] = await api<Analysis>('/api/analyze', { placeId: p.id, prefs, query: lastQuery });
        store.set('analyses', analyses);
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
  convs.sort((a, b) => b.updated - a.updated);
  if (convs.length > 80) convs = convs.slice(0, 80);
  store.set('chats', convs);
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
  ps.forEach((p) => chatPlaces.set(p.id, p));
  store.set('chatPlaces', [...chatPlaces].slice(-250));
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
async function answer(conv: Conv, text: string, files: Pending[]) {
  const here = loc;
  if (!here) return;
  const turns = conv.turns;
  if (convId === conv.id) chatHistory = turns;
  busyConvs.add(conv.id);
  saveConvs();
  turns.push({ role: 'user', content: text, files: files.map(({ kind, name, thumb }) => ({ kind, name, thumb })) });
  let stopped = false;
  let failed = false;
  const work = workCard(() => { stopped = true; ctrl.abort(); });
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
  const tick = setInterval(() => {
    if (Date.now() - lastEvent > 100_000) ctrl.abort();
  }, 2000);
  try {
    const r = await fetch('/api/chat', {
      signal: ctrl.signal,
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-app-key': key },
      body: JSON.stringify({ history: turns.map(({ role, content, ctx }) => ({ role, content, ctx })), attachments: files.map(({ kind, name, data }) => ({ kind, name, data })), lat: here.lat, lon: here.lon, city: here.label, cc: here.cc, prefs }),
    });
    if (r.status === 413) throw new Error('Those files are too big: try fewer photos or a smaller PDF.');
    if (!r.ok || !r.body) throw new Error((await r.json().catch(() => ({}))).error ?? `Request failed (${r.status})`);
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    let answer = '';
    let ctx = '';
    let chips: string[] = [];
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const e = JSON.parse(line);
        lastEvent = Date.now();
        if (e.t === 'delta') {
          liveText += e.text;
          work.writing();
          if (!paintQueued) {
            paintQueued = true;
            requestAnimationFrame(paintLive);
          }
          continue;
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
          answer = f.text;
          if (f.chips.length && !chips.length) chips = f.chips;
        }
        else if (e.t === 'done') ctx = e.ctx;
        else if (e.t === 'chips') chips = Array.isArray(e.items) ? e.items.map(String).slice(0, 4) : [];
        else if (e.t === 'error') throw new Error(e.text);
      }
    }
    turns.push({ role: 'assistant', content: answer || '(no answer)', ctx, extras, chips: chips.length ? chips : undefined });
  } catch (err: any) {
    liveText = hideFollowups(liveText).trimEnd();
    if (stopped) turns.push({ role: 'assistant', content: `${liveText ? `${liveText}\n\n` : ''}(stopped)`, extras });
    else {
      failed = true;
      const msg = err?.name === 'AbortError' ? 'This is taking too long: the data source seems stuck. Please ask again in a moment.' : err.message;
      turns.push({ role: 'assistant', content: liveText ? `${liveText}\n\n⚠️ ${msg}` : `⚠️ ${msg}`, extras });
    }
  }
  clearInterval(tick);
  work.stop();
  if (turns.length > 40) turns.splice(0, turns.length - 40);
  conv.updated = Date.now();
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
    if (lastQuery) search(lastQuery);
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
($('askFile') as HTMLInputElement).onchange = (e) => {
  const inp = e.target as HTMLInputElement;
  if (inp.files) addFiles(inp.files).finally(() => (inp.value = ''));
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
  askInput.placeholder = note || (dictating ? 'Listening… tap the mic to stop' : 'Ask or paste a link…');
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
  return prefs.diet.map((d) => DIETS.find((x) => x[0] === d)?.[1].replace(/^[^\p{L}]+/u, '').toLowerCase()).filter(Boolean).join(', ');
}
function paintStarters() {
  const h = new Date().getHours();
  const [icon, meal] = h >= 5 && h < 11 ? ['🍳', 'breakfast'] : h >= 11 && h < 15 ? ['🍜', 'lunch'] : h >= 15 && h < 17 ? ['☕', 'coffee & a snack'] : h >= 17 && h < 22 ? ['🍛', 'dinner'] : ['🌙', 'late-night snack'];
  const city = loc?.label?.split(',')[0]?.trim() ?? '';
  const where = city ? `in ${city}` : 'around here';
  const diet = dietWords();
  const cards: [string, string, string, string, string][] = [
    ['meal', icon, `${meal[0].toUpperCase()}${meal.slice(1)} near me, open now`, diet ? `${diet} · ${where}` : where, `Best ${meal} near me ${where} that's open now${diet ? ` (${diet})` : ''}. Give me 3 options with the price per person.`],
    ['local', '🥘', 'Must-try local dishes', `What ${city || 'this place'} is known for`, `What are the must-try local dishes ${where}, and where near me do they do them best${diet ? ` (${diet})` : ''}?`],
    ['plan', '🗺️', "Plan tomorrow's food day", 'A printable guide with photos', `Plan tomorrow's food day ${where} as a printable guide with photos${diet ? ` (${diet})` : ''}.`],
    ['traps', '⚠️', 'Scams & tourist traps', `What to avoid ${where}`, `Any food scams or tourist traps to avoid ${where}?`],
    ['link', '📍', 'Paste a Google Maps link', 'Is it worth it? Real prices', ''],
    ['menu', '📷', 'Send a menu photo', 'What to order & cost per person', ''],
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
loadRates();
takePromptParam();
import { initPwa } from './pwa'; initPwa(); // service worker, update + install banners, ?view= deep links
