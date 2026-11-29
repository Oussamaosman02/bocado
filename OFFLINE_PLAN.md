# Offline city packs — plan

Status: draft, not started. Goal: like Google Maps offline areas. The user picks one or more cities; Bocado downloads everything needed to browse, filter and decide where to eat without internet.

## Why

- **Offline moments.** Arriving before the eSIM works, day trips with weak signal (Doi Inthanon, Pai, rural Vietnam), slow hotel Wi-Fi.
- **Speed.** The list, filters, place pages and Pick for me load instantly, with no waiting on Google scraping (today a place page can take 10–60 s while litescrape is slow).
- **Cost.** Scraping and AI run once per city on the server and are shared by every user, instead of being paid per user, per place.

## Scope

| Offline | Online only |
|---|---|
| Explore list/table, filters, sorts, Local now, Pick for me | Ask AI chat (needs the LLM) |
| Place page: details, hours, menu as text with ฿ and € prices, AI verdict, diet and allergen flags, trust, scam, closure and hygiene signals, 10–20 short reviews, 1–3 photos | Live open/closed changes, new reviews |
| Saved places, cook card, pharmacy phrases, I got sick, scam tips (already offline) | Bill-photo check, AI image generation, PDF guides |
| Distance and walking time (straight-line estimate, labelled as such) | Real routes, Grab times, AQI |
| Map (self-hosted vector tiles) | Search for places outside the pack |

Offline mode never pretends to be live. Every pack screen shows "Updated N days ago", and hours carry a "check before going" note when the pack is older than 7 days.

## Pack contents (per city)

```
pack.json (gzipped)
  meta: city, country, bbox, version, builtAt, placeCount, sizes
  places[]: id, name, localName, lat, lon, address, types, cuisine,
            rating, reviews, priceBand, hours, phone, website,
            badges, localScore, localWhy, listTrust,
            trust {score, flags, histogram}, closure, scam, hygiene,
            menu {items[{name, price, tags, allergens(listed/likely)}], priceNotes},
            analysis {verdict, headline, cost low/typical/high + eur, mustOrder, redFlags, goodToKnow},
            reviews[ ≤15 {rating, date, text ≤400 chars, localGuide} ],
            photos[ ≤3 ids ]
  fx: rate used for € at build time (refreshed live when online)
photos/<id>.webp   ~320 px, ~25 KB each
map.pmtiles        Protomaps extract of the city bbox (streets + POIs)
```

### Two sizes

- **Lite:** text plus 1 photo per place, roughly 15–30 MB for 2,000 places.
- **Full:** text plus 3 photos per place plus the offline map, roughly 100–150 MB.

## Which places

There's no need for every food place on Google; many are closed or have no reviews.

1. **Seed.** Grid search over the city bbox (about 1 km cells) for these queries, in English, the local language and Chinese:
   - restaurant
   - street food
   - café
   - noodles
   - breakfast
   - night market
   - bar
   - vegetarian
   - halal
   - dessert

   It reuses `searchPlaces` (multilingual).
2. **Dedupe** by place id. Drop places that are permanently closed or have fewer than 10 reviews, unless the local score is ≥70.
3. **Rank** by the existing Bayesian score plus localScore. Keep the top N (Chiang Mai target: 2,000; the list is configurable).
4. **Enrich** each kept place:
   - `placeDetails`
   - newest 50 reviews
   - menu reader
   - analyst with *neutral* prefs: no personal diet baked in, allergens tagged per dish, so the client applies each user's prefs locally
   - trust, closure, scam and hygiene signals

## Cost and time estimate (to be measured in phase 0)

| Step | Per place | 2,000 places |
|---|---|---|
| Details + reviews (litescrape; fallbacks cost more) | ~$0.003–0.01 | $6–20 |
| Menu reader (cheap vision model) | ~$0.002–0.006 | $4–12 |
| Analyst (neutral prefs) | ~$0.003–0.006 | $6–12 |
| Seed grid searches | — | ~$2–5 |
| **Total first build** | | **≈ $20–50 per city** |
| Weekly refresh | | **≈ $2–8 per city** (see the refresh strategy below) |

Build time is about 1–3 h per city with modest concurrency (4–6 parallel places), so we stay within provider rate limits.

## Server

- `src/lib/server/packs.ts`: `buildPack(cityId)`, `refreshPack(cityId)`. Resumable: progress is stored in `DATA_DIR/packs/<city>/state.json`, so a crash continues where it stopped.
- City registry `src/lib/cities.ts`: id, name, country, bbox, target N.
  - Start with Chiang Mai.
  - Then Bangkok, Hanoi, Hoi An and Ho Chi Minh City.
- Output goes to `DATA_DIR/packs/<city>/<version>/`. Keep the last two versions and point `current` at the newest.
- Routes:
  - `GET /api/packs`: list of cities with version, size and builtAt (guard).
  - `GET /api/packs/<city>/manifest`: file list with sizes and hashes.
  - `GET /api/packs/<city>/<file>`: static files with long cache headers and Range support for resumable downloads.
  - `GET /api/packs/<city>/delta?since=<version>`: only the changed places.
  - `POST /api/packs/<city>/build`: admin only, a separate `ADMIN_KEY`.
- Scheduling: a Dokploy schedule (or an in-process weekly timer) runs `refreshPack`.
- Refresh strategy:
  - Re-check details and newest reviews for all places weekly (cheap).
  - Re-run the menu reader only when menu photos changed.
  - Re-run the analyst only when the menu or reviews changed meaningfully.
  - Add new places from a monthly reseed.
- Map: download the Protomaps daily build once per city, extract the bbox with the `pmtiles extract` CLI, and serve the file statically. This avoids the OSM tile servers, whose policy forbids bulk downloads.

## Client

- **Storage:**
  - IndexedDB `bocado-packs` holds three stores: places (indexed by city, cuisine, lat/lon geohash), reviews and meta.
  - Photos and map go into Cache Storage, `bocado-pack-<city>-<version>`.
- **Download UI:** a "Offline cities" screen in Settings:
  - city cards with size and builtAt
  - a Lite/Full choice
  - "Wi-Fi only" by default (`navigator.connection` where supported; otherwise warn about the size)
  - progress bar, pause/resume, delete, and "Update available (2 MB)"
- **Storage checks:**
  - call `navigator.storage.persist()` before downloading
  - check `navigator.storage.estimate()` and refuse with a clear message if space is short
  - on iOS, explain that the app must be installed to the home screen or Safari may clear the data
- **Data layer:** `src/scripts/packs.ts` exposes `searchLocal(q, filters, loc)`, `getPlaceLocal(id)` and `nearby(lat, lon, km)`.
  - Search is local text matching on name, localName, cuisine and menu item names, using a small prebuilt token index shipped in the pack.
  - Ranking reuses the existing client sorting, and the user's diet and allergy prefs are applied on the client.
- **Strategy:**
  - With a pack for the current area, local results show first, instantly, and the network refreshes them in the background when online.
  - With no pack, behaviour stays as today.
- **Offline indicator:** a chip in the header ("Offline · Chiang Mai pack, 3 days old"). Online-only actions (AI chat, bill check) show "Needs internet". Messages typed offline already go to the offline queue.
- **Map:** Leaflet plus the `protomaps-leaflet` plugin reads `map.pmtiles` from Cache Storage when offline. Online, it uses the current tiles.
- **Service worker:** pack files are never put in the shell cache. Bump `SHELL` as usual for app code only.

## Chat with packs (online bonus)

When a pack exists on the server, agent tools (`search_places`, `analyze_place`) read pack data first. This gives instant answers with no scraping cost, falling back to live calls for missing or stale places. Facts from the pack carry "as of <date>" in the ctx digest.

## Risks

- **Stale data.** Hours and closures change. Mitigations:
  - weekly refresh
  - "Updated N days ago" labels
  - closure signals
  - a live re-check on open when online
- **Google terms.** Storing scraped Google data in bulk and redistributing it is a grey area. Acceptable for private, personal use (this app is behind an access code). Revisit before any public launch; OSM and own data could be the public base.
- **Storage eviction on iOS.** Needs a home-screen install plus `persist()`. Detect eviction (missing meta) and offer to re-download.
- **Pack size creep.** Hard caps: ≤15 reviews per place, ≤400 characters each, photos at 320 px webp quality 70, and the menu as text only.
- **Build failures** (litescrape outages). The backfill sources and a resumable build state cover these; the pack is published only when ≥95% of places are enriched.

## Phases

0. **Measure (half a day).** Build a 50-place Chiang Mai sample pack with a script. Record real cost per place, KB per place, photo size and build time, then update the estimates above. Decide N.
1. **Server pack builder + API (1–2 days).** Cities registry, resumable build, manifest, static serving, admin trigger. First full Chiang Mai pack.
2. **Client download + storage (1–2 days).** Settings screen, IndexedDB import, progress/resume, persist and storage checks, delete and update.
3. **Offline reading (1–2 days).** Local search, filters, list/table and place page from the pack; offline chip; "Needs internet" states; Pick for me and Local now offline.
4. **Offline map (1 day).** PMTiles extract per city plus protomaps-leaflet.
5. **Refresh + deltas (1 day).** Weekly server refresh, delta endpoint, "Update available" in the client.
6. **Agent uses packs (half a day).** Pack-first tools with live fallback.
7. **More cities.** Bangkok, Hanoi, Hoi An and Ho Chi Minh City, built only when a trip is planned.

## Done when

- In airplane mode on an installed iPhone/Android PWA with the Chiang Mai pack, you can:
  - search "khao soi"
  - filter no pork and open now
  - sort by Local now
  - open a place with its menu, prices in ฿/€, diet flags and trust
  - use Pick for me
  - see the map
  - open the cook card
- No JS errors, and every offline screen shows the pack date.
- A measured build cost and size for Chiang Mai is recorded in this file.
