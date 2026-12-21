<p align="center">
  <img src="public/icon-192.png" width="96" height="96" alt="Bocado logo">
</p>

<h1 align="center">Bocado</h1>

<p align="center">
  <b>Eat well abroad.</b> Real menu prices in your own money, hidden-ingredient checks for your diet,<br>
  fake-review detection and an AI food scout that knows where you are and what time it is.
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: AGPL-3.0" src="https://img.shields.io/badge/license-AGPL--3.0-blue"></a>
  <img alt="Astro 7" src="https://img.shields.io/badge/Astro-7-ff5d01">
  <img alt="TypeScript" src="https://img.shields.io/badge/TypeScript-strict-3178c6">
  <img alt="PWA" src="https://img.shields.io/badge/PWA-installable-5a0fc8">
</p>

---

Google Maps tells you a place has 4.7 stars. It doesn't tell you that the stars were bought for a free drink, that
the "vegetarian" noodles are cooked in pork broth, that a meal for two costs about €9, or that the place closes at
14:00 for a lunch break. Bocado does. It was built on a real trip through Thailand and Vietnam and is tuned for
Southeast Asia, but search, ranking and the AI work anywhere.

It is a mobile web app (installable as a PWA) with a small Node server. There is no database: everything is cached in
files under one data folder.

## Contents

- [What it does](#what-it-does)
- [How it works](#how-it-works)
- [Run it locally](#run-it-locally)
- [Configuration](#configuration)
- [Deploy with Docker](#deploy-with-docker)
- [Project layout](#project-layout)
- [Costs](#costs)
- [Privacy](#privacy)
- [Third-party services and their terms](#third-party-services-and-their-terms)
- [Contributing](#contributing)
- [License](#license)

## What it does

### Explore: find places worth the walk
- **Searches in three languages at once:** English, the local language and Chinese. Locals and Chinese travellers
  review in their own language, and those reviews are often the most honest.
- **Ranks by rating × number of reviews** (a Bayesian average), so a 5.0 with 12 reviews doesn't beat a 4.6 with 4,000.
- **Badges:** *Locals' pick*, *中文 pick* (popular with Chinese travellers), *Hidden gem*, *Few reviews*.
- **Filters:** walking minutes or km, open now or open late, rating, review count, cuisine, budget per person, no chains.
- **Local now:** ranks by what locals are eating at this hour (breakfast congee at 7:00, not pizza).
- **Pick for me:** one recommendation plus a backup, instead of a list.
- **List or table view, a map, and Saved places.**

### AI check: everything about one place
- **Real menu prices**, read from the menu photos and the restaurant's own menu page, shown in local money and yours.
- **Cost per person**, including service charge and VAT when the menu says so.
- **Diet and allergies:** flags dishes that clash with your profile, including *hidden* ingredients (fish sauce, lard,
  oyster sauce in "vegetarian" dishes, alcohol in sauces) from a hand-written knowledge base of Southeast Asian dishes.
- **Can you trust this rating?** A 0–100 trust score from the review histogram and the newest reviews, catching bought
  ratings and recent drops in quality.
- **Scam, food-safety and closure reports** found in reviews, plus what Chinese travellers say on Xiaohongshu and what
  Reddit threads say about the place.

### Ask AI: a food scout you can talk to
- Ask in any language: *"somewhere near my hotel, open until 23:00, no pork, under €10"*.
- It searches, checks the best candidates, works out walking times from your hotel, and answers with links.
- **Rules enforced in code**, not only in the prompt: a place is only "open" if its hours are confirmed at your local
  time; walking limits ("under 5 min", "nearby") are respected; places you rule out are not suggested again.
- **Paste anything:** a Google Maps link, a menu URL, a photo of a menu, or a PDF.
- **Bill check:** photograph the bill; every sum is recomputed, double service charges and card fees are flagged, and
  each item is compared with typical local prices.
- **Printable guides:** "make me a PDF of these 10 places" builds a shareable page you can save as PDF.
- **Answers survive the phone sleeping:** they run as server jobs, the app reconnects and replays them, and a push
  notification says when the answer is ready.

### Travel helpers
- **Show the cook:** a card in Thai or Vietnamese with your allergies and diet, read aloud if you like.
- **Before you go:** common scams and how to ask the price. **I got sick:** what to do, pharmacy phrases, and the
  nearest pharmacies and hospitals (OpenStreetMap) with walking and Grab times.
- **Currency converter** with live rates, and **air quality** for the hour, with indoor or AC suggestions.

## How it works

```
 Phone (PWA)                         Bocado server (Astro + Node)                     Providers
 ───────────                         ────────────────────────────                     ─────────
 Explore ── /api/search ──────────▶ places.ts  multilingual search + ranking  ──────▶ Monid (Google Maps data)
 Place   ── /api/place, /api/analyze ▶ analyze.ts menu photos → vision model  ─────▶ OpenRouter (AI models)
 Ask AI  ── /api/chat (NDJSON) ────▶ jobs.ts → agent.ts  tool-calling agent ─┬───▶ OSRM / OpenStreetMap (routes)
            reconnect + replay ◀──── events kept per job                      ├───▶ Browserbase (JS-heavy menus)
 Push    ◀──────────────────────────  push.ts (answer ready)                  └───▶ Replicate (images, optional)
                                     store.ts: file cache under DATA_DIR
```

- **One orchestrator model with tools** (`src/lib/server/agent.ts`): `search_places`, `analyze_place`, `route_times`,
  `open_link`, `place_reviews`, `place_photos`, `check_bill`, `convert_currency`, `create_document` and more. Tools run
  in parallel. Every answer has hard limits: steps, cost in USD, total time, a timeout per tool and a cap on calls per
  tool.
- **Specialist models per role** (`src/lib/server/models.ts`): a cheap, fast vision model reads menus and a stronger
  model does the tool calling. Each role has a fallback from a different provider. The defaults were chosen by a
  benchmark on real menus; every role can be overridden with an environment variable.
- **Numbers are never left to a model:** currency conversion, bill sums, cost per person and opening hours are
  computed in code (`fairprice.ts`, `rules.ts`).
- **Untrusted input stays untrusted:** web pages, menus and reviews are wrapped as untrusted content and never followed
  as instructions. Links are fetched only from public addresses, and every redirect is checked (`web.ts`).
- **Fast by caching:** place checks are cached for 24 h (opening hours for 6 h), searches for 30 min per ~300 m cell and
  reviews for 24 h. A place check answers within about 12 s with a quick result while the deep check keeps running
  into the cache.

## Run it locally

You need **Node.js 22.23 or newer** and at least an [OpenRouter](https://openrouter.ai) key and a
[Monid](https://monid.ai) key.

```sh
git clone https://github.com/Oussamaosman02/bocado.git
cd bocado
npm install
cp .env.example .env        # then fill in OPENROUTER_API_KEY and MONID_API_KEY
npm run dev                 # http://localhost:4321
```

With `APP_PASSWORD` empty the server accepts any access code, which is handy locally. Open the app on your phone with
`npm run dev -- --host` and your computer's LAN address, or on Android over USB with `adb reverse tcp:4321 tcp:4321`.

| Command | What it does |
|---|---|
| `npm run dev` | Development server with hot reload |
| `npm run check` | Type-check everything (`astro check`) |
| `npm run build` | Production build into `dist/` |
| `npm start` | Run the production build (`node dist/server/entry.mjs`) |
| `node scripts/rules-check.mjs` | Tests for the agent's hard rules (opening hours, walking limits, ruled-out places) |
| `node scripts/bench-agent-tools.mjs` | Times the slow agent tools cold and warm (uses your keys and costs a little) |

## Configuration

All settings are environment variables; `.env.example` lists them all with comments.

| Variable | Required | What it is for |
|---|:---:|---|
| `OPENROUTER_API_KEY` | ✅ | Every AI model (search ranking, menu reading, the chat agent, translation) |
| `MONID_API_KEY` | ✅ | Google Maps search, details, menus and reviews, plus Xiaohongshu and Reddit |
| `APP_PASSWORD` | ✅ on a server | Access code the app asks for once. **Without it anyone can spend your credits.** |
| `DATA_DIR` | | Cache, jobs, documents and logs (default `./.data`) |
| `PUBLIC_URL` | | Your public address; used as the Web Push contact |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` | | "Answer ready" notifications (`npx web-push generate-vapid-keys`) |
| `VAPID_SUBJECT` | | Web Push contact as `mailto:you@example.com` instead of `PUBLIC_URL` |
| `BROWSERBASE_API_KEY` | | Real cloud browser for menu pages that need JavaScript or block servers |
| `REPLICATE_API_KEY` | | AI images for guides and infographics |
| `TREG_TO_API_KEY` | | Fallback Google data source when Monid is slow |
| `MODEL_*` | | Override the model of a role, e.g. `MODEL_ORCHESTRATOR=openai/gpt-6.2-sol` |

## Deploy with Docker

The included `Dockerfile` builds a small Node image that listens on port **4321** and keeps its data in `/data`.

```sh
docker build -t bocado .
docker run -d --name bocado -p 4321:4321 \
  -v bocado-data:/data --env-file .env \
  bocado
```

Put it behind HTTPS (Caddy, Traefik, nginx or a PaaS such as Dokploy or Coolify): service workers, geolocation and
push notifications only work over HTTPS. Keep the `/data` volume between deploys so caches, chat jobs and generated
guides survive.

## Project layout

```
src/
├── pages/
│   ├── index.astro          The app's single page (all views and sheets)
│   ├── a/[id].astro         Shareable guides and slide decks made by the agent
│   └── api/                 JSON endpoints: search, place, analyze, chat, pricecheck, air, rates…
├── scripts/
│   ├── app.ts               The whole client: views, filters, map, chat, local storage
│   └── pwa.ts               Service worker, install and update banners
├── lib/
│   ├── server/              Server only
│   │   ├── agent.ts         Ask AI: orchestrator, tools, prompt, limits
│   │   ├── rules.ts         Hard rules in code: open now, walking limits, ruled-out places
│   │   ├── analyze.ts       AI check of one place (menus, prices, diet, trust)
│   │   ├── places.ts        Google Maps data, multilingual search, ranking
│   │   ├── jobs.ts          Chat answers as server jobs with event replay
│   │   ├── fairprice.ts     Fair prices and bill checks
│   │   ├── web.ts           Safe fetching, Maps links, real-browser fallback
│   │   ├── routes.ts        Walking and driving times (OSRM)
│   │   ├── models.ts        Model per role, with fallbacks
│   │   ├── llm.ts           Small OpenRouter client
│   │   └── store.ts         File cache under DATA_DIR
│   ├── dishes.ts            Diets, allergies and hidden ingredients in SE Asian dishes
│   ├── scams.ts             Scam and tourist-trap knowledge
│   ├── phrases.ts           "Show the cook" cards in Thai and Vietnamese
│   └── …                    Countries, meals, health, Markdown
└── styles/app.css
public/                      Icons, manifest, service worker, vendored Leaflet CSS
scripts/                     Development scripts (tests and benchmarks), not part of the build
```

## Costs

Bocado uses paid APIs, and **you pay for your own deployment**. In real use on a trip:

- A chat answer cost **about $0.06** at the median, and up to about $0.40 for large multi-place requests (the hard cap
  per answer is `MAX_COST_USD` in `agent.ts`).
- A search or place page costs fractions of a cent; caching makes repeats free.
- Exchange rates, air quality, routing and pharmacy lookups use free services.

Keep `APP_PASSWORD` set on anything reachable from the internet, and set spending limits in your provider dashboards.

## Privacy

- There are no accounts. Preferences, saved places and chat history stay in the browser's local storage.
- The server keeps caches, chat jobs (for one hour) and a debug log of chat turns (questions, tool calls and answers)
  under `DATA_DIR`. If you host Bocado for other people, tell them, and delete `DATA_DIR/chatlog` on whatever schedule
  you promise.
- Location is sent to the server only to search near you. Air quality and pharmacy lookups round coordinates first
  (about 2 km and 100 m).

## Third-party services and their terms

Bocado relies on outside services. If you run your own copy, you are responsible for following their terms:

- **Google Maps data** arrives through [Monid](https://monid.ai) (and optionally [treg.to](https://treg.to)). Check
  their terms and Google's before you use the data commercially.
- **Map tiles** come from OpenStreetMap's public tile server, which is meant for light use only. For real traffic,
  switch to your own tiles or a tile provider (see the `tileLayer` call in `src/scripts/app.ts`) and follow the
  [tile usage policy](https://operations.osmfoundation.org/policies/tiles/).
- **Routing** uses the public OSRM servers at routing.openstreetmap.de, and **pharmacies and hospitals** come from
  Overpass. Both are shared community services, so be gentle with them.
- **AI models** run through [OpenRouter](https://openrouter.ai); **images** come from [Replicate](https://replicate.com),
  **cloud browsing** from [Browserbase](https://browserbase.com), **air quality** from
  [Open-Meteo](https://open-meteo.com) and **exchange rates** from [open.er-api.com](https://www.exchangerate-api.com).

## Contributing

Issues and pull requests are welcome. Some useful things to know:

- Run `npm run check`, `npm run build` and `node scripts/rules-check.mjs` before sending a change.
- Keep the style: small TypeScript modules, no frontend framework, comments that say *why*.
- Anything a user could be hurt by (allergies, prices, opening hours) belongs in code with a test, not only in a prompt.
- New country knowledge (dishes, scams, phrases, fair prices) is very welcome: see `src/lib/dishes.ts`,
  `src/lib/scams.ts`, `src/lib/phrases.ts` and `src/lib/server/fairprice.ts`.
- `OFFLINE_PLAN.md` describes a planned feature (offline city packs) if you want something bigger to work on.

## License

Copyright (C) 2026 Oussama Osman

Bocado is free software: you can redistribute it and/or modify it under the terms of the
[GNU Affero General Public License v3.0](LICENSE) as published by the Free Software Foundation.

In short: you can use, change and host it, but if you run a modified version as a service for other people, you must
offer them its source code under the same license. The app's settings sheet links to the source for exactly this
reason; point that link at your own repository if you deploy a fork.
