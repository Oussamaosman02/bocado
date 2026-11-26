/* When locals eat, per country, and which kinds of places fit each meal. Shared by the client (Local now, Pick for me) and the agent. */

export type MealKey = 'breakfast' | 'lunch' | 'snack' | 'dinner' | 'late';
type Window = { key: MealKey; from: number; to: number; what: string }; // hours, `to` may pass midnight (e.g. 21 → 26 = 02:00)

const WINDOWS: Record<string, Window[]> = {
  TH: [
    { key: 'breakfast', from: 6, to: 10, what: 'jok, khao tom, patongko & coffee' },
    { key: 'lunch', from: 11, to: 14, what: 'noodles, khao soi, rice dishes' },
    { key: 'snack', from: 14, to: 17, what: 'coffee, desserts, snacks' },
    { key: 'dinner', from: 17, to: 21, what: 'curries, grills, night markets' },
    { key: 'late', from: 21, to: 26, what: 'street food, khao tom, noodles' },
  ],
  VN: [
    { key: 'breakfast', from: 6, to: 9, what: 'phở, bún, bánh mì, xôi' },
    { key: 'snack', from: 9, to: 11, what: 'cà phê' },
    { key: 'lunch', from: 11, to: 13, what: 'cơm, bún, cơm tấm' },
    { key: 'snack', from: 13, to: 17, what: 'cà phê, chè, snacks' },
    { key: 'dinner', from: 17, to: 20, what: 'lẩu, nướng, family meals' },
    { key: 'late', from: 20, to: 24, what: 'ốc, street snacks, nhậu' },
  ],
};
const DEFAULT: Window[] = [
  { key: 'breakfast', from: 7, to: 10, what: 'breakfast' },
  { key: 'lunch', from: 12, to: 15, what: 'lunch' },
  { key: 'snack', from: 15, to: 18, what: 'coffee & snacks' },
  { key: 'dinner', from: 18, to: 22, what: 'dinner' },
];

const TZ: Record<string, string> = { TH: 'Asia/Bangkok', VN: 'Asia/Ho_Chi_Minh', KH: 'Asia/Phnom_Penh', LA: 'Asia/Vientiane', MY: 'Asia/Kuala_Lumpur', SG: 'Asia/Singapore', ID: 'Asia/Jakarta', PH: 'Asia/Manila', JP: 'Asia/Tokyo', KR: 'Asia/Seoul', CN: 'Asia/Shanghai', HK: 'Asia/Hong_Kong', TW: 'Asia/Taipei', ES: 'Europe/Madrid' };

/** Local wall-clock minutes for a country (server side; the client just uses the device clock). */
export function localMinutes(cc: string, d = new Date()): number {
  const tz = TZ[cc.toUpperCase()];
  if (tz) {
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', minute: '2-digit', hour12: false }).formatToParts(d);
    const h = Number(parts.find((p) => p.type === 'hour')?.value ?? 0) % 24;
    const m = Number(parts.find((p) => p.type === 'minute')?.value ?? 0);
    return h * 60 + m;
  }
  return d.getHours() * 60 + d.getMinutes();
}

const hh = (h: number) => `${String(h % 24).padStart(2, '0')}:00`;
const LABEL: Record<MealKey, string> = { breakfast: 'breakfast', lunch: 'lunch', snack: 'coffee & snacks', dinner: 'dinner', late: 'late street food' };

export type MealNow = { key: MealKey; label: string; from: string; to: string; what: string; hint: string };

/** The meal locals are having at `minutes` (0..1439) in country `cc`. */
export function mealNow(cc: string | undefined, minutes: number): MealNow {
  const ws = WINDOWS[(cc ?? '').toUpperCase()] ?? DEFAULT;
  const h = minutes / 60;
  const w =
    ws.find((x) => (h >= x.from && h < x.to) || (x.to > 24 && h + 24 >= x.from && h + 24 < x.to)) ??
    // gaps (e.g. 02:00–06:00 or 10:00–11:00): the next window that starts
    [...ws].sort((a, b) => ((a.from - h + 24) % 24) - ((b.from - h + 24) % 24))[0];
  const inWindow = (h >= w.from && h < w.to) || (w.to > 24 && h + 24 < w.to);
  const range = `${hh(w.from)}–${hh(w.to)}`;
  const hint = inWindow
    ? w.key === 'snack' ? `Between meals — locals grab ${w.what} now (${range})` : `Locals eat ${LABEL[w.key]} now — ${range} · ${w.what}`
    : `Next local meal: ${LABEL[w.key]} from ${hh(w.from)} · ${w.what}`;
  return { key: w.key, label: LABEL[w.key], from: hh(w.from), to: hh(w.to), what: w.what, hint };
}

/** Heuristics: words in the name / Google types that say "this place serves that meal". */
const FITS: Record<MealKey, RegExp> = {
  breakfast: /jok|joke|โจ๊ก|khao ?tom|ข้าวต้ม|congee|porridge|dim ?sum|ติ่มซำ|patongko|ปาท่องโก๋|breakfast|brunch|bakery|coffee|cafe|café|กาแฟ|phở|\bpho\b|bánh mì|banh mi|xôi|\bxoi\b|bún|bun bo|soy ?milk|น้ำเต้าหู้/i,
  lunch: /noodle|ก๋วยเตี๋ยว|khao ?soi|ข้าวซอย|khao man gai|ข้าวมันไก่|rice|ข้าว|cơm|com tam|bún|phở|\bpho\b|thai|vietnam|food court|canteen|made to order|ตามสั่ง/i,
  snack: /coffee|cafe|café|กาแฟ|dessert|ขนม|bakery|ice cream|tea|chè|\bche\b|cà phê|smoothie|juice/i,
  dinner: /restaurant|ร้านอาหาร|thai|vietnam|grill|bbq|barbecue|hot ?pot|lẩu|nướng|seafood|ทะเล|night market|ตลาด|curry|isan|isaan|อีสาน|northern|lanna|เมือง|khao soi|ข้าวซอย|nhà hàng|quán/i,
  late: /night|street food|ตลาด|market|khao ?tom|ข้าวต้ม|jok|โจ๊ก|noodle|ก๋วยเตี๋ยว|ốc|\boc\b|nhậu|bar|24 ?h|late/i,
};
const UNFIT: Partial<Record<MealKey, RegExp>> = {
  breakfast: /\bbar\b|pub|brewery|cocktail|steak|bbq|barbecue|hot ?pot|moo ?kata|หมูกระทะ|izakaya/i,
  late: /cafe|café|coffee|bakery|brunch|breakfast/i,
};

/** 1 = clearly serves this meal, 0.5 = unknown/neutral, 0 = clearly not. */
export function mealFit(meal: MealKey, p: { name: string; type?: string; types?: string[]; cuisine?: string | null }): number {
  const text = [p.name, p.type ?? '', ...(p.types ?? []), p.cuisine ?? ''].join(' | ');
  if (UNFIT[meal]?.test(text)) return 0;
  return FITS[meal].test(text) ? 1 : 0.5;
}
