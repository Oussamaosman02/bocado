/* Answer rules the orchestrator enforces in code (no imports: scripts/rules-check.ts runs this file with plain node).
 * - opening hours: is a place open now / until X at the user's local time, from its weekly hours (Google's open_now is not trusted)
 * - walking limits: "menos de 5 min", "cerca", "no muy lejos" → max minutes
 * - ruled-out places: "ya fuimos ayer", "cerrado", "está lejos", "no una cadena" → never recommend again in that chat */

const TZ: Record<string, string> = { TH: 'Asia/Bangkok', VN: 'Asia/Ho_Chi_Minh', KH: 'Asia/Phnom_Penh', LA: 'Asia/Vientiane', MY: 'Asia/Kuala_Lumpur', SG: 'Asia/Singapore', ID: 'Asia/Jakarta', PH: 'Asia/Manila', JP: 'Asia/Tokyo', KR: 'Asia/Seoul', CN: 'Asia/Shanghai', HK: 'Asia/Hong_Kong', TW: 'Asia/Taipei', IN: 'Asia/Kolkata', MM: 'Asia/Yangon', ES: 'Europe/Madrid', PT: 'Europe/Lisbon', FR: 'Europe/Paris', IT: 'Europe/Rome', DE: 'Europe/Berlin', GB: 'Europe/London' };
const DAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const hhmm = (m: number) => `${String(Math.floor((((m % 1440) + 1440) % 1440) / 60)).padStart(2, '0')}:${String((((m % 1440) + 1440) % 1440) % 60).padStart(2, '0')}`;

export type Clock = { day: number; min: number; tz: string; label: string };

/** Local weekday (0 = Sunday) and minutes since midnight at the user's spot: country time zone, else from the longitude. */
export function localClock(cc: string | undefined, lon: number, d = new Date()): Clock {
  const tz = TZ[(cc ?? '').toUpperCase()];
  let day: number;
  let min: number;
  if (tz) {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long', hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(d).map((x) => [x.type, x.value]));
    day = DAYS.indexOf(String(p.weekday).toLowerCase());
    min = (+p.hour % 24) * 60 + +p.minute;
  } else {
    const t = new Date(d.getTime() + Math.round(lon / 15) * 3_600_000);
    day = t.getUTCDay();
    min = t.getUTCHours() * 60 + t.getUTCMinutes();
  }
  return { day, min, tz: tz ?? `UTC${lon >= 0 ? '+' : ''}${Math.round(lon / 15)}`, label: `${DAYS[day][0].toUpperCase()}${DAYS[day].slice(1)} ${hhmm(min)}` };
}

/* ------------------------------------------------------------ opening hours */

/** "11 AM–2 PM, 5–10 PM" / "Open 24 hours" / "Closed" / "07:00–22:00" → [from, to) in minutes; to > 1440 = past midnight. null = unreadable. */
export function parseHours(s: string): [number, number][] | null {
  const t = s.replace(/[\u202f\u2009\u00a0]/g, ' ').replace(/[–—−]/g, '-').trim().toLowerCase();
  if (!t) return null;
  if (/24\s*hours|24\/7|open 24|24h/.test(t)) return [[0, 1440]];
  if (/^closed$|^cerrado$/.test(t)) return [];
  const out: [number, number][] = [];
  for (const part of t.split(/[,;]/)) {
    const m = part.match(/(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?\s*(?:-|to)\s*(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm|a\.m\.|p\.m\.)?/);
    if (!m) continue;
    const mer = (x?: string) => (x ? (x[0] === 'p' ? 'pm' : 'am') : undefined);
    const to24 = (h: number, mi: number, me?: string) => (me === 'am' ? (h % 12) * 60 + mi : me === 'pm' ? ((h % 12) + 12) * 60 + mi : h * 60 + mi);
    const eMer = mer(m[6]);
    let sMer = mer(m[3]);
    const end = to24(+m[4], +(m[5] ?? 0), eMer);
    if (!sMer && eMer) {
      sMer = eMer;
      if (to24(+m[1], +(m[2] ?? 0), sMer) > end && eMer === 'pm') sMer = 'am'; // "11–2 PM" = 11 AM–2 PM
    }
    const start = to24(+m[1], +(m[2] ?? 0), sMer);
    out.push([start, end <= start ? end + 1440 : end]);
  }
  return out.length ? out : null;
}

export type OpenCheck = { status: 'open' | 'closed' | 'closes_early' | 'unknown'; today?: string; closes?: string; why: string };

/** Is the place open at `clock` (and still open at `untilMin`, minutes from today's midnight, may pass 1440)? Only its weekly hours count. */
export function openCheck(hours: Record<string, string> | null | undefined, clock: Pick<Clock, 'day' | 'min'>, untilMin?: number | null, openState = ''): OpenCheck {
  if (/permanently closed|temporarily closed/i.test(openState)) return { status: 'closed', why: openState };
  const get = (d: number) => {
    if (!hours) return undefined;
    const k = Object.keys(hours).find((x) => x.toLowerCase().replace(/[^a-z]/g, '').startsWith(DAYS[(d + 7) % 7]));
    return k ? String(hours[k]) : undefined;
  };
  const todayS = get(clock.day);
  const today = todayS != null ? parseHours(todayS) : null;
  if (!today) return { status: 'unknown', today: todayS, why: hours ? `hours for today not readable${todayS ? ` ("${todayS}")` : ''}` : 'no opening hours on Google' };
  const yS = get(clock.day - 1);
  const spill = ((yS != null && parseHours(yS)) || []).filter(([, t]) => t > 1440).map(([f, t]) => [f - 1440, t - 1440] as [number, number]);
  const slot = [...spill, ...today].find(([f, t]) => clock.min >= f && clock.min < t);
  if (!slot) {
    const next = today.find(([f]) => f > clock.min);
    return { status: 'closed', today: todayS, why: `closed now (${hhmm(clock.min)}); today ${todayS}${next ? `, opens ${hhmm(next[0])}` : ''}` };
  }
  const closes = slot[1] - slot[0] >= 1440 ? '24h' : hhmm(slot[1]);
  if (untilMin != null && slot[1] - slot[0] < 1440 && untilMin > slot[1]) return { status: 'closes_early', today: todayS, closes, why: `open now but closes ${closes}, before ${hhmm(untilMin)}` };
  return { status: 'open', today: todayS, closes, why: `open now, closes ${closes} (today ${todayS})` };
}

/* ------------------------------------------------- what the user asked for */

export type Asks = {
  open: boolean; // must be open now
  until: number | null; // and still open at this minute of today (may pass 1440)
  walkMax: number | null; // max minutes on foot (or by car when mode = drive)
  anyDistance: boolean; // "no me importa la distancia"
};

const OPEN_RE = /\b(abiert[oa]s?|abra|abren|open|abierto ahora|open now)\b/i;
const STILL_RE = /\b(siga|sigan|sigue|still|stay|stays)\s+(abiert[oa]s?|open)\b/i;
const UNTIL_RE = /\b(?:hasta|until|till|til)\s+(?:al menos\s+)?(?:las?\s+)?(\d{1,2})(?:[:.h](\d{2}))?\s*(h\b|am\b|pm\b|de la noche|de la tarde|de la mañana)?/i;
const LIMIT_RE = /(?:menos\s+de?|menos\s+d|m[aá]x(?:imo)?|no\s+m[aá]s\s+de|a\s+no\s+m[aá]s\s+de|under|less\s+than|within|at\s+most|<)\s*(\d{1,2})\s*(?:min|mins|minutos?|minutes?|')/i;
const MIN_WALK_RE = /\b(\d{1,2})\s*(?:min|mins|minutos?|minutes?)\s*(?:andando|caminando|a pie|walking|walk|on foot)/i;
const ANY_DIST_RE = /(no me importa|da igual|me da igual|sin importar|no importa|don'?t care about|regardless of|any) (?:la )?(distancia|distance)/i;

/** Hard requirements in one user message (minutes are the user's local clock). */
export function parseAsks(text: string, clock: Pick<Clock, 'min'>): Asks {
  const t = text.normalize('NFC');
  const a: Asks = { open: false, until: null, walkMax: null, anyDistance: ANY_DIST_RE.test(t) };
  const u = t.match(UNTIL_RE);
  if (OPEN_RE.test(t) || STILL_RE.test(t) || (u && /abiert|open|cierr|clos/i.test(t))) a.open = true;
  if (a.open && u) {
    let h = +u[1];
    const mi = +(u[2] ?? 0);
    const tag = (u[3] ?? '').toLowerCase();
    if ((tag === 'pm' || tag.includes('noche') || tag.includes('tarde')) && h < 12) h += 12;
    if (tag === 'am' && h === 12) h = 0;
    let m = h * 60 + mi;
    if (m <= clock.min) m = h < 12 && (h + 12) * 60 + mi > clock.min && tag !== 'am' ? m + 720 : m + 1440; // "hasta las 11" at 20:00 = 23:00; "hasta la 1" at 22:00 = 01:00
    a.until = m;
  } else if (a.open && STILL_RE.test(t)) a.until = clock.min + 45; // "que siga abierto": not about to close
  if (!a.anyDistance) {
    const l = t.match(LIMIT_RE) ?? t.match(MIN_WALK_RE);
    if (l && !t.match(LIMIT_RE) && /\blejos\b|\bfar\b/i.test(t)) a.walkMax = Math.min(10, +l[1] - 1); // "está lejos, 16 min andando" = that one is too far
    else if (l) a.walkMax = +l[1];
    else if (/\bmuy\s+(muy\s+)?cerca\b|\bvery\s+(close|near)\b|\bjust\s+around\b|\bnext door\b/i.test(t)) a.walkMax = 5;
    else if (/\bcerca\b|\bcercano\b|\bno\s+(?:est[eéa]\s+|quede\s+|sea\s+)?(?:muy|tan|demasiado)\s+lejos\b|\bnear(by)?\b|\bclose\s+(by|to me|to us)\b|\bnot\s+(too\s+)?far\b|\bwalking distance\b/i.test(t)) a.walkMax = 10;
  }
  return a;
}

/** Short follow-ups ("Cerrado", "¿Otra opción?", "Seguro que hay alguno con 1k reseñas") keep the previous turn's requirements. */
export function mergeAsks(now: Asks, prev: Asks | null, text: string): Asks {
  if (!prev || text.trim().length > 90) return now;
  return {
    open: now.open || prev.open,
    until: now.until ?? (now.open ? null : prev.until),
    walkMax: now.anyDistance ? null : (now.walkMax ?? prev.walkMax),
    anyDistance: now.anyDistance,
  };
}

/** Kept in the turn ctx so the next turn can inherit it: "rules: open until 23:00; walk<=5". */
export const asksLine = (a: Asks) => {
  const parts = [a.open ? `open${a.until != null ? ` until ${hhmm(a.until)}` : ''}` : '', a.walkMax != null ? `walk<=${a.walkMax}` : ''].filter(Boolean);
  return parts.length ? `rules: ${parts.join('; ')}` : '';
};
export function asksFromLine(ctx: string, clock: Pick<Clock, 'min'>): Asks | null {
  const l = ctx.split('\n').find((x) => x.startsWith('rules: '));
  if (!l) return null;
  const u = l.match(/until (\d{2}):(\d{2})/);
  let until = u ? +u[1] * 60 + +u[2] : null;
  if (until != null && until <= clock.min) until += 1440;
  const w = l.match(/walk<=(\d+)/);
  return { open: /\bopen\b/.test(l), until, walkMax: w ? +w[1] : null, anyDistance: false };
}

/* --------------------------------------------------------- ruled-out places */

export type RuledOut = { id: string; name: string; why: string };
const RULE_OUT: [RegExp, string][] = [
  [/\bya\s+(?:fuimos|hemos\s+ido|estuvimos|comimos|lo\s+probamos|desayunamos|cenamos)\b|\balready\s+(?:been|went|ate|tried)\b|\bwe\s+went\s+there\b/i, 'already been there'],
  [/\bcerrad[oa]s?\b|\bclosed\b|\bno\s+est[aá]\s+abiert/i, 'closed'],
  [/(?<!\bno\s)\b(?:est[aá]|queda|es|is|too)\s+(?:muy\s+|demasiado\s+|bastante\s+)?(?:lejos|far)\b/i, 'too far'],
  [/\bno\s+(?:una\s+|un\s+)?(?:cadena|franquicia)\b|\bnot\s+a\s+chain\b|\bno\s+chains?\b/i, 'user wants no chains'],
  [/\bno\s+(?:me|nos)\s+gust(?:a|ó)\b|\bdon'?t\s+like\b/i, 'user does not like it'],
];
const STOP = new Set(['restaurant', 'restaurante', 'cafe', 'coffee', 'caffee', 'bakery', 'house', 'kitchen', 'food', 'sushi', 'pizza', 'bistro', 'quan', 'nha', 'hang', 'the', 'and', 'old', 'town', 'city', 'bar', 'grill', 'shop', 'store', 'mart', 'brunch', 'thai', 'vietnamese', 'chiang', 'hanoi', 'hoi', 'an']);
const fold = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/gi, 'd').toLowerCase().replace(/[’'`]/g, '');
const words = (s: string) => fold(s).split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !STOP.has(w));

/** Which known place does the message talk about? Distinctive name words (≥ 4 letters, not "restaurant"/"cafe"…). */
export function mentionedPlace(text: string, known: { id: string; name: string }[]) {
  const msg = new Set(fold(text).split(/[^a-z0-9]+/));
  return known.find((k) => words(k.name).some((w) => msg.has(w))) ?? null;
}

/** The user rules out a place: the one they name, else the previous answer's pick. */
export function ruledOutBy(text: string, known: { id: string; name: string }[], lastPick: { id: string; name: string } | null): RuledOut | null {
  const hit = RULE_OUT.find(([re]) => re.test(text));
  if (!hit) return null;
  const p = mentionedPlace(text, known) ?? lastPick;
  return p ? { id: p.id, name: p.name, why: hit[1] } : null;
}

export const ruledLine = (r: RuledOut) => `✗ ${r.name.replace(/[=\n]/g, ' ').slice(0, 60)}=${r.id} (${r.why})`;
export function ruledFromCtx(ctxs: string[]): RuledOut[] {
  const out = new Map<string, RuledOut>();
  for (const c of ctxs)
    for (const l of c.split('\n')) {
      const m = l.match(/^✗ (.+)=([A-Za-z0-9_-]{10,}) \((.+)\)$/);
      if (m) out.set(m[2], { name: m[1], id: m[2], why: m[3] });
    }
  return [...out.values()];
}

/** The answer's pick: its first Google Maps link with a place id. */
export function pickOf(answer: string): { id: string; name: string } | null {
  const m = answer.match(/\[([^\]]{2,120})\]\((https:\/\/www\.google\.com\/maps\/[^)\s]*?(?:query_place_id|destination_place_id)=([A-Za-z0-9_-]{10,})[^)\s]*)\)/);
  return m ? { id: m[3], name: m[1].replace(/[*_]/g, '').trim() } : null;
}

export const minutesSaid = (line: string, n: number) => new RegExp(`\\b${n}\\s*(min|minutos?|minutes?)\\b`, 'i').test(line);
export const isSpanish = (s: string) => /[ñ¿¡]|\b(q|que|qué|para|cerca|abierto|donde|dónde|algo|sitio|quiero|buscame|búscame|está|esta|lejos|cerrado|fuimos)\b/i.test(s);
