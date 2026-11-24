import { randomBytes } from 'node:crypto';
import { getFile, putFile } from './store';

export type DocSection = {
  heading: string;
  body: string; // safe markdown
  image?: string; // https URL or /api/img/...
  imageCaption?: string;
  places?: { name: string; mapsUrl?: string; price?: string; note?: string }[];
};

export type Doc = {
  id: string;
  kind: 'guide' | 'slides';
  title: string;
  subtitle?: string;
  cover?: string;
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
