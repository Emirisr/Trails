# Trails

[![Version](https://img.shields.io/badge/Version-0.3.0-111113.svg)](./package.json)
[![CI](https://github.com/Emirisr/trails/actions/workflows/ci.yml/badge.svg)](https://github.com/Emirisr/trails/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Next.js](https://img.shields.io/badge/Next.js-16-000000.svg)](https://nextjs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6.svg)](https://www.typescriptlang.org/)

**Multimodal city itinerary builder and zero-gap intercity road-trip planner on an interactive WebGL vector map.**

Trails turns a single city query (e.g., `Amsterdam`, `Istanbul`) or a multi-point route query (e.g., `Amsterdam - Dortmund - Frankfurt`, `Istanbul - Izmir`) into a verified, street-snapped travel guide. It runs **100% keyless out of the box** by combining OpenFreeMap PBF vector-tile decoding, Wikipedia geosearch + pageview ranking, and OSRM / Valhalla street-and-highway routing.

---

## Core Capabilities

### 1. Multi-Point End-to-End Route Engine (`2+` Stops)
When two or more stops are entered, Trails optimizes the stop sequence (**Nearest-Neighbor + 2-Opt TSP** while preserving explicit order as an alternative) and builds **continuous, zero-gap (`0.0000°` break) stitched routes** across three exploration modes:

- **`1. Direct` (Fastest Backbone & Quick Summaries)**
  Computes the shortest intercity highway corridor and enters intermediate cities **only** if a major metropolis lies directly on the route (`<= 16 km`). Generates compact, high-efficiency downtown loops (`6–8` core stops) inside visited cities.
- **`2. Detailed` (Cities & Standout Landmarks)**
  Expands downtown coverage (`13–16` curated stops in major cities, `8` in mid-sized towns) and weaves major cities, notable historic towns, and high-prominence standalone landmarks (castles, monuments, archaeological sites) into the corridor.
- **`3. Grand Wander / Geze Tozma` (Scenic Heritage & Local Gastronomy)**
  Applies controlled corridor curves to visit most worth-seeing mid-to-large cities along the region, prioritizing **archaeological ruins**, **museums**, **historic architecture**, and **iconic regional food stops** (`16–20` central stops in major cities).

Every mode computes **multiple corridor alternatives** upfront. Switching between alternatives updates the stitched polyline, stage breakdown, and stop list in **0 ms** client-side.

### 2. Strict Urban Core & On-Demand Public Transit
- **Hard Downtown Radius & Outlier Pruning:** In-city stops are restricted to the walkable historic core (`1.8 km – 3.5 km`) with nearest-neighbor outlier filtering so itineraries never drift into industrial suburbs or highway outskirts.
- **Context-Aware Transit Injection:** Short hops follow real pedestrian street geometry. When consecutive urban stops exceed walking comfort (`~1 km+`) and verified **Metro, Tram, Ferry, or Suburban Rail** stations sit near both ends, Trails injects the transit leg automatically.
- **Zero Map Clutter:** Unrelated transit stations are never rendered. Only the **exact boarding and alighting stations actively used by the current route** appear on the map.

### 3. Single-City Mode (`1` Stop)
- **Free Explore & Dynamic Route Builder:** Browse verified stops across **6 categories** (*Sights & Landmarks*, *Restaurants*, *Cafés & Bars*, *Viewpoints*, *Museums*, *Shopping & Markets*) or generate **1, 2, or 3-day** TSP-ordered city trails across **Low / Balanced / Intense** paces and **Walk, Metro/Tram, Bike, or Drive** profiles.

### 4. Interface & Map Architecture
- **GPU-Rendered Vector Map:** Built on **MapLibre GL JS** with synchronized **Light** and **Dark** themes, zoom-adaptive numbered stop badges, solid welded city-to-highway transitions, and dashed maritime ferry crossings.
- **Bilingual Localization:** Full **Turkish (`TR`)** and **English (`EN`)** support across UI controls, route telemetry, and curated descriptions.

---

## Tech Stack

| Layer | Technology |
| :--- | :--- |
| **Framework** | Next.js 16 (App Router, Turbopack), React 19 |
| **Language & Validation** | TypeScript 5, Zod 4 |
| **Map & Vector Decoding** | MapLibre GL JS 6, `@mapbox/vector-tile`, `pbf` |
| **Routing & Geodata** | OSRM (`driving` / `foot` / `bike`), FOSSGIS Valhalla, Open-Meteo & Nominatim Geocoding, Wikipedia MediaWiki API |
| **Styling & Icons** | Tailwind CSS 4, Lucide React |

---

## Getting Started

### Prerequisites
- **Node.js** `20.x` or newer (`22+` / `24+` recommended)
- **npm** `10+`

### Installation & Local Development

```bash
git clone https://github.com/Emirisr/trails.git
cd trails
npm install
npm run dev
```

Open **`http://localhost:2569`** in your browser.

### Production Build

```bash
npm run lint
npm run build
npm run start
```

---

## Optional Environment Variables

Trails requires **zero API keys** to run. All core geocoding, vector-tile POI harvesting, Wikipedia ranking, and street/highway routing work out of the box.

To enable optional AI editorial copy generation or commercial geocoding verification, copy `.env.example` to `.env.local`:

```bash
cp .env.example .env.local
```

| Variable | Scope | Purpose |
| :--- | :--- | :--- |
| `GEMINI_API_KEY` | Server-only | Enables optional Gemini Structured Outputs curation |
| `OPENAI_API_KEY` | Server-only | Enables optional OpenAI Structured Outputs fallback |
| `PLACES_API_KEY` | Server-only | Optional Google Places API (New) coordinate verification |
| `GEOAPIFY_API_KEY` | Server-only | Optional Geoapify geocoding verification |

---

## Security & Privacy

- **Zero Client Key Exposure:** Optional API keys are read exclusively inside server route handlers (`src/app/api/plan/route.ts`) and are never serialized to client bundles.
- **No Telemetry or Tracking:** Trails stores only the user's light/dark theme preference in `localStorage` (`trails-theme`). No cookies, analytics scripts, or user location tracking are used.
- **XSS-Safe Map Popups:** Custom MapLibre DOM popups bind external place names, notes, and station titles strictly via `Node.textContent` rather than `innerHTML`.
- **Hardened API Endpoints:** Both `/api/plan` and `/api/trail-geometry` enforce request byte-size limits (`413`), bounded sliding-window IP rate limiting (`429`), strict `zod` schema validation, and upstream `AbortController` timeouts.
- **HTTP Security Headers:** Configured in `next.config.ts` with `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Strict-Transport-Security`, `Referrer-Policy: strict-origin-when-cross-origin`, and locked-down `Permissions-Policy` (`geolocation=(), camera=(), microphone=()`).

---

## Project Structure

```text
trails/
├── scripts/
│   └── sync-maplibre-worker.mjs     # Copies MapLibre WebWorker bundle into public/
├── src/
│   ├── app/
│   │   ├── api/
│   │   │   ├── plan/route.ts        # Main single-city & multi-point planning endpoint
│   │   │   └── trail-geometry/      # On-demand street/footpath polyline endpoint
│   │   ├── globals.css              # Design tokens (Light / Dark themes)
│   │   ├── layout.tsx               # Root typography & viewport metadata
│   │   └── page.tsx                 # Entry route
│   ├── components/
│   │   ├── TrailsApp.tsx            # Split-screen shell, 3-mode selector & stage guide
│   │   ├── TravelMap.tsx            # MapLibre GL layers, welded segments & popups
│   │   ├── ItineraryCard.tsx        # Stop card with visit duration & Maps deep link
│   │   ├── CategoryTabs.tsx         # Category filter pills
│   │   ├── SearchBar.tsx            # Query bar, locale switcher & theme toggle
│   │   └── HorizontalScroller.tsx   # Drag-and-wheel horizontal pill container
│   ├── lib/
│   │   ├── multi-point-engine.ts    # 3-mode multi-corridor planner & zero-gap stitcher
│   │   ├── tile-poi.ts              # OpenFreeMap z8/z9/z14 PBF vector-tile decoder
│   │   ├── routing.ts               # OSRM + Valhalla routing & ferry step extractor
│   │   ├── places.ts                # Wikipedia fame scorer & candidate verification
│   │   ├── geo.ts                   # Spatial index, query parser & 2-Opt TSP solver
│   │   ├── i18n.ts                  # TR / EN UI dictionaries & formatters
│   │   └── llm.ts                   # Optional Gemini / OpenAI structured curation
│   └── types/
│       └── travel.ts                # Shared TypeScript interfaces & Zod schemas
├── .env.example                     # Safe template for optional server keys
└── next.config.ts                   # Turbopack & HTTP security headers config
```

---

## License

Released under the [MIT License](./LICENSE).
