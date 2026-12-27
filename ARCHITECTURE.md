# Trails Architecture Lock

This document defines the canonical module boundaries, state ownership, hot paths, and performance/quality invariants for **Trails** (`v0.3.0+`), a zero-key multimodal city and intercity travel route planner built with Next.js 16, TypeScript, and MapLibre GL.

## 1. End-to-End System Architecture

```mermaid
flowchart TD
    subgraph UI["Client UI Layer (src/components)"]
        APP["TrailsApp.tsx\nQuery · Mode · Multi-Day Trail · Lazy City Street Hydration"]
        MAP["TravelMap.tsx\nMapLibre GL Canvas · Viewport Zoom Listener · Layers & Popups"]
        CARDS["SearchBar · CategoryTabs · ItineraryCard · HorizontalScroller"]
    end

    subgraph API["API Routes (src/app/api)"]
        PLAN["/api/plan\nRate-Limit · LRU Cache · Destination vs Multi-Point Dispatch"]
        TGEO["/api/trail-geometry\nOn-Demand Foot / Bike / Drive Street Geometry"]
    end

    subgraph DISCOVERY["3-Tier Zero-Key POI Discovery & Verification"]
        WV["src/lib/wikivoyage.ts\nWikivoyage Traveler-Curated See / Eat / Drink / Buy"]
        WIKI["src/lib/places.ts\nWikipedia Nearcoord + Pageviews Fame + Cross-Source Merge"]
        OVP["src/lib/overpass.ts\nOverpass Wikidata Landmarks + Verified Dining Fallback"]
        TILE["src/lib/tile-poi.ts\nOpenFreeMap Vector Tiles (Settlements, Transit Hubs, Gated POIs)"]
    end

    subgraph ROUTING["Intercity & In-City Route Engine"]
        MPE["src/lib/multi-point-engine.ts\n3-Mode Intercity Planner (Direct / Detailed / Wander)"]
        RT["src/lib/routing.ts\nOSRM -> Valhalla -> BRouter Waterfall + Ferry Split"]
        GEO["src/lib/geo.ts\n2-Opt TSP · Daily Category Quota Trail Builder · Spatial Grid"]
        COMP["src/lib/route-composer.ts\nPer-Segment Corridor Branch Mixing"]
    end

    APP <--> MAP
    APP --> CARDS
    APP -->|POST /api/plan| PLAN
    APP -->|POST /api/trail-geometry| TGEO
    PLAN --> WIKI
    PLAN --> MPE
    WIKI --> WV & OVP & TILE
    MPE --> TILE & RT & GEO
    TGEO --> RT
    APP --> GEO & COMP
```

## 2. State Ownership & Module Boundaries

| Domain | Owner Module | Invariants |
| :--- | :--- | :--- |
| **3-Tier Zero-Key POI Curation** | `src/lib/wikivoyage.ts`, `src/lib/overpass.ts`, `src/lib/places.ts`, `src/lib/tile-poi.ts` | Zero fake/unverified viewpoints (`Great view on...`, `Forum Romanum view`) and zero non-place Wikipedia events/states (`assassination`, `confederation`, city self-articles). Dining (`eat`/`drink`) comes primarily from Wikivoyage traveler guides + Overpass verified venues (`wikidata` / `website+opening_hours`), cross-boosted when multiple sources agree. |
| **Daily City Trail Balance** | `src/lib/geo.ts` (`buildDynamicCityTrail`) | Mixed (`Karma`) city trails enforce realistic human daily quotas: at most 1 park/viewpoint on a 1-day trip (max 2 across 2–3 days) when `topics` is empty, prioritizing landmarks, museums, restaurants, and cafés. Explicit topic selection overrides mixed caps. |
| **Intercity Route Accuracy & Speed (2A)** | `src/lib/multi-point-engine.ts`, `src/lib/routing.ts` | Intercity highways and ferries ALWAYS use real road/ferry geometry (never 2-point straight fallbacks). Initial intercity plan skips upfront pedestrian routing for every intermediate city (using fast street-verified stop order) while the client silently hydrates real pedestrian streets (`/api/trail-geometry`) when the user focuses or zooms into (`zoom >= 11`) a city stage. |
| **Client State & Lazy Hydration** | `src/components/TrailsApp.tsx`, `src/components/TravelMap.tsx` | `TrailsApp` owns active plan, selected branch choices, city trail config, and per-stage lazy street geometry map (`stageStreetGeoMap`). `TravelMap` emits throttled viewport zoom/center updates (`onViewportCityApproach`) without blocking render loops. |

## 3. Hot Paths & Performance Rules

1. **Single Destination Search (`/api/plan`):** Runs `harvestCityFromVectorTiles`, `fetchWikivoyageCityPlaces`, `fetchOverpassCityPlaces`, and `fetchWikipediaNearFamous` in parallel (`Promise.all`), bounded by strict timeouts (`3.5s–4.5s`) and in-memory LRU caches so single-city search stays under ~1.5–2.5s cold and `<50ms` warm.
2. **Intercity Route Search (`buildMultiPointTravelPlan`):** Computes real highway/ferry corridors across alternatives cleanly while avoiding N-city upfront pedestrian OSRM/BRouter waterfalls; target `<4–6s` cold even on 1,200+ km Detailed routes.
3. **Graceful External Degradation:** If Wikivoyage or Overpass times out or rate-limits (`429`/`504`), the pipeline degrades cleanly with zero unhandled errors using the remaining sources.

## 4. Top 3 Edge Cases

1. **Homonymous District Names in Wikivoyage (e.g. `Frankfurt/Oder` vs `Frankfurt am Main`):** All Wikivoyage listings MUST be distance-gated against the geocoded city center (`<= 6.5 km`) so distant namesake cities never leak in.
2. **Small Towns Without Wikivoyage Coverage (e.g. Erzurum, local road-trip towns):** Overpass (`website+opening_hours` / `wikidata`) and quality-gated vector tiles seamlessly supply iconic sights and local dining without empty categories.
3. **Intercity In-City Lazy Hydration Race Conditions:** Zooming rapidly across multiple cities on a 1,500 km route MUST deduplicate in-flight `/api/trail-geometry` requests per stage ID and never mutate unrelated stage coordinates or break highway/city weld continuity.
