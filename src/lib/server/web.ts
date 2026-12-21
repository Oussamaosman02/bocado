/**
 * Reading the open web safely: fetch public pages only (every redirect hop is checked against private and internal
 * addresses, so a link in a chat cannot reach the server's own network), turn HTML into text, read PDFs and images
 * with a vision model, resolve Google Maps links, and fall back to Browserbase (a real cloud browser) for menu pages
 * that need JavaScript or block plain requests. Page text is always passed to models as untrusted content.
 */
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { chat, untrusted, UNTRUSTED_RULE, type Part } from './llm';
import { modelFor } from './models';
import { searchPlaces, type Place } from './places';

/* ------------------------------------------------------------- safe fetch */

const MAX_BYTES = 8 * 1024 * 1024;
const UA = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140 Mobile Safari/537.36';

function privateIp(ip: string) {
  if (isIP(ip) === 6) {
    const v = ip.toLowerCase();
    if (v.startsWith('::ffff:')) return privateIp(v.slice(7));
    return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80');
  }
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

async function assertPublic(u: URL) {
  if (!/^https?:$/.test(u.protocol)) throw new Error('only http(s) links can be opened');
  if (u.port && !['80', '443'].includes(u.port)) throw new Error('unusual port refused');
  const host = u.hostname.replace(/^\[|\]$/g, '');
  const ips = isIP(host) ? [host] : (await lookup(host, { all: true })).map((x) => x.address);
  if (!ips.length || ips.some(privateIp)) throw new Error('that address is not on the public internet');
}

type Fetched = { url: string; status: number; type: string; buf: Buffer };

/** Browserbase Fetch API: same GET from their network. Used when a site blocks or times out our server (403/429/503, Cloudflare, slow hosts). No JS rendering. */
async function browserbaseFetch(url: string, timeoutMs: number): Promise<Fetched | null> {
  const key = process.env.BROWSERBASE_API_KEY;
  if (!key) return null;
  const res = await fetch('https://api.browserbase.com/v1/fetch', {
    method: 'POST',
    headers: { 'X-BB-API-Key': key, 'content-type': 'application/json' },
    body: JSON.stringify({ url, allowRedirects: true }),
    signal: AbortSignal.timeout(Math.max(timeoutMs, 25_000)),
  });
  if (!res.ok) return null;
  const o: any = await res.json();
  if (typeof o?.content !== 'string') return null;
  const buf = Buffer.from(o.content, o.encoding === 'base64' ? 'base64' : 'utf8');
  if (buf.length > MAX_BYTES) throw new Error('file too large (max 8 MB)');
  return { url, status: Number(o.statusCode) || 200, type: String(o.contentType ?? '').split(';')[0].trim().toLowerCase(), buf };
}

/** GET a public URL (direct first, Browserbase when the site blocks or times out our server). */
export async function safeFetch(url: string, timeoutMs = 15_000): Promise<Fetched> {
  let direct: Fetched | null = null;
  let err: unknown = null;
  try {
    direct = await directFetch(url, timeoutMs);
    if (![403, 429, 503].includes(direct.status)) return direct;
  } catch (e) {
    if (/not on the public internet|only http|unusual port|too large/.test(String((e as Error)?.message))) throw e;
    err = e;
  }
  const bb = await browserbaseFetch(url, timeoutMs).catch(() => null);
  if (bb && bb.status < 400) return bb;
  if (direct) return direct;
  throw err;
}

/** GET a public URL, following up to 5 redirects and checking every hop (no internal network access). */
async function directFetch(url: string, timeoutMs: number): Promise<Fetched> {
  let u = new URL(url);
  for (let hop = 0; hop < 6; hop++) {
    await assertPublic(u);
    const res = await fetch(u, { redirect: 'manual', headers: { 'user-agent': UA, 'accept-language': 'en,es;q=0.8' }, signal: AbortSignal.timeout(timeoutMs) });
    const loc = res.headers.get('location');
    if (res.status >= 300 && res.status < 400 && loc) {
      u = new URL(loc, u);
      continue;
    }
    const len = Number(res.headers.get('content-length') || 0);
    if (len > MAX_BYTES) throw new Error('file too large (max 8 MB)');
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_BYTES) throw new Error('file too large (max 8 MB)');
    return { url: u.toString(), status: res.status, type: (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase(), buf };
  }
  throw new Error('too many redirects');
}

/* --------------------------------------------------------- google maps links */

const MAPS = /^(maps\.app\.goo\.gl|goo\.gl|(www\.)?google\.[a-z.]+|maps\.google\.[a-z.]+)$/i;
export const isMapsLink = (s: string) => {
  try {
    const u = new URL(s);
    return MAPS.test(u.hostname) && (u.hostname.includes('maps') || u.pathname.startsWith('/maps') || u.hostname === 'goo.gl');
  } catch {
    return false;
  }
};

/** Short or long Google Maps link → the place in our own format (searched by name near its coordinates). */
export async function resolveMapsLink(link: string, near: { lat: number; lon: number }): Promise<{ place: Place | null; name: string; url: string }> {
  let u = new URL(link);
  for (let hop = 0; hop < 5 && !/\/maps\/(place|search)\/|[?&](q|query)=/.test(u.toString()); hop++) {
    if (!MAPS.test(u.hostname)) break;
    const res = await fetch(u, { redirect: 'manual', headers: { 'user-agent': UA }, signal: AbortSignal.timeout(10_000) });
    const loc = res.headers.get('location');
    if (!loc) break;
    u = new URL(loc, u);
  }
  const full = u.toString();
  const seg = full.match(/\/maps\/(?:place|search)\/([^/@?]+)/)?.[1];
  const q = u.searchParams.get('q') ?? u.searchParams.get('query');
  const name = decodeURIComponent((seg ?? q ?? '').replace(/\+/g, ' ')).trim();
  const dataId = full.match(/!1s(0x[0-9a-f]+:0x[0-9a-f]+)/i)?.[1];
  const d3 = full.match(/!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/) ?? full.match(/@(-?\d+\.\d+),(-?\d+\.\d+)/);
  const at = d3 ? { lat: +d3[1], lon: +d3[2] } : near;
  if (!name) return { place: null, name: '', url: full };
  const short = name.split(',')[0];
  const r = await searchPlaces({ q: name.length > 90 ? short : name, lat: at.lat, lon: at.lon, multilingual: false, maxKm: 20_000 });
  let place = r.places.find((p) => dataId && p.dataId === dataId) ?? r.places.find((p) => p.name.toLowerCase() === short.toLowerCase()) ?? null;
  if (!place && name !== short) {
    const r2 = await searchPlaces({ q: short, lat: at.lat, lon: at.lon, multilingual: false, maxKm: 20_000 });
    place = r2.places.find((p) => dataId && p.dataId === dataId) ?? r2.places[0] ?? null;
  }
  return { place: place ?? r.places[0] ?? null, name: short, url: full };
}

/* --------------------------------------------------------------- web pages */

const ENT: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
export function htmlToText(html: string) {
  const title = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim() ?? '';
  const desc = html.match(/<meta[^>]+(?:name|property)=["'](?:og:)?description["'][^>]+content=["']([^"']*)/i)?.[1] ?? '';
  const ld = [...html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => m[1].trim()).join('\n').slice(0, 3000);
  const body = html
    .replace(/<(script|style|noscript|svg|iframe|template)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/h\d|\/tr|li|h\d)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&(#\d+|#x[0-9a-f]+|\w+);/gi, (_, e: string) => (e[0] === '#' ? String.fromCodePoint(e[1] === 'x' ? parseInt(e.slice(2), 16) : +e.slice(1)) : (ENT[e] ?? ' ')))
    .replace(/[ \t\f\v ]+/g, ' ')
    .replace(/\s*\n\s*/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
  return { title, text: [desc, body, ld && `Structured data: ${ld}`].filter(Boolean).join('\n\n') };
}

/** Open any link: web page → text; PDF or image → read by the vision model. */
/** Prices like "45.000đ", "299.000", "120k", "฿80", "$12" (at least 3): a page without them is not a usable menu yet. "10:00 đến" is not a price. */
export const hasPrices = (t: string) =>
  (t.match(/\d[\d.,]{1,}\s*(k|đ|₫|vnd|฿|baht|thb|rm|\$|€|usd)(?![\p{L}\d])|(₫|฿|\$|€|\brm\s?)\s*\d|\b\d{2,4}[.,]000\b(?![.,]\d)/giu)?.length ?? 0) >= 3;

export type Rendered = { url: string; title: string; text: string; images: string[]; shots: Buffer[] };

/**
 * Open a page in a real cloud browser (Browserbase session + Playwright over CDP): runs JavaScript, scrolls to load
 * lazy content, returns the visible text, large images on the page and up to `shots` viewport screenshots.
 * For JS-built menus (Wix, menu apps, GrabFood/ShopeeFood) and sites that block plain requests. ~5-15 s, ~$0.0005.
 */
export async function renderPage(url: string, opts: { shots?: number; timeoutMs?: number } = {}): Promise<Rendered | null> {
  const key = process.env.BROWSERBASE_API_KEY;
  if (!key) return null;
  await assertPublic(new URL(url));
  const timeoutMs = opts.timeoutMs ?? 35_000;
  const res = await fetch('https://api.browserbase.com/v1/sessions', {
    method: 'POST',
    headers: { 'x-bb-api-key': key, 'content-type': 'application/json' },
    body: JSON.stringify({ region: 'ap-southeast-1', timeout: Math.ceil(timeoutMs / 1000) + 30, browserSettings: { recordSession: false, logSession: false, blockAds: true, viewport: { width: 1280, height: 1600 } } }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`browser session refused (${res.status})`);
  const session: any = await res.json();
  const { chromium } = await import('playwright-core');
  const browser = await chromium.connectOverCDP(session.connectUrl, { timeout: 15_000 });
  try {
    const page = browser.contexts()[0]?.pages()[0] ?? (await browser.newPage());
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
    await page.waitForLoadState('networkidle', { timeout: 8_000 }).catch(() => {});
    const shots: Buffer[] = [];
    const want = opts.shots ?? 0;
    // Scroll in steps so lazy images/sections load; grab screenshots on the way.
    for (let i = 0; i < Math.max(4, want); i++) {
      if (i < want) shots.push(await page.screenshot({ type: 'jpeg', quality: 70 }));
      const more = await page.evaluate(() => { const y = window.scrollY; window.scrollBy(0, window.innerHeight * 0.9); return window.scrollY > y; });
      if (!more) break;
      await page.waitForTimeout(700);
    }
    const data = await page.evaluate(() => ({
      title: document.title,
      text: document.body?.innerText ?? '',
      images: [...document.images].filter((im) => im.naturalWidth >= 500 && im.naturalHeight >= 500).map((im) => im.currentSrc || im.src),
    }));
    return { url: page.url(), title: data.title, text: data.text.replace(/\n{3,}/g, '\n\n').trim(), images: [...new Set(data.images)].filter((u) => /^https?:/.test(u)).slice(0, 20), shots };
  } finally {
    await browser.close().catch(() => {});
    // Release now so billing stops (closing the CDP socket alone can leave it running until timeout).
    fetch(`https://api.browserbase.com/v1/sessions/${session.id}`, { method: 'POST', headers: { 'x-bb-api-key': key, 'content-type': 'application/json' }, body: JSON.stringify({ status: 'REQUEST_RELEASE' }) }).catch(() => {});
  }
}

/** Open any link: web page → text (rendered in a real browser when the plain HTML is empty or blocked); PDF or image → read by the vision model. */
export async function readUrl(url: string, question: string) {
  let r: Awaited<ReturnType<typeof safeFetch>> | null = null;
  try {
    r = await safeFetch(url);
  } catch (e) {
    if (/not on the public internet|only http|unusual port|too large/.test(String((e as Error)?.message))) throw e;
  }
  if (r && r.status < 400 && (r.type === 'application/pdf' || r.type.startsWith('image/'))) {
    const kind = r.type === 'application/pdf' ? 'pdf' : 'image';
    const out = await readFiles([{ kind, name: r.url.split('/').pop() || kind, data: `data:${r.type};base64,${r.buf.toString('base64')}` }], question);
    return { url: r.url, title: '', text: out.text, cost: out.cost };
  }
  const plain = r && r.status < 400 ? htmlToText(r.buf.toString('utf8')) : null;
  if (plain && plain.text.length >= 400) return { url: r!.url, title: plain.title, text: plain.text.slice(0, 12_000), cost: 0 };
  // Empty (JavaScript-built) or blocked page: open it in a real browser.
  const page = await renderPage(url, { shots: 2 }).catch((e) => {
    console.warn('renderPage failed', url, (e as Error)?.message);
    return null;
  });
  if (!page) {
    if (plain) return { url: r!.url, title: plain.title, text: plain.text, cost: 0 };
    throw new Error(r ? `the site answered ${r.status}` : 'the site could not be reached');
  }
  if (page.text.length >= 400) return { url: page.url, title: page.title, text: page.text.slice(0, 12_000), cost: 0 };
  // Still almost no text (menu drawn as images/canvas): read the screenshots.
  const out = await readFiles(page.shots.map((b, i) => ({ kind: 'image' as const, name: `page-${i + 1}.jpg`, data: `data:image/jpeg;base64,${b.toString('base64')}` })), question);
  return { url: page.url, title: page.title, text: [page.text, out.text].filter(Boolean).join('\n\n'), cost: out.cost };
}

/* ------------------------------------------------------- photos and PDFs */

export type Attachment = { kind: 'image' | 'pdf'; name: string; data: string };

/** Vision specialist: turns photos/PDFs (menus, ingredient lists, receipts, screenshots) into faithful text. */
export async function readFiles(files: Attachment[], question: string) {
  const parts: Part[] = [
    {
      type: 'text',
      text: `The traveller attached ${files.length} file(s) and asks: "${question.slice(0, 800)}".
Transcribe everything useful, faithfully: dish names with prices (keep the currency), ingredients and allergens, place names, addresses, opening hours, totals on receipts, and any text in screenshots (e.g. a Google Maps place: name, rating, address). Translate non-English text to English but keep original names in brackets. Describe photos of food/places briefly. Never guess prices that are not visible. Plain text, compact.`,
    },
  ];
  for (const f of files) {
    if (f.kind === 'pdf') parts.push({ type: 'file', file: { filename: f.name || 'file.pdf', file_data: f.data } });
    else parts.push({ type: 'image_url', image_url: { url: f.data } });
  }
  const r = await chat({ ...modelFor('menuReader'), task: 'attachments', maxTokens: 3000, timeoutMs: 90_000, messages: [{ role: 'system', content: UNTRUSTED_RULE }, { role: 'user', content: parts }] });
  return { text: r.content.trim(), cost: r.cost };
}

export const wrapWeb = (src: string, text: string) => untrusted(src, text);
