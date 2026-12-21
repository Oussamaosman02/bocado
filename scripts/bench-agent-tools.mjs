#!/usr/bin/env node
// Times the slow chat-agent tools on a few real places and queries: analyze_place and
// search_places cold (empty cache) and warm, and create_document. Dev only: not part of the build.
//
//   node scripts/bench-agent-tools.mjs [--env path/to/.env] [--data dir] [--skip-doc] [--facts-from chatlog.jsonl]
//
// Needs OPENROUTER_API_KEY, MONID_API_KEY and TREG_TO_API_KEY (environment or the .env file).
// DATA_DIR defaults to a fresh temp dir so the first run is really cold. Never prints secrets.
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };

// Minimal .env loader (KEY=value, optional quotes); existing environment wins.
const envFile = arg('--env') ?? path.join(root, '.env');
try {
  for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
} catch { /* no .env: environment only */ }
const need = ['OPENROUTER_API_KEY', 'MONID_API_KEY', 'TREG_TO_API_KEY'];
const missing = need.filter((k) => !process.env[k]);
if (missing.length) {
  console.log(`Missing ${missing.join(', ')}: cannot measure (set them in the environment or pass --env).`);
  process.exit(2);
}
process.env.DATA_DIR = arg('--data') ?? mkdtempSync(path.join(tmpdir(), 'bocado-bench-'));
console.log(`DATA_DIR ${process.env.DATA_DIR}`);

const vite = await createServer({ root, configFile: false, logLevel: 'error', server: { middlewareMode: true, hmr: false }, appType: 'custom', optimizeDeps: { noDiscovery: true, include: [] } });
const { analyzePlace } = await vite.ssrLoadModule('/src/lib/server/analyze.ts');
const { searchPlaces } = await vite.ssrLoadModule('/src/lib/server/places.ts');
const agent = await vite.ssrLoadModule('/src/lib/server/agent.ts');

const rows = [];
async function time(label, fn) {
  const t0 = Date.now();
  try {
    const out = await fn();
    const ms = Date.now() - t0;
    rows.push({ label, ms, note: out ?? '' });
  } catch (e) {
    rows.push({ label, ms: Date.now() - t0, note: `ERROR ${String(e?.message ?? e).slice(0, 120)}` });
  }
  const r = rows.at(-1);
  console.log(`${(r.ms / 1000).toFixed(1).padStart(6)} s  ${label}  ${r.note}`);
}

const prefs = { diet: ['halal'], partySize: 2, homeCurrency: 'EUR', chinese: false }; // any diet works; halal exercises the pork + alcohol checks
// Example places (two in Hue, one in Chiang Mai) with the kind of focus a traveller asks for.
const PLACES = [
  ['ChIJV8_8iv6hQTERhrjuhAfQZnk', 'Precio real de tablas de sushi de 20–30 piezas', 'Exact prices of sushi platters or sets 20–30 pieces'],
  ['ChIJz0AyyGuhQTERFNuEsSRYPEo', 'Is there an all-you-can-eat sushi buffet, price per adult', 'buffet ticket price'],
  ['ChIJo-HFUHA62jAR5dGbBg8M-j4', 'Prices for 2 and whether dishes contain pork or alcohol', 'Cost per person including service and VAT'],
];
const BUDGET = { budgetMs: 12_000 }; // what the chat agent passes (old code ignores it)
const brief = (a) => `${a.partial ? 'PARTIAL ' : ''}${a.name} · ${a.verdict} · ${a.menu.items.length} menu items · missing: ${(a.missing ?? []).length}`;

for (const [id, focus1, focus2] of PLACES) {
  await time(`analyze_place cold   ${id.slice(0, 12)}`, async () => brief(await analyzePlace(id, prefs, focus1, BUDGET)));
  await time(`analyze_place same   ${id.slice(0, 12)}`, async () => brief(await analyzePlace(id, prefs, focus1, BUDGET)));
  await time(`analyze_place focus2 ${id.slice(0, 12)}`, async () => brief(await analyzePlace(id, { ...prefs, diet: ['vegetarian'] }, focus2, BUDGET)));
}
// Let background deep checks finish, then time the fully warm path.
await time('analyze_place (wait for deep checks to land, no budget)', async () => (await Promise.all(PLACES.map(([id, f]) => analyzePlace(id, prefs, f)))).map((a) => a.menu.items.length).join('/') + ' items');
for (const [id, , focus2] of PLACES) await time(`analyze_place warm   ${id.slice(0, 12)}`, async () => brief(await analyzePlace(id, prefs, focus2, BUDGET)));

const SEARCHES = [
  { q: 'breakfast pancakes waffles french toast sweet bakery cafe', lat: 18.7837, lon: 98.9829 },
  { q: 'Vietnamese dinner beef chicken restaurant indoor no pork', lat: 21.0378, lon: 105.8516, openNow: true },
  { q: 'buffet sushi ăn không giới hạn Huế giá buffet', lat: 16.4644, lon: 107.5929, openNow: true },
];
for (const s of SEARCHES) {
  await time(`search_places cold   "${s.q.slice(0, 30)}"`, async () => `${(await searchPlaces(s)).places.length} places`);
  await time(`search_places warm   "${s.q.slice(0, 30)}"`, async () => `${(await searchPlaces(s)).places.length} places`);
  // ~150 m away: same ~300 m cell for nearby users
  await time(`search_places nearby "${s.q.slice(0, 30)}"`, async () => `${(await searchPlaces({ ...s, lat: s.lat + 0.0007, lon: s.lon + 0.0007 })).places.length} places`);
}

if (!process.argv.includes('--skip-doc') && agent.writeDocument) {
  // Regression check: a 64-restaurant guide must keep all 64 cards (the old writer model dropped some).
  const many = Array.from({ length: 64 }, (_, i) => ({ name: `Restaurant ${i + 1}`, note: 'Michelin Guide Hanoi', maps_url: `https://www.google.com/maps/search/?api=1&query=Restaurant+${i + 1}+Hanoi` }));
  await time('create_document 64 places', async () => { const d = await agent.writeDocument({ kind: 'guide', title: 'Los 64 restaurantes de la Guía Michelin en Hanói', lang: 'es', brief: 'PDF en español, breve y práctico', sections: [{ heading: 'Bib Gourmand', places: many.slice(0, 32) }, { heading: 'Seleccionados', places: many.slice(32) }] }); return `${d.places} cards (/a/${d.id})`; });
  await time('create_document 3 analysed places', async () => { const d = await agent.writeDocument({ kind: 'guide', title: 'Sushi en Hanói para dos', lang: 'es', brief: 'Dos viajeros, sin cerdo ni alcohol', sections: [{ heading: 'Sushi', places: PLACES.map(([id]) => ({ place_id: id, name: '' })) }] }); return `${d.places} cards (/a/${d.id})`; });
  // Before: the same request as free-text facts goes through the full writer model (the old path). --facts-from <chat log .jsonl>
  const log = arg('--facts-from');
  if (log) {
    const call = readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).flatMap((e) => e.tools ?? []).find((t) => t.tool === 'create_document' && /64/.test(t.args?.title ?? ''));
    if (call) await time('create_document legacy writer (facts only)', async () => { const d = await agent.writeDocument({ ...call.args, sections: undefined }); return `${d.places} cards (/a/${d.id})`; });
  }
}

console.log('\nlabel\tms');
for (const r of rows) console.log(`${r.label}\t${r.ms}`);
await vite.close();
process.exit(0);
