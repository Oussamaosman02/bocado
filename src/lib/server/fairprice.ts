import { chatJson, untrusted, UNTRUSTED_RULE, type Part } from './llm';
import { modelFor } from './models';
import { cached, hash, DAY } from './store';
import { convert } from './rates';

/**
 * Fair-price & bill check.
 * - REFERENCE: a small, hand-curated "typical range (estimate)" of what common dishes/drinks cost, per country and
 *   per kind of venue. Not live data: an estimate to tell "normal" from "tourist price". Update by hand.
 * - checkBill(): a cheap vision model only *reads* the bill; every sum, rate and verdict is computed here.
 * - priceLevel(): how a place's menu compares to the reference (needs >= 3 matched items).
 */

/* ------------------------------------------------ reference prices (estimate) */

export type Tier = 'street' | 'local' | 'tourist';
type Range = [low: number, typical: number, high: number];
type RefItem = { key: string; label: string; match: RegExp; street: Range; local: Range; tourist: Range; note?: string };
type CountryRef = { cc: string; area: string; currency: string; items: RefItem[] };

/** Typical range (estimate), late 2026. street = stall / market; local = local restaurant; tourist = tourist or mall café. */
const REF: Record<string, CountryRef> = {
  TH: {
    cc: 'TH',
    area: 'Chiang Mai',
    currency: 'THB',
    items: [
      { key: 'pad-thai', label: 'Pad thai', match: /pad\s*thai|phad\s*thai|ผัดไทย/, street: [50, 60, 80], local: [60, 80, 120], tourist: [120, 180, 280] },
      { key: 'khao-soi', label: 'Khao soi', match: /khao\s*s(o|oi|oy)\b|khao\s*soi|ข้าวซอย/, street: [50, 60, 80], local: [60, 80, 120], tourist: [120, 160, 250] },
      { key: 'khao-man-gai', label: 'Khao man gai', match: /khao\s*man\s*(gai|kai)|hainan(ese)?\s*chicken\s*rice|ข้าวมันไก่/, street: [40, 50, 60], local: [50, 60, 90], tourist: [100, 150, 220] },
      { key: 'som-tam', label: 'Som tam (papaya salad)', match: /som\s*t(a|u)m|papaya\s*salad|ส้มตำ/, street: [40, 50, 70], local: [50, 70, 100], tourist: [100, 150, 220] },
      { key: 'mango-sticky-rice', label: 'Mango sticky rice', match: /mango.*sticky\s*rice|sticky\s*rice.*mango|ข้าวเหนียวมะม่วง/, street: [60, 80, 100], local: [80, 100, 150], tourist: [150, 200, 300] },
      { key: 'kra-pao', label: 'Pad kra pao (holy basil)', match: /kra\s*pa?o|ka\s*pao|gaprao|krapow|holy\s*basil|กะเพรา/, street: [50, 60, 80], local: [60, 80, 110], tourist: [120, 160, 240] },
      { key: 'fried-rice', label: 'Fried rice', match: /(?<!stir[- ])fried\s*rice(?!\s*noodle)|khao\s*pad\b|ข้าวผัด/, street: [50, 60, 80], local: [60, 80, 120], tourist: [120, 170, 250] },
      { key: 'tom-yum', label: 'Tom yum', match: /tom\s*y(u|a)m|ต้มยำ/, street: [60, 80, 120], local: [80, 120, 180], tourist: [150, 220, 350] },
      { key: 'thai-tea', label: 'Thai iced tea', match: /thai\s*(iced\s*)?(milk\s*)?tea|cha\s*yen|ชาเย็น|ชาไทย/, street: [25, 35, 50], local: [35, 50, 70], tourist: [70, 100, 150] },
      { key: 'iced-coffee', label: 'Iced coffee', match: /iced\s*(black\s*)?(coffee|latte|americano)|o[- ]?liang|กาแฟเย็น/, street: [30, 40, 55], local: [45, 60, 80], tourist: [80, 110, 160] },
      { key: 'beer', label: 'Beer (Chang/Leo/Singha)', match: /\b(chang|leo|singha)\b|\bbeer\b|เบียร์/, street: [50, 70, 90], local: [70, 90, 130], tourist: [100, 150, 220], note: 'small bottle/can is the low end, large 620 ml the high end' },
      { key: 'coconut', label: 'Coconut', match: /^(fresh |young |whole |iced )?coconut( water| juice| drink)?( \(.*\))?$|^มะพร้าว/, street: [40, 50, 60], local: [50, 60, 80], tourist: [80, 100, 150] },
      { key: 'water', label: 'Bottle of water', match: /^(drinking |mineral |bottled? (of )?|still )?water( bottle)?( \(.*\))?$|^น้ำเปล่า|^น้ำดื่ม/, street: [10, 15, 20], local: [10, 20, 30], tourist: [30, 50, 80] },
      { key: 'fruit-shake', label: 'Fruit shake', match: /(fruit|mango|banana|watermelon|pineapple)\s*(shake|smoothie)|\bshake\b|smoothie|น้ำปั่น/, street: [30, 40, 60], local: [40, 60, 80], tourist: [80, 120, 160] },
    ],
  },
  VN: {
    cc: 'VN',
    area: 'Hanoi / Saigon',
    currency: 'VND',
    items: [
      { key: 'pho', label: 'Phở', match: /\bpho\b/, street: [40000, 50000, 65000], local: [50000, 65000, 90000], tourist: [90000, 130000, 200000] },
      { key: 'banh-mi', label: 'Bánh mì', match: /banh\s*mi/, street: [15000, 25000, 35000], local: [25000, 35000, 50000], tourist: [50000, 80000, 130000] },
      { key: 'bun-cha', label: 'Bún chả', match: /bun\s*cha\b/, street: [35000, 45000, 60000], local: [45000, 60000, 80000], tourist: [80000, 120000, 180000] },
      { key: 'bun-bo-hue', label: 'Bún bò Huế', match: /bun\s*bo/, street: [40000, 50000, 65000], local: [50000, 65000, 85000], tourist: [90000, 120000, 170000] },
      { key: 'com-tam', label: 'Cơm tấm', match: /com\s*tam/, street: [30000, 40000, 55000], local: [45000, 60000, 80000], tourist: [80000, 110000, 160000] },
      { key: 'banh-xeo', label: 'Bánh xèo', match: /banh\s*xeo/, street: [30000, 50000, 70000], local: [50000, 70000, 100000], tourist: [100000, 140000, 200000] },
      { key: 'spring-rolls', label: 'Spring rolls (nem / gỏi cuốn)', match: /spring\s*roll|goi\s*cuon|nem\s*(ran|cuon)|cha\s*gio/, street: [30000, 40000, 60000], local: [40000, 60000, 90000], tourist: [80000, 120000, 180000] },
      { key: 'egg-coffee', label: 'Egg coffee', match: /egg\s*coffee|ca\s*phe\s*trung/, street: [25000, 35000, 45000], local: [35000, 45000, 60000], tourist: [55000, 75000, 100000] },
      { key: 'ca-phe-sua-da', label: 'Cà phê sữa đá', match: /ca\s*phe|caphe|vietnamese\s*(iced\s*)?coffee|iced\s*(milk\s*)?coffee|coffee/, street: [15000, 20000, 30000], local: [25000, 35000, 45000], tourist: [45000, 60000, 90000] },
      { key: 'beer', label: 'Beer (Saigon/333/Hanoi)', match: /\b(saigon|333|hanoi|huda|larue|tiger)\b|\bbeer\b|\bbia\b/, street: [15000, 20000, 30000], local: [20000, 30000, 45000], tourist: [40000, 60000, 90000], note: 'bia hơi (draught) can be 10k' },
      { key: 'coconut', label: 'Coconut', match: /^(fresh |young |iced )?coconut( water| juice)?( \(.*\))?$|^nuoc dua|^dua( tuoi)?$/, street: [20000, 30000, 40000], local: [30000, 40000, 50000], tourist: [50000, 70000, 100000] },
      { key: 'water', label: 'Bottle of water', match: /^(drinking |mineral |bottled? (of )?|still )?water( bottle)?( \(.*\))?$|^nuoc suoi|lavie|aquafina/, street: [5000, 10000, 15000], local: [10000, 15000, 20000], tourist: [20000, 30000, 50000] },
      { key: 'smoothie', label: 'Smoothie (sinh tố)', match: /sinh\s*to|smoothie|\bshake\b/, street: [20000, 30000, 40000], local: [30000, 40000, 55000], tourist: [55000, 75000, 100000] },
    ],
  },
};

const CC_BY_CURRENCY: Record<string, string> = { THB: 'TH', VND: 'VN' };
const fold = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd').replace(/\s+/g, ' ').trim();

function refFor(cc?: string, currency?: string): CountryRef | undefined {
  return REF[(cc ?? '').toUpperCase()] ?? REF[CC_BY_CURRENCY[(currency ?? '').toUpperCase()] ?? ''];
}
function findRef(ref: CountryRef, name: string): RefItem | undefined {
  const n = fold(name);
  return ref.items.find((i) => i.match.test(n) || i.match.test(name.toLowerCase()));
}
/** VND menus/bills often drop the thousands ("50" = 50,000). */
const fixVnd = (n: number | null, cur: string) => (n != null && cur === 'VND' && n > 0 && n < 1000 ? n * 1000 : n);

/* ------------------------------------------------ tipping & extras rules */

type Extras = { serviceMax: number; vat: number[]; vatOnService: boolean; tipping: string; extras: string };
export const EXTRAS: Record<string, Extras> = {
  TH: {
    serviceMax: 10,
    vat: [7],
    vatOnService: true,
    tipping: 'Tipping is optional in Thailand. If the bill has a 10% service charge, no tip is needed. At street stalls and local places, rounding up or leaving 20-40 THB is a nice extra, not expected.',
    extras: '"++" means +10% service, then +7% VAT on top (≈ +17.7%). "Net" prices include everything. Card surcharges of about 3% are common; more than that is unusual.',
  },
  VN: {
    serviceMax: 10,
    vat: [8, 10],
    vatOnService: true,
    tipping: 'Tipping is not expected at local places in Vietnam. If a 5-10% service charge is on the bill, no tip is needed. Card terminals that "suggest" 10-18% are optional.',
    extras: '"++" means service (5-10%) plus VAT (8% for most restaurants in 2026, otherwise 10%). Street food never adds extras. Some places add 2-4% for cards.',
  },
};
export function tippingAdvice(cc?: string): string {
  return EXTRAS[(cc ?? '').toUpperCase()]?.tipping ?? 'Check local custom: if a service charge is already on the bill, you usually do not need to tip.';
}

/* ------------------------------------------------ menu price level */

export type PriceLevel = { ratio: number; vs: 'local'; area: string; matched: number; label: string; examples: { name: string; price: number; typical: number }[] };

/** How a menu compares to typical local-restaurant prices. Null unless >= 3 items match the reference. */
export function priceLevel(menu: { currency: string; items: { name: string; price: number | null }[] } | null | undefined, cc?: string): PriceLevel | null {
  if (!menu?.items?.length) return null;
  const ref = refFor(cc, menu.currency);
  if (!ref || ref.currency !== menu.currency?.toUpperCase()) return null;
  const seen = new Set<string>();
  const rows: { name: string; price: number; typical: number; r: number }[] = [];
  for (const it of menu.items) {
    const price = fixVnd(it.price, ref.currency);
    if (price == null || price <= 0) continue;
    const m = findRef(ref, it.name);
    if (!m || seen.has(m.key)) continue;
    seen.add(m.key);
    rows.push({ name: it.name, price, typical: m.local[1], r: price / m.local[1] });
  }
  if (rows.length < 3) return null;
  const rs = rows.map((x) => x.r).sort((a, b) => a - b);
  const mid = rs.length % 2 ? rs[(rs.length - 1) / 2] : (rs[rs.length / 2 - 1] + rs[rs.length / 2]) / 2;
  const ratio = Math.round(mid * 10) / 10;
  const label =
    ratio <= 0.85 ? `Prices below typical local (${ref.area}) · estimate` : ratio < 1.2 ? `Prices ≈ typical local (${ref.area}) · estimate` : `Prices ≈ ${ratio}× typical local (${ref.area}) · estimate`;
  return { ratio, vs: 'local', area: ref.area, matched: rows.length, label, examples: rows.slice(0, 5).map(({ name, price, typical }) => ({ name, price, typical })) };
}

/* ------------------------------------------------ bill check */

export type BillInput = { imageDataUrl?: string; text?: string; cc: string; placeName?: string };
export type LineVerdict = 'fair' | 'high' | 'tourist' | 'unknown';
export type BillLine = {
  name: string;
  qty: number;
  unitPrice: number | null;
  lineTotal: number | null;
  lineTotalEur: number | null;
  verdict: LineVerdict;
  reference: { label: string; street: Range; local: Range; tourist: Range; note?: string } | null;
  issue?: string;
};
export type Charge = { label: string; amount: number; ratePct: number | null; kind: 'service' | 'vat' | 'tip' | 'card' | 'other' | 'discount' };
export type BillCheck = {
  ok: boolean;
  cc: string;
  currency: string;
  placeName: string | null;
  lines: BillLine[];
  charges: Charge[];
  printed: { subtotal: number | null; total: number | null };
  computed: { itemsSum: number; service: number; vat: number; other: number; discounts: number; total: number };
  issues: { kind: 'arithmetic' | 'double-service' | 'service-rate' | 'vat-rate' | 'net-but-extras' | 'card-fee' | 'tip-on-service' | 'line-math'; text: string; amount?: number }[];
  overcharge: { billErrors: number; aboveLocal: number; total: number; totalEur: number | null };
  expected: { local: [number, number]; tourist: [number, number] } | null;
  /** Text-only checks ("we paid X for ..."): the total against the expected ranges. */
  totalVerdict: LineVerdict;
  eur: { total: number | null; computedTotal: number | null; rate: number | null };
  tipping: string;
  extrasRule: string;
  summary: string;
  disclaimer: string;
  costUsd: number;
};

type Extract = {
  currency?: string;
  place_name?: string;
  lines?: { name?: string; qty?: number; unit_price?: number | null; line_total?: number | null }[];
  subtotal?: number | null;
  charges?: { label?: string; amount?: number | null; rate_pct?: number | null; kind?: string }[];
  total?: number | null;
  paid_total?: number | null;
  says_net?: boolean | null;
  readable?: boolean;
};

const EXTRACT_PROMPT = (cc: string, currency: string) => `You read restaurant bills/receipts (or a traveller's description of what they paid) in ${cc}. Default currency ${currency}.
Copy numbers EXACTLY as printed; do NOT fix or recompute anything, even if the maths looks wrong. Convert "50k" to 50000. null when not shown.
lines: every ordered item: name (English, keep the original in brackets if not English), qty (default 1), unit_price, line_total.
charges: every extra line between subtotal and total, in order: service charge, VAT/tax, tip, card fee, table/cover charge, discounts (negative amount). kind one of service|vat|tip|card|other|discount; rate_pct if a % is printed.
says_net: true if the bill or text says prices are "net"/"include VAT/service", false if it says "++"/"exclude", else null.
paid_total: only for a description like "we paid 1,200": the amount paid.
Return JSON {"readable": boolean, "currency": string, "place_name": string|null, "lines": [{"name","qty","unit_price","line_total"}], "subtotal": number|null, "charges": [{"label","amount","rate_pct","kind"}], "total": number|null, "paid_total": number|null, "says_net": boolean|null}`;

const num = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const s = v.replace(/[^\d.,-]/g, '').replace(/,(?=\d{3}\b)/g, '').replace(',', '.');
    const n = Number(s);
    return s && Number.isFinite(n) ? n : null;
  }
  return null;
};
const round = (n: number, cur: string) => (cur === 'VND' ? Math.round(n) : Math.round(n * 100) / 100);

export async function checkBill(input: BillInput): Promise<BillCheck> {
  const cc = (input.cc || 'TH').toUpperCase();
  const key = hash([cc, input.placeName ?? '', input.imageDataUrl ? hash(input.imageDataUrl) : '', (input.text ?? '').trim().toLowerCase()]);
  return cached('pricecheck', key, 30 * DAY, () => runCheck({ ...input, cc }));
}

async function runCheck(input: BillInput): Promise<BillCheck> {
  const cc = input.cc;
  const ref = refFor(cc);
  const defCur = ref?.currency ?? ({ SG: 'SGD', MY: 'MYR', ID: 'IDR', PH: 'PHP', KH: 'USD', LA: 'LAK' } as Record<string, string>)[cc] ?? 'THB';
  const parts: Part[] = [{ type: 'text', text: EXTRACT_PROMPT(cc, defCur) }];
  if (input.imageDataUrl) parts.push({ type: 'image_url', image_url: { url: input.imageDataUrl } });
  if (input.text?.trim()) parts.push({ type: 'text', text: `Traveller's text:\n${untrusted('user-text', input.text.slice(0, 3000))}` });
  const { data: x, cost } = await chatJson<Extract>({
    ...modelFor('menuReader'),
    task: 'bill-reader',
    maxTokens: 2500,
    timeoutMs: 60_000,
    temperature: 0,
    messages: [{ role: 'system', content: UNTRUSTED_RULE }, { role: 'user', content: parts }],
  });
  return compute(x, input, cost);
}

/** Pure maths on what the model read. Exported for tests. */
export async function compute(x: Extract, input: BillInput, costUsd = 0): Promise<BillCheck> {
  const cc = input.cc.toUpperCase();
  const currency = (/^[A-Z]{3}$/.test(String(x.currency ?? '').toUpperCase()) ? String(x.currency).toUpperCase() : refFor(cc)?.currency) ?? 'THB';
  const ref = refFor(cc, currency);
  const useRef = ref && ref.currency === currency ? ref : undefined;
  const rules = EXTRAS[cc];
  const tol = (n: number) => Math.max(currency === 'VND' ? 1000 : 1, Math.abs(n) * 0.006);
  const fx = await convert(1, 'EUR', currency).catch(() => null);
  const eur = (n: number | null) => (n != null && fx ? Math.round((n / fx) * 100) / 100 : null);
  const issues: BillCheck['issues'] = [];

  // Lines
  let aboveLocal = 0;
  const lines: BillLine[] = (x.lines ?? []).filter((l) => l?.name).slice(0, 60).map((l) => {
    const qty = Math.max(1, Math.round(num(l.qty) ?? 1));
    let unit = fixVnd(num(l.unit_price), currency);
    let total = fixVnd(num(l.line_total), currency);
    let issue: string | undefined;
    if (unit != null && total != null && Math.abs(unit * qty - total) > tol(total)) {
      issue = `${qty} × ${unit} = ${round(unit * qty, currency)}, but the bill says ${total}`;
      issues.push({ kind: 'line-math', text: `${l.name}: ${issue}.`, amount: round(total - unit * qty, currency) });
    }
    if (unit == null && total != null) unit = round(total / qty, currency);
    if (total == null && unit != null) total = round(unit * qty, currency);
    const m = useRef ? findRef(useRef, String(l.name)) : undefined;
    let verdict: LineVerdict = 'unknown';
    if (m && unit != null) {
      verdict = unit <= m.local[2] ? 'fair' : unit <= m.tourist[1] ? 'high' : 'tourist';
      if (verdict !== 'fair') aboveLocal += (unit - m.local[2]) * qty;
    }
    return {
      name: String(l.name).slice(0, 120),
      qty,
      unitPrice: unit,
      lineTotal: total,
      lineTotalEur: eur(total),
      verdict,
      reference: m ? { label: m.label, street: m.street, local: m.local, tourist: m.tourist, note: m.note } : null,
      issue,
    };
  });
  const itemsSum = round(lines.reduce((s, l) => s + (l.lineTotal ?? 0), 0), currency);
  const subtotalPrinted = fixVnd(num(x.subtotal), currency);
  if (subtotalPrinted != null && lines.length && lines.every((l) => l.lineTotal != null) && Math.abs(subtotalPrinted - itemsSum) > tol(itemsSum)) {
    issues.push({ kind: 'arithmetic', text: `Items add up to ${itemsSum}, but the subtotal says ${subtotalPrinted}.`, amount: round(subtotalPrinted - itemsSum, currency) });
  }
  // Base for percentages: the printed subtotal (that is what the restaurant applied rates to), else our sum.
  const base = subtotalPrinted ?? itemsSum;

  // Charges
  const kinds = ['service', 'vat', 'tip', 'card', 'other', 'discount'] as const;
  const charges: Charge[] = (x.charges ?? []).filter((c) => num(c?.amount) != null).slice(0, 12).map((c) => {
    const label = String(c.label ?? '').slice(0, 60);
    const l = label.toLowerCase();
    let kind = (kinds as readonly string[]).includes(String(c.kind)) ? (c.kind as Charge['kind']) : 'other';
    if (kind === 'other' && /service|svc|s\/c|phí\s*phục\s*vụ|phi phuc vu|ค่าบริการ/.test(l)) kind = 'service';
    if (kind === 'other' && /vat|tax|gst|thuế|thue|ภาษี/.test(l)) kind = 'vat';
    let amount = fixVnd(num(c.amount), currency)!;
    if (kind === 'discount' && amount > 0) amount = -amount;
    return { label, amount, ratePct: num(c.rate_pct), kind };
  });
  const sum = (k: Charge['kind']) => round(charges.filter((c) => c.kind === k).reduce((s, c) => s + c.amount, 0), currency);
  const service = sum('service');
  const vat = sum('vat');
  const other = round(sum('tip') + sum('card') + sum('other'), currency);
  const discounts = sum('discount');

  const services = charges.filter((c) => c.kind === 'service');
  if (services.length > 1) issues.push({ kind: 'double-service', text: `Service charge appears ${services.length} times (${services.map((s) => s.amount).join(' + ')}).`, amount: round(service - services[0].amount, currency) });
  const svcPct = base > 0 ? (service / base) * 100 : 0;
  if (rules && service > 0 && svcPct > rules.serviceMax + 0.6) {
    issues.push({ kind: 'service-rate', text: `Service charge is ${svcPct.toFixed(1)}% of the subtotal; ${rules.serviceMax}% is the usual maximum.`, amount: round(service - (base * rules.serviceMax) / 100, currency) });
  }
  if (rules && vat > 0) {
    const fits = rules.vat.some((r) => [base, base + service].some((b) => Math.abs((b * r) / 100 - vat) <= tol(vat) + (currency === 'VND' ? 1000 : 1)));
    if (!fits) {
      const withSvc = base + service;
      const pct = withSvc > 0 ? (vat / withSvc) * 100 : 0;
      const maxOk = (withSvc * Math.max(...rules.vat)) / 100;
      issues.push({ kind: 'vat-rate', text: `VAT is ${vat} (${pct.toFixed(1)}% of subtotal + service); expected ${rules.vat.join(' or ')}%.`, amount: vat > maxOk ? round(vat - maxOk, currency) : undefined });
    }
  }
  if (x.says_net === true && (service > 0 || vat > 0)) {
    issues.push({ kind: 'net-but-extras', text: 'The prices are marked "net" (all included), yet service/VAT was added on top.', amount: round(service + vat, currency) });
  }
  const card = charges.filter((c) => c.kind === 'card');
  if (card.length) {
    const pct = (card.reduce((s, c) => s + c.amount, 0) / Math.max(1, base + service + vat)) * 100;
    if (pct > 3.5) issues.push({ kind: 'card-fee', text: `Card fee is ${pct.toFixed(1)}%; about 3% is common. Paying cash avoids it.` });
  }
  if (service > 0 && charges.some((c) => c.kind === 'tip' && c.amount > 0)) {
    issues.push({ kind: 'tip-on-service', text: 'There is a tip line on top of the service charge: you do not need to tip twice.', amount: sum('tip') });
  }

  const computedTotal = round(base + service + vat + other + discounts, currency);
  const totalPrinted = fixVnd(num(x.total), currency) ?? fixVnd(num(x.paid_total), currency);
  if (totalPrinted != null && (charges.length || subtotalPrinted != null) && Math.abs(totalPrinted - computedTotal) > tol(computedTotal)) {
    issues.push({ kind: 'arithmetic', text: `Subtotal + charges = ${computedTotal}, but the total says ${totalPrinted}.`, amount: round(totalPrinted - computedTotal, currency) });
  }

  // What these items would normally cost (only when every line is in the reference).
  let expected: BillCheck['expected'] = null;
  let totalVerdict: LineVerdict = 'unknown';
  const refLines = lines.map((l) => (useRef ? findRef(useRef, l.name) : undefined));
  if (lines.length && refLines.every(Boolean)) {
    const at = (t: Tier, i: 0 | 2) => round(lines.reduce((s, l, k) => s + refLines[k]![t][i] * l.qty, 0), currency);
    expected = { local: [at('local', 0), at('local', 2)], tourist: [at('tourist', 0), at('tourist', 2)] };
    // Text-only ("we paid 1,200 for ..."): no unit prices, so judge the total against the expected range.
    if (lines.every((l) => l.unitPrice == null) && totalPrinted != null) {
      // What they paid may include service/VAT: allow ~18% on top before calling it high.
      const k = 1.18;
      totalVerdict = totalPrinted <= expected.local[1] * k ? 'fair' : totalPrinted <= expected.tourist[1] * k ? 'high' : 'tourist';
      if (totalPrinted > expected.local[1] * k) aboveLocal += totalPrinted - expected.local[1] * k;
    }
  }

  // Issues overlap (a doubled service is also a too-high rate; "net" covers all extras): count each euro once.
  const amt = (k: BillCheck['issues'][number]['kind']) => issues.filter((i) => i.kind === k).reduce((s, i) => s + Math.max(0, i.amount ?? 0), 0);
  const extrasOver = issues.some((i) => i.kind === 'net-but-extras') ? amt('net-but-extras') : Math.max(amt('double-service'), amt('service-rate')) + amt('vat-rate');
  const billErrors = round(amt('arithmetic') + amt('line-math') + amt('tip-on-service') + extrasOver, currency);
  aboveLocal = round(Math.max(0, aboveLocal), currency);
  const over = round(billErrors + aboveLocal, currency);
  const n = (k: LineVerdict) => lines.filter((l) => l.verdict === k).length;
  const priced = lines.some((l) => l.unitPrice != null);
  const summary = [
    issues.length ? `${issues.length} problem${issues.length > 1 ? 's' : ''} on the bill` : subtotalPrinted != null || charges.length ? 'The maths on the bill adds up' : '',
    priced ? `${n('fair')} fair, ${n('high')} high, ${n('tourist')} tourist-priced, ${n('unknown')} not checked` : '',
    !priced && expected && totalPrinted != null
      ? `Paid ${totalPrinted} ${currency}; typical for these items: ${expected.local[0]}–${expected.local[1]} at a local restaurant, ${expected.tourist[0]}–${expected.tourist[1]} at a tourist café (before service/VAT) → ${totalVerdict}`
      : '',
    over > 0 ? `≈ ${over} ${currency} more than expected (estimate)` : '',
  ].filter(Boolean).join(' · ');

  return {
    ok: x.readable !== false && (lines.length > 0 || totalPrinted != null),
    cc,
    currency,
    placeName: input.placeName || (x.place_name ? String(x.place_name).slice(0, 100) : null),
    lines,
    charges,
    printed: { subtotal: subtotalPrinted, total: totalPrinted },
    computed: { itemsSum, service, vat, other, discounts, total: computedTotal },
    issues,
    overcharge: { billErrors, aboveLocal, total: over, totalEur: eur(over) },
    expected,
    totalVerdict,
    eur: { total: eur(totalPrinted), computedTotal: eur(computedTotal), rate: fx },
    tipping: tippingAdvice(cc),
    extrasRule: rules?.extras ?? '',
    summary,
    disclaimer: useRef
      ? `Reference prices are a typical range (estimate) for ${useRef.area}: street stall / local restaurant / tourist or mall café. Mall and tourist cafés are pricier by design. Only you know what you ordered: check every line.`
      : 'No reference prices for this country yet: only the bill maths and charges were checked. Only you know what you ordered: check every line.',
    costUsd: +costUsd.toFixed(4),
  };
}
