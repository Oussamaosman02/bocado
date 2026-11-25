import { randomBytes } from 'node:crypto';
import { getFile, putFile } from './store';

export type DocSection = {
  heading: string;
  body: string; // safe markdown
  image?: string; // https URL or /api/img/...
  imageCaption?: string;
  places?: DocPlace[];
};

/** A place card in a guide. Everything but name is optional and only rendered when present. */
export type DocPlace = {
  name: string;
  mapsUrl?: string;
  price?: string; // free-text price (fallback when the numbers below are missing)
  priceLocal?: string; // per person, local currency, e.g. "฿80–150"
  priceEur?: string; // per person, EUR, computed server-side, e.g. "€2.10–4"
  diet?: string; // short diet note, e.g. "Contains pork" / "Halal" / "Veggie options"
  note?: string;
  image?: string; // safeImage only
  distance?: string; // e.g. "650 m"
  time?: string; // e.g. "8 min walk" / "5 min by car"
};

export type Doc = {
  id: string;
  kind: 'guide' | 'slides';
  title: string;
  subtitle?: string;
  cover?: string;
  lang?: string; // 'es', 'en', … (labels on the page follow it)
  sections: DocSection[];
  createdAt: string;
};

export async function saveDoc(d: Omit<Doc, 'id' | 'createdAt'>): Promise<Doc> {
  const doc: Doc = { ...d, id: randomBytes(6).toString('base64url'), createdAt: new Date().toISOString() };
  await putFile('docs', doc.id, JSON.stringify(doc));
  return doc;
}

export async function loadDoc(id: string): Promise<Doc | null> {
  if (!/^[A-Za-z0-9_-]{6,16}$/.test(id)) return null;
  const raw = await getFile('docs', id);
  return raw ? (JSON.parse(raw.toString()) as Doc) : null;
}

/** Images in documents: only https or our own /api/img URLs. */
export const safeImage = (u?: string) => (u && (/^https:\/\//.test(u) || /^\/api\/img\/[\w.-]+$/.test(u)) ? u : undefined);
