import type {
  CorridorStyle,
  Locale,
  RouteOption,
  RouteSegment,
  RouteSummary,
  RouteWaypoint,
  SegmentMode,
} from "@/types/travel";
import {
  buildFlightArc,
  buildRailTrackCurve,
  fastDistKm,
  haversineKm,
  optimizeOrderTsp,
  pathLengthKm,
  pointToRouteMetrics,
  resolveCityAlias,
} from "./geo";
import {
  discoverMajorCorridorCities,
  type CorridorMajorCity,
} from "./tile-poi";

const USER_AGENT = "TrailsApp/1.0 (https://github.com/trails-app)";

export interface GeocodedLocation {
  name: string;
  displayName: string;
  country?: string;
  latitude: number;
  longitude: number;
}

async function fetchWithTimeout(
  url: string,
  options: RequestInit = {},
  timeoutMs = 8000
): Promise<Response> {
  return fetch(url, {
    ...options,
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      "User-Agent": USER_AGENT,
      Accept: "application/json",
      ...(options.headers ?? {}),
    },
    cache: "no-store",
  });
}

const geocodeCache = new Map<string, GeocodedLocation>();

// Server-side 15-min cache of computed RouteOption[] per stops+locale -> 0ms route switching!
const routeAlternativesCache = new Map<
  string,
  { expiresAt: number; alternatives: RouteOption[] }
>();

async function geocodeViaWikipedia(
  query: string
): Promise<GeocodedLocation | null> {
  try {
    const url = new URL("https://en.wikipedia.org/w/api.php");
    url.searchParams.set("action", "query");
    url.searchParams.set("generator", "search");
    url.searchParams.set("gsrsearch", query);
    url.searchParams.set("gsrlimit", "4");
    url.searchParams.set("prop", "coordinates|description");
    url.searchParams.set("format", "json");

    const res = await fetchWithTimeout(url.toString(), {}, 5000);
    if (!res.ok) return null;
    const data = (await res.json()) as {
      query?: {
        pages?: Record<
          string,
          {
            index?: number;
            title?: string;
            coordinates?: Array<{ lat: number; lon: number }>;
          }
        >;
      };
    };

    const pages = Object.values(data.query?.pages ?? [])
      .filter((p) => p.coordinates?.[0])
      .sort((a, b) => (a.index ?? 99) - (b.index ?? 99));

    const best = pages[0];
    if (!best?.coordinates?.[0] || !best.title) return null;

    return {
      name: best.title.replace(/\s*\([^)]*\)\s*$/, "").trim(),
      displayName: best.title,
      latitude: best.coordinates[0].lat,
      longitude: best.coordinates[0].lon,
    };
  } catch {
    return null;
  }
}

async function geocodeViaOpenMeteo(
  query: string
): Promise<GeocodedLocation | null> {
  try {
    const url = new URL("https://geocoding-api.open-meteo.com/v1/search");
    url.searchParams.set("name", query);
    url.searchParams.set("count", "3");
    url.searchParams.set("format", "json");

    const res = await fetchWithTimeout(url.toString(), {}, 3500);
    if (!res.ok) return null;
    const data = (await res.json()) as {
      results?: Array<{
        name?: string;
        latitude?: number;
        longitude?: number;
        country?: string;
        admin1?: string;
      }>;
    };
    const best = data.results?.[0];
    if (
      !best?.name ||
      typeof best.latitude !== "number" ||
      typeof best.longitude !== "number"
    ) {
      return null;
    }
    return {
      name: best.name,
      displayName: [best.name, best.admin1, best.country]
        .filter(Boolean)
        .join(", "),
      country: best.country,
      latitude: best.latitude,
      longitude: best.longitude,
    };
  } catch {
    return null;
  }
}

export async function geocodeCity(
  rawQuery: string
): Promise<GeocodedLocation | null> {
  const resolvedQuery = resolveCityAlias(rawQuery);
  const cacheKey = resolvedQuery.toLowerCase();
  const cached = geocodeCache.get(cacheKey);
  if (cached) return cached;

  // 1) Ultra-fast Open-Meteo geocoder (~200ms, zero Nominatim rate limits!)
  const omResult = await geocodeViaOpenMeteo(resolvedQuery);
  if (omResult) {
    geocodeCache.set(cacheKey, omResult);
    return omResult;
  }

  // 2) Nominatim fallback (for addresses, regions, and alternate spellings)
  try {
    const nomUrl = new URL("https://nominatim.openstreetmap.org/search");
    nomUrl.searchParams.set("q", resolvedQuery);
    nomUrl.searchParams.set("format", "jsonv2");
    nomUrl.searchParams.set("limit", "4");
    nomUrl.searchParams.set("addressdetails", "1");

    const res = await fetchWithTimeout(nomUrl.toString(), {}, 5500);
    if (res.ok) {
      const items = (await res.json()) as Array<{
        lat: string;
        lon: string;
        name?: string;
        display_name?: string;
        addresstype?: string;
        address?: {
          country?: string;
          city?: string;
          town?: string;
          village?: string;
          municipality?: string;
        };
      }>;

      const best =
        items.find((i) =>
          [
            "city",
            "town",
            "village",
            "municipality",
            "administrative",
            "province",
          ].includes(i.addresstype ?? "")
        ) ?? items[0];

      if (best) {
        const name =
          best.name ||
          best.address?.city ||
          best.address?.town ||
          best.address?.village ||
          best.address?.municipality ||
          rawQuery.trim();
        const result: GeocodedLocation = {
          name,
          displayName: best.display_name || name,
          country: best.address?.country,
          latitude: Number(best.lat),
          longitude: Number(best.lon),
        };
        geocodeCache.set(cacheKey, result);
        return result;
      }
    }
  } catch {
    // Fall through to Wikipedia
  }

  const wikiResult = await geocodeViaWikipedia(resolvedQuery);
  if (wikiResult) {
    geocodeCache.set(cacheKey, wikiResult);
    return wikiResult;
  }

  return null;
}

export async function reverseGeocodeCity(
  latitude: number,
  longitude: number
): Promise<{ name: string; country?: string } | null> {
  try {
    const url = new URL("https://nominatim.openstreetmap.org/reverse");
    url.searchParams.set("lat", String(latitude));
    url.searchParams.set("lon", String(longitude));
    url.searchParams.set("format", "jsonv2");
    url.searchParams.set("zoom", "10");

    const res = await fetchWithTimeout(url.toString(), {}, 4000);
    if (!res.ok) return null;
    const data = (await res.json()) as {
      name?: string;
      address?: {
        city?: string;
        town?: string;
        municipality?: string;
        county?: string;
        state?: string;
        country?: string;
      };
    };
    const addr = data.address;
    const cityName =
      addr?.city ||
      addr?.town ||
      addr?.municipality ||
      addr?.county ||
      addr?.state ||
      data.name;
    if (!cityName) return null;
    return { name: cityName, country: addr?.country };
  } catch {
    return null;
  }
}

export interface RawOsrmStep {
  mode?: string;
  name?: string;
  distance: number;
  duration: number;
  geometry?: {
    type: "LineString";
    coordinates: [number, number][];
  };
}

export interface RawOsrmLeg {
  distance: number;
  duration: number;
  steps?: RawOsrmStep[];
}

export interface RawOsrmRoute {
  distance: number;
  duration: number;
  hasFerry?: boolean;
  legs?: RawOsrmLeg[];
  geometry: {
    type: "LineString";
    coordinates: [number, number][];
  };
}

/**
 * Iterative Douglas-Peucker polyline simplification:
 * Keeps EVERY sharp bend, coastal curve, island road, and ferry channel razor-sharp
 * while reducing redundant straight-line vertices (NO straight-line cutting across headlands!).
 */
export function simplifyDouglasPeucker(
  coords: [number, number][],
  toleranceDeg: number,
  maxPoints: number
): [number, number][] {
  if (coords.length <= 2) return coords;

  const keep = new Uint8Array(coords.length);
  keep[0] = 1;
  keep[coords.length - 1] = 1;

  const stack: Array<[number, number]> = [[0, coords.length - 1]];
  const tolSq = toleranceDeg * toleranceDeg;

  while (stack.length > 0) {
    const [start, end] = stack.pop()!;
    const [ax, ay] = coords[start];
    const [bx, by] = coords[end];
    const dx = bx - ax;
    const dy = by - ay;
    const lenSq = dx * dx + dy * dy;

    let maxDistSq = -1;
    let index = -1;

    for (let i = start + 1; i < end; i++) {
      const [px, py] = coords[i];
      let distSq: number;
      if (lenSq === 0) {
        distSq = (px - ax) * (px - ax) + (py - ay) * (py - ay);
      } else {
        const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
        const projX = ax + t * dx;
        const projY = ay + t * dy;
        distSq = (px - projX) * (px - projX) + (py - projY) * (py - projY);
      }
      if (distSq > maxDistSq) {
        maxDistSq = distSq;
        index = i;
      }
    }

    if (maxDistSq > tolSq && index !== -1) {
      keep[index] = 1;
      stack.push([start, index], [index, end]);
    }
  }

  let out: [number, number][] = [];
  for (let i = 0; i < coords.length; i++) {
    if (keep[i]) out.push(coords[i]);
  }

  if (out.length > maxPoints) {
    const step = (out.length - 1) / (maxPoints - 1);
    const trimmed: [number, number][] = [];
    for (let i = 0; i < maxPoints - 1; i++) {
      trimmed.push(out[Math.round(i * step)]);
    }
    trimmed.push(out[out.length - 1]);
    out = trimmed;
  }

  return out;
}

interface RawValhallaManeuver {
  length?: number; // km
  time?: number; // seconds
  ferry?: boolean;
  street_names?: string[];
  begin_shape_index?: number;
  end_shape_index?: number;
}

interface RawValhallaLeg {
  shape?: string;
  summary?: { length?: number; time?: number };
  maneuvers?: RawValhallaManeuver[];
}

interface RawValhallaTrip {
  summary?: { length?: number; time?: number; has_ferry?: boolean };
  legs?: RawValhallaLeg[];
}

function decodeValhallaPolyline6(encoded: string): [number, number][] {
  const coords: [number, number][] = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  const len = encoded.length;

  while (index < len) {
    let shift = 0;
    let result = 0;
    let byte: number;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20 && index <= len);
    const dLat = result & 1 ? ~(result >> 1) : result >> 1;
    lat += dLat;

    shift = 0;
    result = 0;
    do {
      byte = encoded.charCodeAt(index++) - 63;
      result |= (byte & 0x1f) << shift;
      shift += 5;
    } while (byte >= 0x20 && index <= len);
    const dLng = result & 1 ? ~(result >> 1) : result >> 1;
    lng += dLng;

    coords.push([lng * 1e-6, lat * 1e-6]);
  }
  return coords;
}

function convertValhallaTripToOsrmRoute(
  trip: RawValhallaTrip | undefined,
  includeSteps: boolean
): RawOsrmRoute | null {
  if (!trip?.legs || trip.legs.length === 0) return null;

  const fullCoords: [number, number][] = [];
  const osrmLegs: RawOsrmLeg[] = [];
  let totalDistM = 0;
  let totalDurS = 0;
  let hasFerry = Boolean(trip.summary?.has_ferry);

  for (let i = 0; i < trip.legs.length; i++) {
    const leg = trip.legs[i];
    if (!leg.shape) continue;
    const legCoords = decodeValhallaPolyline6(leg.shape);
    if (legCoords.length < 2) continue;

    if (fullCoords.length === 0) fullCoords.push(...legCoords);
    else fullCoords.push(...legCoords.slice(1));

    const legDistM = Math.max(0, (leg.summary?.length ?? 0) * 1000);
    const legDurS = Math.max(0, leg.summary?.time ?? 0);
    totalDistM += legDistM;
    totalDurS += legDurS;

    if (leg.maneuvers?.some((m) => Boolean(m.ferry))) {
      hasFerry = true;
    }

    const steps: RawOsrmStep[] = [];
    if (includeSteps && leg.maneuvers && leg.maneuvers.length > 0) {
      for (const m of leg.maneuvers) {
        const bIdx = m.begin_shape_index ?? 0;
        const eIdx = m.end_shape_index ?? 0;
        if (eIdx <= bIdx) continue;
        const slice = legCoords.slice(bIdx, eIdx + 1);
        if (slice.length < 2) continue;
        steps.push({
          mode: m.ferry ? "ferry" : "driving",
          name: m.street_names?.[0] ?? "",
          distance: Math.max(0, (m.length ?? 0) * 1000),
          duration: Math.max(0, m.time ?? 0),
          geometry: { type: "LineString", coordinates: slice },
        });
      }
    }

    if (steps.length === 0) {
      steps.push({
        mode: "driving",
        distance: legDistM,
        duration: legDurS,
        geometry: { type: "LineString", coordinates: legCoords },
      });
    }

    osrmLegs.push({
      distance: legDistM,
      duration: legDurS,
      steps,
    });
  }

  if (fullCoords.length < 2) return null;

  return {
    distance: (trip.summary?.length ?? totalDistM / 1000) * 1000,
    duration: trip.summary?.time ?? totalDurS,
    hasFerry,
    legs: osrmLegs,
    geometry: {
      type: "LineString",
      coordinates: fullCoords,
    },
  };
}

// Polite per-host concurrency semaphores so public OSRM / Valhalla servers NEVER hit 429 burst
// rate-limits (which previously poisoned cooldowns and turned half the route into straight lines!).
function createHostSemaphore(maxConcurrent: number, minGapMs: number) {
  let active = 0;
  let lastStart = 0;
  const queue: Array<() => void> = [];

  return async function withSlot<T>(fn: () => Promise<T>): Promise<T> {
    if (active >= maxConcurrent) {
      await new Promise<void>((resolve) => queue.push(resolve));
    }
    active += 1;
    try {
      const waitMs = lastStart + minGapMs - Date.now();
      if (waitMs > 0) {
        await new Promise((r) => setTimeout(r, waitMs));
      }
      lastStart = Date.now();
      return await fn();
    } finally {
      active -= 1;
      const next = queue.shift();
      if (next) next();
    }
  };
}

const withDriveOsrmSlot = createHostSemaphore(3, 90);
const withFootOsrmSlot = createHostSemaphore(2, 120);
const withValhallaSlot = createHostSemaphore(3, 140);
// BRouter enforces a strict 1-concurrent-thread-per-IP watchdog (sending 2+ parallel requests
// causes "operation killed by thread-priority-watchdog after 1 seconds"!), so keep concurrency = 1!
const withBrouterSlot = createHostSemaphore(1, 80);

let footOsrmSlowUntil = 0;
let driveOsrmDownUntil = 0;
let valhallaDownUntil = 0;
let brouterBlockedUntil = 0;

const osrmProfileCache = new Map<
  string,
  { expiresAt: number; routes: RawOsrmRoute[] }
>();
const inflightOsrmProfiles = new Map<string, Promise<RawOsrmRoute[]>>();
const OSRM_CACHE_TTL_MS = 30 * 60_000;
const OSRM_CACHE_MAX = 450;

async function queryValhallaProfile(
  points: { latitude: number; longitude: number }[],
  profile: "foot" | "bike" | "driving",
  alternatives: boolean,
  includeSteps: boolean,
  timeoutMs: number
): Promise<RawOsrmRoute[]> {
  if (points.length < 2 || points.length > 20) return [];

  const costing =
    profile === "foot"
      ? "pedestrian"
      : profile === "bike"
      ? "bicycle"
      : "auto";

  // Strictly forbid maritime ferries for walking & cycling trails!
  const costingOptions =
    profile === "foot"
      ? { pedestrian: { use_ferry: 0 } }
      : profile === "bike"
      ? { bicycle: { use_ferry: 0 } }
      : undefined;

  const payload = JSON.stringify({
    locations: points.map((p) => ({
      lon: p.longitude,
      lat: p.latitude,
    })),
    costing,
    ...(costingOptions ? { costing_options: costingOptions } : {}),
    ...(alternatives && points.length === 2 ? { alternates: 2 } : {}),
    directions_options: { units: "kilometers" },
  });

  for (let attempt = 0; attempt < 2; attempt++) {
    const outcome = await withValhallaSlot(async () => {
      try {
        const res = await fetchWithTimeout(
          "https://valhalla1.openstreetmap.de/route",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: payload,
          },
          Math.min(timeoutMs, 5500)
        );

        if (res.status === 429 || res.status === 503) {
          return "retry" as const;
        }
        if (!res.ok) return [] as RawOsrmRoute[];

        const data = (await res.json()) as {
          trip?: RawValhallaTrip;
          alternates?: Array<{ trip?: RawValhallaTrip }>;
        };

        const out: RawOsrmRoute[] = [];
        const main = convertValhallaTripToOsrmRoute(data.trip, includeSteps);
        if (main && (profile === "driving" || !main.hasFerry)) out.push(main);

        for (const alt of data.alternates ?? []) {
          const converted = convertValhallaTripToOsrmRoute(
            alt.trip,
            includeSteps
          );
          if (converted && (profile === "driving" || !converted.hasFerry)) {
            out.push(converted);
          }
        }
        return out;
      } catch {
        return "timeout" as const;
      }
    });

    if (outcome === "retry" && attempt === 0) {
      await new Promise((r) => setTimeout(r, 300));
      continue;
    }
    if (outcome === "retry" || outcome === "timeout") {
      return [];
    }
    return outcome;
  }
  return [];
}

/**
 * Independent Tier-3 Router: BRouter (brouter.de — completely separate infrastructure from FOSSGIS!).
 * Responds in ~250ms for pedestrian/bike streets and ~1.5s for long highways, preventing straight-line
 * fallbacks and 2-minute hangs whenever OSRM & Valhalla (both hosted by FOSSGIS) rate-limit/timeout!
 */
async function queryBrouterProfile(
  points: { latitude: number; longitude: number }[],
  profile: "foot" | "bike" | "driving",
  alternatives: boolean,
  includeSteps: boolean,
  timeoutMs: number
): Promise<RawOsrmRoute[]> {
  if (points.length < 2 || Date.now() < brouterBlockedUntil) return [];
  const brouterProfile =
    profile === "foot"
      ? "shortest"
      : profile === "bike"
      ? "fastbike"
      : "car-fast";
  const lonlats = points
    .map((p) => `${p.longitude.toFixed(5)},${p.latitude.toFixed(5)}`)
    .join("|");

  const fetchOneAlt = async (altIdx: number): Promise<RawOsrmRoute | null> => {
    // BRouter expects raw unencoded commas & pipes in lonlats (strict numeric coordinates only!)
    const url = `https://brouter.de/brouter?lonlats=${lonlats}&profile=${brouterProfile}&alternativeidx=${altIdx}&format=geojson`;
    const isLocalUrban = profile === "foot" || profile === "bike";
    const maxAttempts = isLocalUrban ? 1 : 2;
    const effectiveTimeout = isLocalUrban ? Math.min(timeoutMs, 4200) : Math.max(timeoutMs, 10000);
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const res = await withBrouterSlot(() =>
          fetchWithTimeout(
            url,
            { headers: { "User-Agent": "TrailsTravelGuide/1.0" } },
            effectiveTimeout
          )
        );
        if (!res.ok) {
          if (res.status === 403 || res.status === 429) {
            brouterBlockedUntil = Date.now() + 60_000;
            return null;
          }
          if (attempt === 0) {
            await new Promise((r) => setTimeout(r, 450));
            continue;
          }
          return null;
        }
        const data = (await res.json()) as {
          features?: Array<{
            properties?: {
              "track-length"?: string | number;
              "total-time"?: string | number;
              messages?: string[][];
            };
            geometry?: { type?: string; coordinates?: number[][] };
          }>;
        };
        const feat = data.features?.[0];
        const rawCoords = feat?.geometry?.coordinates;
        if (!rawCoords || rawCoords.length < 2) return null;

        const coords: [number, number][] = rawCoords.map((c) => [c[0], c[1]]);
        const totalDist = Number(feat?.properties?.["track-length"] ?? 0) || 1;
        const rawTime = Number(feat?.properties?.["total-time"] ?? 0);
        const defaultSpeedMps =
          profile === "foot" ? 1.35 : profile === "bike" ? 4.4 : 22.5;
        const totalDur =
          rawTime > 0 ? rawTime : Math.max(30, totalDist / defaultSpeedMps);

        const msgs = feat?.properties?.messages ?? [];
        const hasFerry = msgs.some(
          (row) => Array.isArray(row) && typeof row[9] === "string" && row[9].includes("ferry")
        );
        if (hasFerry && (profile === "foot" || profile === "bike")) {
          return null;
        }

        const splitIndices: number[] = [0];
        let searchStart = 1;
        for (let w = 1; w < points.length - 1; w++) {
          const wp = points[w];
          let bestIdx = searchStart;
          let bestD = Infinity;
          for (let i = searchStart; i < coords.length - 1; i++) {
            const d = fastDistKm(coords[i][1], coords[i][0], wp.latitude, wp.longitude);
            if (d < bestD) {
              bestD = d;
              bestIdx = i;
            }
          }
          splitIndices.push(bestIdx);
          searchStart = Math.min(coords.length - 2, bestIdx + 1);
        }
        splitIndices.push(coords.length - 1);

        const legSlices: [number, number][][] = [];
        const legLensKm: number[] = [];
        let sumLenKm = 0;
        for (let l = 0; l < splitIndices.length - 1; l++) {
          const s = splitIndices[l];
          const e = Math.max(s + 1, splitIndices[l + 1]);
          const slice = coords.slice(s, e + 1);
          let lKm = 0;
          for (let i = 0; i < slice.length - 1; i++) {
            lKm += fastDistKm(slice[i][1], slice[i][0], slice[i + 1][1], slice[i + 1][0]);
          }
          legSlices.push(slice);
          legLensKm.push(lKm);
          sumLenKm += lKm;
        }

        const modeStr =
          profile === "foot" ? "walking" : profile === "bike" ? "cycling" : "driving";
        const osrmLegs: RawOsrmLeg[] = legSlices.map((slice, idx) => {
          const frac = sumLenKm > 0 ? legLensKm[idx] / sumLenKm : 1 / legSlices.length;
          const legDist = Math.max(10, totalDist * frac);
          const legDur = Math.max(5, totalDur * frac);
          const steps: RawOsrmStep[] | undefined = includeSteps
            ? [
                {
                  distance: legDist,
                  duration: legDur,
                  mode: modeStr,
                  name: "",
                  geometry: { type: "LineString", coordinates: slice },
                },
              ]
            : undefined;
          return { distance: legDist, duration: legDur, steps };
        });

        return {
          distance: totalDist,
          duration: totalDur,
          legs: osrmLegs,
          geometry: { type: "LineString", coordinates: coords },
          hasFerry,
        };
      } catch {
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 450));
          continue;
        }
        return null;
      }
    }
    return null;
  };

  if (alternatives && points.length === 2) {
    // Strictly sequential on BRouter (concurrency=1 avoids its per-IP watchdog kill!)
    const r0 = await fetchOneAlt(0);
    const out: RawOsrmRoute[] = [];
    if (r0) out.push(r0);
    // Only fetch alternativeidx=1 for moderate legs (< 450 km) so it completes fast
    const directKm = fastDistKm(
      points[0].latitude,
      points[0].longitude,
      points[1].latitude,
      points[1].longitude
    );
    if (directKm < 450) {
      const r1 = await fetchOneAlt(1);
      if (r1 && (!r0 || Math.abs(r1.distance - r0.distance) > 500)) out.push(r1);
    }
    return out;
  }

  const primary = await fetchOneAlt(0);
  if (primary) return [primary];

  // For long 2-point driving legs (> 280 km) where BRouter single-shot timed out,
  // retry once split through the midpoint so it returns real highway geometry instead of a straight line!
  if (profile === "driving" && points.length === 2) {
    const directKm = fastDistKm(
      points[0].latitude,
      points[0].longitude,
      points[1].latitude,
      points[1].longitude
    );
    if (directKm > 280) {
      const midPt = {
        latitude: (points[0].latitude + points[1].latitude) / 2,
        longitude: (points[0].longitude + points[1].longitude) / 2,
      };
      const splitRes = await queryBrouterProfile(
        [points[0], midPt, points[1]],
        "driving",
        false,
        includeSteps,
        timeoutMs
      );
      if (splitRes[0]) return splitRes;
    }
  }
  return [];
}

export async function queryOsrmProfile(
  points: { latitude: number; longitude: number }[],
  profile: "foot" | "bike" | "driving",
  alternatives = false,
  includeSteps = false,
  timeoutMs = 5500
): Promise<RawOsrmRoute[]> {
  if (points.length < 2) return [];
  const cacheSig = `${profile}:${alternatives ? 1 : 0}:${includeSteps ? 1 : 0}:${points
    .map((p) => `${p.latitude.toFixed(4)},${p.longitude.toFixed(4)}`)
    .join(";")}`;

  const cached = osrmProfileCache.get(cacheSig);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.routes;
  }

  const inflight = inflightOsrmProfiles.get(cacheSig);
  if (inflight) {
    return inflight;
  }

  const coordStr = points.map((p) => `${p.longitude},${p.latitude}`).join(";");
  const baseUrl =
    profile === "foot"
      ? `https://routing.openstreetmap.de/routed-foot/route/v1/foot/${coordStr}`
      : profile === "bike"
        ? `https://routing.openstreetmap.de/routed-bike/route/v1/bike/${coordStr}`
        : `https://router.project-osrm.org/route/v1/driving/${coordStr}`;

  const osrmUrl = `${baseUrl}?overview=full&geometries=geojson&steps=${
    includeSteps ? "true" : "false"
  }${alternatives && points.length === 2 ? "&alternatives=3" : ""}`;

  const isDeHost = profile === "foot" || profile === "bike";

  const tryOsrm = async (): Promise<RawOsrmRoute[]> => {
    if (isDeHost && Date.now() < footOsrmSlowUntil) {
      throw new Error("foot_osrm_cooldown");
    }
    const maxAttempts = isDeHost ? 1 : 2;
    const reqTimeout = isDeHost
      ? Math.min(timeoutMs, 3000)
      : Math.min(timeoutMs, points.length > 4 ? 5000 : 3800);
    const slotRunner = isDeHost ? withFootOsrmSlot : withDriveOsrmSlot;

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const res = await slotRunner(() => fetchWithTimeout(osrmUrl, {}, reqTimeout));
        if (res.status === 429 || res.status === 503) {
          if (attempt + 1 < maxAttempts) {
            await new Promise((r) => setTimeout(r, 400 * (attempt + 1)));
            continue;
          }
          if (isDeHost) footOsrmSlowUntil = Date.now() + 25_000;
          throw new Error("osrm_rate_limit");
        }
        if (!res.ok) throw new Error("osrm_http");
        const data = (await res.json()) as { routes?: RawOsrmRoute[] };
        const valid = (data.routes ?? []).filter((r) => {
          if (r.geometry?.type !== "LineString" || r.geometry.coordinates.length <= 1) {
            return false;
          }
          // Reject ferry segments for pure walking / cycling city trails
          if (profile === "foot" || profile === "bike") {
            const usesFerry = (r.legs ?? []).some((leg) =>
              (leg.steps ?? []).some((s) => s.mode === "ferry")
            );
            if (usesFerry) return false;
          }
          return true;
        });
        if (valid.length === 0) throw new Error("osrm_empty");
        return valid;
      } catch (err) {
        if (attempt + 1 < maxAttempts) {
          await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
          continue;
        }
        if (isDeHost && points.length <= 4) {
          footOsrmSlowUntil = Date.now() + 20_000;
        }
        throw err;
      }
    }
    throw new Error("osrm_failed");
  };

  const tryValhalla = async (): Promise<RawOsrmRoute[]> => {
    if (Date.now() < valhallaDownUntil) throw new Error("valhalla_cooldown");
    const vRes = await queryValhallaProfile(
      points,
      profile,
      alternatives,
      includeSteps,
      isDeHost ? Math.min(timeoutMs, 3200) : Math.min(timeoutMs, 5500)
    );
    if (vRes.length === 0) {
      valhallaDownUntil = Date.now() + 45_000;
      throw new Error("valhalla_empty");
    }
    return vRes;
  };

  const task = (async (): Promise<RawOsrmRoute[]> => {
    let result: RawOsrmRoute[] = [];
    // NEVER let a foot/bike failure on openstreetmap.de poison router.project-osrm.org (driving)!
    const skipOsrm = isDeHost
      ? Date.now() < footOsrmSlowUntil
      : Date.now() < driveOsrmDownUntil;

    if (!skipOsrm) {
      // 1) Try ultra-fast OSRM first (~300-900ms on router.project-osrm.org)
      try {
        result = await tryOsrm();
      } catch {
        if (!isDeHost && points.length <= 4) {
          driveOsrmDownUntil = Date.now() + 25_000;
        }
        result = [];
      }
    }

    // 2) Fallback to Valhalla (if not in cooldown)
    if (result.length === 0) {
      try {
        result = await tryValhalla();
      } catch {
        result = [];
      }
    }

    // 3) Independent Tier-3 Fallback: BRouter
    if (result.length === 0) {
      result = await queryBrouterProfile(
        points,
        profile,
        alternatives,
        includeSteps,
        Math.max(timeoutMs, 8000)
      );
    }

    if (result.length > 0) {
      if (osrmProfileCache.size >= OSRM_CACHE_MAX) {
        const oldest = osrmProfileCache.keys().next().value;
        if (oldest !== undefined) osrmProfileCache.delete(oldest);
      }
      osrmProfileCache.set(cacheSig, {
        expiresAt: Date.now() + OSRM_CACHE_TTL_MS,
        routes: result,
      });
    }
    return result;
  })();

  inflightOsrmProfiles.set(cacheSig, task);
  try {
    return await task;
  } finally {
    inflightOsrmProfiles.delete(cacheSig);
  }
}

/**
 * Fetches REAL street/footpath/bike-lane geometry for any number of stops (up to 80 stops).
 */
export async function fetchChainedCityRoute(
  stops: { latitude: number; longitude: number }[],
  profile: "foot" | "bike" | "driving"
): Promise<{
  coordinates: [number, number][];
  distanceKm: number;
  durationMinutes: number;
} | null> {
  if (stops.length < 2) return null;

  const chunkSize = profile === "foot" || profile === "bike" ? 10 : 16;
  const chunks: { latitude: number; longitude: number }[][] = [];
  for (let i = 0; i < stops.length - 1; i += chunkSize - 1) {
    const slice = stops.slice(i, Math.min(stops.length, i + chunkSize));
    if (slice.length >= 2) chunks.push(slice);
  }

  // NEVER fall back from walking/cycling to motorway driving (which crosses car tunnels/bridges)!
  const fallbackOrder: Array<"foot" | "bike" | "driving"> =
    profile === "foot"
      ? ["foot"]
      : profile === "bike"
        ? ["bike", "foot"]
        : ["driving", "bike", "foot"];

  const needSteps = profile === "foot" || profile === "bike";

  const stitched: [number, number][] = [];
  let totalDist = 0;
  let totalDur = 0;

  for (const chunk of chunks) {
    let chunkStraightM = 0;
    for (let i = 0; i < chunk.length - 1; i++) {
      chunkStraightM +=
        haversineKm(
          chunk[i].latitude,
          chunk[i].longitude,
          chunk[i + 1].latitude,
          chunk[i + 1].longitude
        ) * 1000;
    }

    let resolved: RawOsrmRoute | null = null;
    for (const prof of fallbackOrder) {
      const res = await queryOsrmProfile(chunk, prof, false, needSteps);
      if (res[0]) {
        // Guard against impossible pedestrian/bike bridge-detour loops (e.g. >3.4x straight-line across water!)
        if (
          profile === "foot" &&
          chunkStraightM > 500 &&
          res[0].distance > Math.max(5200, chunkStraightM * 3.4)
        ) {
          resolved = null;
        } else {
          resolved = res[0];
        }
        break;
      }
    }

    if (resolved) {
      totalDist += resolved.distance;
      totalDur += resolved.duration;
      const coords = resolved.geometry.coordinates;
      if (stitched.length > 0 && coords.length > 0) {
        stitched.push(...coords.slice(1));
      } else {
        stitched.push(...coords);
      }
      continue;
    }

    for (let i = 0; i < chunk.length - 1; i++) {
      const pair = [chunk[i], chunk[i + 1]];
      const pairStraightM =
        haversineKm(
          pair[0].latitude,
          pair[0].longitude,
          pair[1].latitude,
          pair[1].longitude
        ) * 1000;
      let pairRoute: RawOsrmRoute | null = null;
      for (const prof of fallbackOrder) {
        const res = await queryOsrmProfile(pair, prof, false, needSteps);
        if (res[0]) {
          if (
            profile === "foot" &&
            pairStraightM > 200 &&
            res[0].distance > Math.max(3500, pairStraightM * 3.6)
          ) {
            pairRoute = null;
          } else {
            pairRoute = res[0];
          }
          break;
        }
      }
      if (pairRoute) {
        totalDist += pairRoute.distance;
        totalDur += pairRoute.duration;
        const c = pairRoute.geometry.coordinates;
        stitched.push(...(stitched.length > 0 ? c.slice(1) : c));
      } else if (profile === "driving") {
        const a = pair[0];
        const b = pair[1];
        totalDist += pairStraightM * 1.15;
        stitched.push([a.longitude, a.latitude], [b.longitude, b.latitude]);
      }
    }
  }

  if (stitched.length < 2) return null;

  return {
    coordinates: simplifyDouglasPeucker(stitched, 0.00012, 1200),
    distanceKm: Math.round((totalDist / 1000) * 10) / 10,
    durationMinutes: Math.max(2, Math.round(totalDur / 60)),
  };
}

/**
 * Extracts REAL multimodal segments (`drive` vs `ferry`) directly from OSRM `legs[].steps[]`!
 * Every sea crossing (Dublin-Holyhead, Uig-Tarbert, Cairnryan-Larne, Dover-Calais, etc.)
 * is separated into its OWN cyan dashed `ferry` segment with exact name, km, and minutes!
 */
export function extractRealMultimodalSegments(
  route: RawOsrmRoute,
  originName: string,
  destinationName: string,
  locale: Locale,
  routePrefix: string
): RouteSegment[] {
  const totalDistKm = route.distance / 1000;
  // Preserve highway interchanges, ferry ramps & coastal bends cleanly (previous 0.0007 ~80m crushed
  // Villa San Giovanni's A2 roundabout ramps into spiky X-knots!).
  const tol = totalDistKm > 2200 ? 0.00055 : totalDistKm > 800 ? 0.00022 : 0.00014;

  const rawSteps: RawOsrmStep[] = [];
  for (const leg of route.legs ?? []) {
    for (const step of leg.steps ?? []) {
      if (step.geometry?.coordinates && step.geometry.coordinates.length >= 2) {
        rawSteps.push(step);
      }
    }
  }

  if (rawSteps.length === 0) {
    const coords = simplifyDouglasPeucker(route.geometry.coordinates, tol, 2200);
    const distKm = Math.round((route.distance / 1000) * 10) / 10;
    const durMin = Math.max(1, Math.round(route.duration / 60));
    return [
      {
        id: `${routePrefix}-drive-0`,
        mode: "drive",
        fromLabel: originName,
        toLabel: destinationName,
        distanceKm: distKm,
        durationMinutes: durMin,
        speedKmh: Math.max(30, Math.round(distKm / Math.max(0.15, durMin / 60))),
        geometry: { type: "LineString", coordinates: coords },
      },
    ];
  }

  interface GroupedSpan {
    mode: "drive" | "ferry";
    ferryNames: string[];
    distanceM: number;
    durationS: number;
    coords: [number, number][];
  }

  const groups: GroupedSpan[] = [];
  for (const st of rawSteps) {
    const mode: "drive" | "ferry" = st.mode === "ferry" ? "ferry" : "drive";
    const stepCoords = st.geometry!.coordinates;
    const prev = groups[groups.length - 1];

    if (prev && prev.mode === mode) {
      prev.distanceM += st.distance;
      prev.durationS += st.duration;
      if (mode === "ferry" && st.name?.trim()) {
        const clean = st.name.trim();
        if (!prev.ferryNames.includes(clean)) prev.ferryNames.push(clean);
      }
      prev.coords.push(...stepCoords.slice(1));
    } else {
      groups.push({
        mode,
        ferryNames: mode === "ferry" && st.name?.trim() ? [st.name.trim()] : [],
        distanceM: st.distance,
        durationS: st.duration,
        coords: [...stepCoords],
      });
    }
  }

  // Merge tiny <0.4km drive slivers between two adjacent ferries? Keep real terminals clean, drop 0m stubs
  const segments: RouteSegment[] = [];
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    if (g.distanceM < 150 && groups.length > 1) continue;

    const distKm = Math.round((g.distanceM / 1000) * 10) / 10;
    const durMin = Math.max(1, Math.round(g.durationS / 60));
    const speedKmh = Math.max(
      12,
      Math.round(distKm / Math.max(0.08, durMin / 60))
    );

    const simplified = simplifyDouglasPeucker(
      g.coords,
      g.mode === "ferry" ? 0.00018 : tol,
      g.mode === "ferry" ? 320 : 2400
    );

    let fromLabel: string;
    let toLabel: string;
    let boardingStation: string | undefined;
    let alightingStation: string | undefined;

    if (g.mode === "ferry") {
      const ferryTitle =
        g.ferryNames[0] || (locale === "tr" ? "Deniz Geçişi" : "Sea Crossing");
      // OSM ferry route names (e.g. "Messina - Villa San Giovanni") are bidirectional and NOT ordered
      // by travel direction — display the route name honestly without flipping origin/destination!
      fromLabel = ferryTitle;
      toLabel = locale === "tr" ? "Feribot Hattı" : "Ferry Crossing";
      boardingStation = ferryTitle;
    } else {
      const prevFerry = i > 0 && groups[i - 1].mode === "ferry" ? groups[i - 1] : null;
      const nextFerry =
        i < groups.length - 1 && groups[i + 1].mode === "ferry"
          ? groups[i + 1]
          : null;

      const portLabel = locale === "tr" ? "Feribot İskelesi" : "Ferry Terminal";
      const prevFerryTitle = prevFerry?.ferryNames[0];
      const nextFerryTitle = nextFerry?.ferryNames[0];

      fromLabel =
        i === 0
          ? originName
          : prevFerryTitle
            ? `${prevFerryTitle} (${portLabel})`
            : portLabel;

      toLabel =
        i === groups.length - 1
          ? destinationName
          : nextFerryTitle
            ? `${nextFerryTitle} (${portLabel})`
            : portLabel;
    }

    segments.push({
      id: `${routePrefix}-${g.mode}-${i}`,
      mode: g.mode,
      fromLabel,
      toLabel,
      boardingStation,
      alightingStation,
      distanceKm: distKm,
      durationMinutes: durMin,
      speedKmh,
      geometry: { type: "LineString", coordinates: simplified },
    });
  }

  return segments;
}

/**
 * Dead-End / U-Turn Backtrack Detector:
 * Checks whether any intermediate leg enters a dead-end road/island and U-turns
 * back along the exact same corridor (preventing Leswalt & Tiree spikes!).
 */
export function hasDeadEndBacktrack(
  route: RawOsrmRoute,
  minSpurKm = 14
): boolean {
  const legs = route.legs ?? [];
  if (legs.length < 2) return false;

  const flattenLegCoords = (leg: RawOsrmLeg): [number, number][] => {
    const out: [number, number][] = [];
    for (const s of leg.steps ?? []) {
      const c = s.geometry?.coordinates;
      if (!c || c.length === 0) continue;
      if (out.length === 0) out.push(...c);
      else out.push(...c.slice(1));
    }
    return out;
  };

  const walkBackKm = (
    coords: [number, number][],
    targetKm: number,
    fromEnd: boolean
  ): [number, number] | null => {
    let acc = 0;
    if (fromEnd) {
      for (let i = coords.length - 1; i > 0; i--) {
        acc += fastDistKm(coords[i][1], coords[i][0], coords[i - 1][1], coords[i - 1][0]);
        if (acc >= targetKm) return coords[i - 1];
      }
    } else {
      for (let i = 0; i < coords.length - 1; i++) {
        acc += fastDistKm(coords[i][1], coords[i][0], coords[i + 1][1], coords[i + 1][0]);
        if (acc >= targetKm) return coords[i + 1];
      }
    }
    return null;
  };

  // Multi-scale probe distances so short unvisited shapingVia spurs (e.g. 2.5–12 km into Deventer)
  // are caught cleanly while visited real cities still use minSpurKm = 14.
  const probes =
    minSpurKm < 14
      ? [minSpurKm, Math.max(minSpurKm * 2, 5.5), 9.5, 14]
      : [14];

  for (let i = 0; i < legs.length - 1; i++) {
    const c1 = flattenLegCoords(legs[i]);
    const c2 = flattenLegCoords(legs[i + 1]);
    if (c1.length < 3 || c2.length < 3) continue;

    for (const probeKm of probes) {
      const beforePt = walkBackKm(c1, probeKm, true);
      const afterPt = walkBackKm(c2, probeKm, false);
      if (!beforePt || !afterPt) continue;

      const sepKm = fastDistKm(beforePt[1], beforePt[0], afterPt[1], afterPt[0]);
      const thresholdKm = Math.max(0.75, Math.min(1.6, probeKm * 0.2));
      if (sepKm < thresholdKm) {
        return true;
      }
    }
  }

  return false;
}

function uniqueModesOf(segments: RouteSegment[]): SegmentMode[] {
  const out: SegmentMode[] = [];
  for (const s of segments) {
    if (!out.includes(s.mode)) out.push(s.mode);
  }
  return out;
}

function formatModeComboBasis(
  segments: RouteSegment[],
  locale: Locale
): string {
  const driveSegs = segments.filter((s) => s.mode === "drive");
  const ferrySegs = segments.filter((s) => s.mode === "ferry");
  const trainSegs = segments.filter((s) => s.mode === "train");

  const parts: string[] = [];
  if (driveSegs.length > 0) {
    const km = Math.round(driveSegs.reduce((a, s) => a + s.distanceKm, 0));
    const min = driveSegs.reduce((a, s) => a + s.durationMinutes, 0);
    const spd = Math.max(35, Math.round(km / Math.max(0.2, min / 60)));
    parts.push(
      locale === "tr" ? `Araba ${km} km (${spd} km/sa)` : `Drive ${km} km (${spd} km/h)`
    );
  }
  if (trainSegs.length > 0) {
    const km = Math.round(trainSegs.reduce((a, s) => a + s.distanceKm, 0));
    parts.push(locale === "tr" ? `Tren ${km} km (115 km/sa)` : `Rail ${km} km (115 km/h)`);
  }
  if (ferrySegs.length > 0) {
    const km = Math.round(ferrySegs.reduce((a, s) => a + s.distanceKm, 0));
    parts.push(
      locale === "tr"
        ? `${ferrySegs.length} Feribot (${km} km)`
        : `${ferrySegs.length} Ferry (${km} km)`
    );
  }
  return parts.join(" + ");
}

function routeMidpoint(coords: [number, number][]): { lat: number; lng: number } {
  const mid = coords[Math.floor(coords.length / 2)];
  return { lng: mid[0], lat: mid[1] };
}

function pickCitiesOnFlank(
  cities: CorridorMajorCity[],
  side: -1 | 1,
  maxCities: number
): CorridorMajorCity[] {
  const onSide = cities.filter((c) =>
    side === -1 ? c.signedLateralKm <= 15 : c.signedLateralKm >= -15
  );
  if (onSide.length === 0) return [];

  // Divide corridor into maxCities longitudinal bands so picked cities progress forward cleanly!
  const chosen: CorridorMajorCity[] = [];
  const bandStep = 0.72 / maxCities;
  for (let b = 0; b < maxCities; b++) {
    const tMin = 0.14 + b * bandStep;
    const tMax = tMin + bandStep;
    const bandCandidates = onSide
      .filter((c) => c.alongT >= tMin && c.alongT <= tMax)
      .sort((a, bItem) => {
        const sA =
          (a.kind === "city" ? 35 : 14) - a.rank * 2.4 - a.absLateralKm * 0.03;
        const sB =
          (bItem.kind === "city" ? 35 : 14) -
          bItem.rank * 2.4 -
          bItem.absLateralKm * 0.03;
        return sB - sA;
      });
    const best = bandCandidates[0];
    if (
      best &&
      !chosen.some(
        (x) => fastDistKm(x.latitude, x.longitude, best.latitude, best.longitude) < 65
      )
    ) {
      chosen.push(best);
    }
  }
  return chosen.sort((a, b) => a.alongT - b.alongT);
}

/**
 * REAL MULTIMODAL INTERCITY ROUTE ENGINE:
 * 1) Uses OSRM `steps=true` to split EVERY real road vs sea ferry leg accurately!
 * 2) Discovers REAL major corridor cities (e.g. Belfast, Manchester, Glasgow, Edinburgh,
 *    Inverness, Belgrade, Vienna, Paris) so alternative & scenic routes ACTUALLY ENTER
 *    major cities and NEVER hit random rural dead-ends or island U-turns!
 * 3) Builds realistic multimodal routes: Drive(+Ferry), Rail(+Ferry — never trains swimming!),
 *    Hybrid, and Direct Flight (only when >= 320 km).
 */
export async function fetchOsrmMultiStopRoute(
  stops: GeocodedLocation[],
  options: {
    activeRouteIndex?: number;
    corridorStyle?: CorridorStyle;
    resolveWaypoints?: boolean;
    locale?: Locale;
  } = {}
): Promise<RouteSummary | null> {
  if (stops.length < 2) return null;
  const {
    activeRouteIndex,
    corridorStyle = "detailed",
    locale = "tr",
  } = options;

  const origin = stops[0];
  const destination = stops[stops.length - 1];

  const stopsSig = `${stops
    .map((s) => `${s.name.toLowerCase()}@${s.latitude.toFixed(2)},${s.longitude.toFixed(2)}`)
    .join(">")}::${locale}`;

  const selectForStyle = (
    allOptions: RouteOption[]
  ): { list: RouteOption[]; activeIdx: number } => {
    const roadOpts = allOptions.filter((a) => a.travelMode === "drive");
    const nonRoad = allOptions.filter((a) => a.travelMode !== "drive");

    let orderedRoads: RouteOption[];
    if (corridorStyle === "direct") {
      // Direct: Fastest highway first + fastest direct alt
      orderedRoads = [
        ...roadOpts.filter((r) => r.labelKey === "primary" || r.labelKey === "ordered" || r.labelKey === "optimized"),
        ...roadOpts.filter((r) => r.labelKey === "alternative"),
      ];
      if (orderedRoads.length === 0) orderedRoads = roadOpts.slice(0, 2);
    } else if (corridorStyle === "detailed") {
      // Detailed: Multi-city cultural corridors first!
      orderedRoads = [
        ...roadOpts.filter((r) => r.labelKey === "east" || r.labelKey === "west"),
        ...roadOpts.filter((r) => r.labelKey === "scenic"),
        ...roadOpts.filter((r) => r.labelKey === "primary" || r.labelKey === "ordered" || r.labelKey === "optimized"),
      ];
    } else {
      // Grand Tour: Scenic wide multi-city tour FIRST, plus ALL distinct complementary city corridors (e.g. Prague/North + Munich/South)!
      orderedRoads = [
        ...roadOpts.filter((r) => r.labelKey === "scenic"),
        ...roadOpts.filter(
          (r) =>
            r.labelKey === "alternative" ||
            r.labelKey === "east" ||
            r.labelKey === "west"
        ),
        ...roadOpts.filter((r) => r.labelKey === "primary" || r.labelKey === "ordered"),
      ];
    }

    // Deduplicate while preserving priority order
    const seenIds = new Set<string>();
    const list: RouteOption[] = [];
    for (const opt of [...orderedRoads, ...nonRoad]) {
      if (seenIds.has(opt.id)) continue;
      seenIds.add(opt.id);
      list.push(opt);
    }
    if (list.length === 0) list.push(...allOptions);

    const activeIdx =
      activeRouteIndex !== undefined
        ? Math.max(0, Math.min(activeRouteIndex, list.length - 1))
        : 0;

    return { list, activeIdx };
  };

  const cachedAlts = routeAlternativesCache.get(stopsSig);
  if (cachedAlts && Date.now() < cachedAlts.expiresAt && cachedAlts.alternatives.length > 0) {
    const { list, activeIdx } = selectForStyle(cachedAlts.alternatives);
    const activeRoute = list[activeIdx];
    return {
      origin: {
        name: origin.name,
        latitude: origin.latitude,
        longitude: origin.longitude,
      },
      destination: {
        name: destination.name,
        latitude: destination.latitude,
        longitude: destination.longitude,
      },
      mandatoryStops: stops.map((s) => ({
        name: s.name,
        latitude: s.latitude,
        longitude: s.longitude,
      })),
      distanceKm: activeRoute.distanceKm,
      durationMinutes: activeRoute.durationMinutes,
      speedBasis: activeRoute.speedBasis,
      geometry: activeRoute.geometry,
      segments: activeRoute.segments,
      waypoints: activeRoute.waypoints,
      alternatives: list,
      activeRouteIndex: activeIdx,
      corridorStyle,
    };
  }

  const straightKm = haversineKm(
    origin.latitude,
    origin.longitude,
    destination.latitude,
    destination.longitude
  );

  interface RawCandidate {
    route: RawOsrmRoute;
    labelKey: RouteOption["labelKey"];
    viaCities: { name: string; latitude: number; longitude: number }[];
    orderedStops?: GeocodedLocation[];
  }

  const candidates: RawCandidate[] = [];
  let majorCities: CorridorMajorCity[] = [];

  if (stops.length === 2) {
    // 1) Fetch primary OSRM route first (with steps=true!)
    const primaryRoutes = await queryOsrmProfile(
      [origin, destination],
      "driving",
      true,
      true
    );
    if (primaryRoutes.length === 0) return null;

    // 2) Discover REAL major cities along the ACTUAL primary road corridor (~120ms!)
    //    (e.g., Manchester, Liverpool, Glasgow, Edinburgh, Inverness for Dublin->Stornoway!)
    majorCities =
      straightKm >= 80
        ? await discoverMajorCorridorCities({
          origin,
          destination,
          routeCoords: primaryRoutes[0].geometry.coordinates,
          locale,
        })
        : [];

    primaryRoutes.forEach((r, idx) => {
      const passedCities = majorCities
        .filter(
          (c) =>
            pointToRouteMetrics(c.latitude, c.longitude, r.geometry.coordinates)
              .distanceKm <= 28
        )
        .sort((a, b) => a.alongT - b.alongT)
        .slice(0, 3);

      candidates.push({
        route: r,
        labelKey: idx === 0 ? "primary" : "alternative",
        viaCities: passedCities,
      });
    });

    // 3) Build REAL major-city corridors:
    //    - "City Hopping" (top 2 major cities closest to the road, e.g. Manchester · Glasgow)
    //    - "Scenic East/Alt" (top 2 major cities slightly off the direct line, e.g. Manchester · Edinburgh)
    //    - "Grand City Tour" (top 3 major cities spanning early, mid & late corridor, e.g. Manchester · Edinburgh · Inverness!)
    if (straightKm >= 90 && majorCities.length > 0) {
      // 3) Build REAL City-Entering Corridors (ACTUALLY ENTERING cities like Antwerp, Utrecht, Munich, Salzburg, Linz, Manchester, Edinburgh!)
      const pickBandCities = (
        pool: CorridorMajorCity[],
        count: number,
        preferOffset: boolean
      ): CorridorMajorCity[] => {
        const picked: CorridorMajorCity[] = [];
        const width = 0.84 / count;
        for (let b = 0; b < count; b++) {
          const tMin = 0.08 + b * width;
          const tMax = tMin + width;
          const ranked = pool
            .filter((c) => c.alongT >= tMin && c.alongT <= tMax)
            .sort((a, bItem) => {
              const sA =
                (a.kind === "city" ? 48 : 14) -
                a.rank * 3.2 +
                (preferOffset ? Math.min(26, a.absLateralKm * 0.24) : -a.absLateralKm * 0.16);
              const sB =
                (bItem.kind === "city" ? 48 : 14) -
                bItem.rank * 3.2 +
                (preferOffset
                  ? Math.min(26, bItem.absLateralKm * 0.24)
                  : -bItem.absLateralKm * 0.16);
              return sB - sA;
            });
          const best = ranked[0];
          if (
            best &&
            !picked.some(
              (x) =>
                fastDistKm(x.latitude, x.longitude, best.latitude, best.longitude) < 50
            )
          ) {
            picked.push(best);
          }
        }
        return picked.sort((a, b) => a.alongT - b.alongT);
      };

      // Route A ("west" / City-Hopping along direct corridor): enters 3-5 REAL major cities right along the corridor
      // (so Antwerp, Utrecht, Frankfurt, Cologne, Linz, etc. are ACTUALLY ENTERED instead of bypassed on ring roads!)
      const cityHopCount = Math.max(2, Math.min(5, Math.round(straightKm / 260) + 1));
      const cityHopA = pickBandCities(
        majorCities.filter((c) => c.absLateralKm <= 75),
        cityHopCount,
        false
      );

      // Route B ("east" / Cultural Alternative Corridor): enters 3-5 iconic cities on the complementary flank
      // (e.g., Salzburg · Munich · Stuttgart · Brussels · Antwerp!)
      const usedA = new Set(cityHopA.map((c) => c.name.toLowerCase()));
      const altPool = majorCities.filter(
        (c) => !usedA.has(c.name.toLowerCase()) || c.rank <= 6
      );
      const cityHopB = pickBandCities(
        altPool.filter((c) => c.absLateralKm >= 15 && c.absLateralKm <= 210),
        Math.max(2, Math.min(5, Math.round(straightKm / 260) + 1)),
        true
      );

      // Route C ("scenic" / Grand Multi-City Tour): weaves through 4-6 iconic cities across the ENTIRE trip!
      const grandCount = Math.max(3, Math.min(6, Math.round(straightKm / 220) + 2));
      const grandAll = pickBandCities(
        majorCities.filter((c) => c.absLateralKm <= 260),
        grandCount,
        true
      );

      const flankWest = pickCitiesOnFlank(
        majorCities,
        -1,
        straightKm > 450 ? 2 : 1
      );

      const corridorSpecs: Array<{
        cities: CorridorMajorCity[];
        labelKey: "west" | "east" | "scenic";
      }> = [];

      const sigSet = new Set<string>();
      const pushSpec = (
        cities: CorridorMajorCity[],
        labelKey: "west" | "east" | "scenic"
      ) => {
        if (cities.length === 0) return;
        const sig = cities.map((c) => c.name.toLowerCase()).join("|");
        if (sigSet.has(sig)) return;
        sigSet.add(sig);
        corridorSpecs.push({ cities, labelKey });
      };

      pushSpec(cityHopA, "west");
      pushSpec(cityHopB, "east");
      pushSpec(grandAll, "scenic");
      if (corridorSpecs.length < 3) {
        pushSpec(flankWest, "west");
      }

      const altResults = await Promise.all(
        corridorSpecs.map(async (spec) => {
          const pts = [origin, ...spec.cities, destination];
          const res = await queryOsrmProfile(pts, "driving", false, true);
          return { spec, route: res[0] ?? null };
        })
      );

      for (const { spec, route } of altResults) {
        if (!route) continue;
        if (hasDeadEndBacktrack(route)) continue;
        candidates.push({
          route,
          labelKey: spec.labelKey,
          viaCities: spec.cities,
        });
      }
    }
  } else {
    // Explicit multi-stop user query (e.g. edirne-belgrad-viyana-oslo)
    const orderedRaw = await queryOsrmProfile(stops, "driving", false, true);
    if (orderedRaw.length === 0) return null;

    candidates.push({
      route: orderedRaw[0],
      labelKey: "ordered",
      viaCities: stops.slice(1, -1),
      orderedStops: stops,
    });

    if (stops.length >= 4) {
      const tspStops = optimizeOrderTsp(stops, { fixStart: true, fixEnd: true });
      const origLen = pathLengthKm(stops);
      const tspLen = pathLengthKm(tspStops);
      const orderChanged = tspStops.some((s, idx) => s.name !== stops[idx].name);

      if (orderChanged && tspLen < origLen - 15) {
        const tspRaw = await queryOsrmProfile(tspStops, "driving", false, true);
        if (tspRaw[0]) {
          candidates.unshift({
            route: tspRaw[0],
            labelKey: "optimized",
            viaCities: tspStops.slice(1, -1),
            orderedStops: tspStops,
          });
        }
      }
    }

    // ALSO generate a Scenic Detour option on multi-stop trips (inserting 1 iconic major city on the single longest leg, fast 6s cap!)
    const legPairs = stops
      .slice(0, -1)
      .map((a, idx) => ({
        idx,
        a,
        b: stops[idx + 1],
        dist: haversineKm(a.latitude, a.longitude, stops[idx + 1].latitude, stops[idx + 1].longitude),
      }))
      .filter((p) => p.dist >= 320)
      .sort((x, y) => y.dist - x.dist)
      .slice(0, 1);

    if (legPairs.length > 0) {
      const lp = legPairs[0];
      const found = await discoverMajorCorridorCities({
        origin: lp.a,
        destination: lp.b,
        locale,
      });
      const existing = new Set(stops.map((s) => s.name.toLowerCase()));
      const best = found
        .filter(
          (c) =>
            c.kind === "city" &&
            c.absLateralKm >= 35 &&
            c.absLateralKm <= 280 &&
            !existing.has(c.name.toLowerCase())
        )
        .sort((x, y) => x.rank - y.rank)[0];

      if (best) {
        const expandedStops: GeocodedLocation[] = [];
        for (let i = 0; i < stops.length; i++) {
          expandedStops.push(stops[i]);
          if (i === lp.idx) {
            expandedStops.push({
              name: best.name,
              displayName: best.name,
              latitude: best.latitude,
              longitude: best.longitude,
            });
          }
        }
        const scenicMulti = await queryOsrmProfile(
          expandedStops,
          "driving",
          false,
          true,
          6500
        );
        if (scenicMulti[0] && !hasDeadEndBacktrack(scenicMulti[0])) {
          candidates.push({
            route: scenicMulti[0],
            labelKey: "scenic",
            viaCities: [best],
            orderedStops: expandedStops,
          });
        }
      }
    }
  }

  const primaryDistKm = candidates[0].route.distance / 1000;
  const roadOptions: RouteOption[] = [];

  for (const item of candidates) {
    const distKm = Math.round((item.route.distance / 1000) * 10) / 10;
    const durMin = Math.round(item.route.duration / 60);

    // Allow scenic city tours up to 1.62x primary distance; tighter for regular alts
    const maxRatio = item.labelKey === "scenic" ? 1.62 : 1.48;
    if (
      stops.length === 2 &&
      roadOptions.length > 0 &&
      distKm > primaryDistKm * maxRatio
    ) {
      continue;
    }

    const segments = extractRealMultimodalSegments(
      item.route,
      origin.name,
      destination.name,
      locale,
      `opt-${roadOptions.length}`
    );

    const fullCoords = segments.flatMap((s, idx) =>
      idx === 0 ? s.geometry.coordinates : s.geometry.coordinates.slice(1)
    );
    if (fullCoords.length < 2) continue;

    // Deduplicate nearly identical routes on 2-stop queries
    if (stops.length === 2 && roadOptions.length > 0) {
      const mid = routeMidpoint(fullCoords);
      const tooSimilar = roadOptions.some((existing) => {
        const eMid = routeMidpoint(existing.geometry.coordinates);
        const sep = haversineKm(mid.lat, mid.lng, eMid.lat, eMid.lng);
        const sameVia =
          existing.title &&
          item.viaCities.length > 0 &&
          existing.title === item.viaCities.map((c) => c.name).join(" · ");
        return (
          sameVia ||
          (sep < Math.max(16, straightKm * 0.045) &&
            Math.abs(existing.distanceKm - distKm) <
            Math.max(15, primaryDistKm * 0.035))
        );
      });
      if (tooSimilar) continue;
    }

    const modeCombo = uniqueModesOf(segments);
    const cityChain = item.viaCities
      .map((c) => c.name)
      .slice(0, 4)
      .join(" · ");

    const title =
      stops.length === 2 && roadOptions.length === 0
        ? cityChain
          ? `${locale === "tr" ? "Direkt" : "Direct"} · ${item.viaCities
              .slice(0, 2)
              .map((c) => c.name)
              .join(" · ")}`
          : locale === "tr"
            ? "En Hızlı Hat"
            : "Fastest Direct"
        : cityChain ||
          (locale === "tr" ? "Alternatif Hat" : "Alternative Route");

    const waypoints: RouteWaypoint[] = item.viaCities.map((c, idx) => ({
      name: c.name,
      latitude: c.latitude,
      longitude: c.longitude,
      distanceFromStartKm: Math.round(
        (distKm * (idx + 1)) / Math.max(1, item.viaCities.length + 1)
      ),
    }));

    roadOptions.push({
      id: `route-${roadOptions.length}`,
      labelKey:
        stops.length === 2 && roadOptions.length === 0
          ? "primary"
          : item.labelKey,
      title,
      modeCombo,
      travelMode: "drive",
      viaHint: cityChain || undefined,
      speedBasis: formatModeComboBasis(segments, locale),
      distanceKm: distKm,
      durationMinutes: durMin,
      geometry: { type: "LineString", coordinates: fullCoords },
      segments,
      waypoints,
    });

    if (roadOptions.length >= 4) break;
  }

  if (roadOptions.length === 0) return null;

  // Build SENSIBLE Multimodal Options (Rail+Ferry if sea crossings exist, Hybrid, Flight if >=320km!)
  const baseRoad = roadOptions[0];
  const accepted: RouteOption[] = [...roadOptions];
  const hasRealFerry = baseRoad.segments.some((s) => s.mode === "ferry");

  if (baseRoad.distanceKm >= 120) {
    // 1) REAL STATION-TO-STATION RAIL CORRIDOR (NEVER reuses car highway geometry!)
    //    Connects real city-center rail hubs directly via smooth rail curves while keeping real sea crossings as FERRY!
    const railSegments: RouteSegment[] = [];
    const stationSuffix = locale === "tr" ? "Gar" : "Station";

    for (let idx = 0; idx < baseRoad.segments.length; idx++) {
      const seg = baseRoad.segments[idx];
      if (seg.mode === "ferry") {
        railSegments.push({ ...seg, id: `rail-ferry-${idx}` });
        continue;
      }

      const segCoords = seg.geometry.coordinates;
      const startPt = { latitude: segCoords[0][1], longitude: segCoords[0][0] };
      const endPt = {
        latitude: segCoords[segCoords.length - 1][1],
        longitude: segCoords[segCoords.length - 1][0],
      };

      // Find real major rail hub cities along this land leg so the rail line connects Station -> Station!
      const railHubs = majorCities
        .filter((c) => {
          if (c.kind !== "city" || c.rank > 8) return false;
          const m = pointToRouteMetrics(c.latitude, c.longitude, segCoords);
          return m.distanceKm <= 85 && m.progress > 0.12 && m.progress < 0.88;
        })
        .sort((a, b) => a.alongT - b.alongT);

      // Deduplicate rail hubs so consecutive rail stations are at least 140km apart
      const pickedHubs: Array<{ name: string; latitude: number; longitude: number }> = [
        { name: `${seg.fromLabel} ${stationSuffix}`, ...startPt },
      ];
      for (const h of railHubs) {
        if (pickedHubs.length >= 6) break;
        const last = pickedHubs[pickedHubs.length - 1];
        if (
          fastDistKm(last.latitude, last.longitude, h.latitude, h.longitude) >= 140 &&
          fastDistKm(endPt.latitude, endPt.longitude, h.latitude, h.longitude) >= 110
        ) {
          pickedHubs.push({
            name: `${h.name} ${stationSuffix}`,
            latitude: h.latitude,
            longitude: h.longitude,
          });
        }
      }
      pickedHubs.push({ name: `${seg.toLabel} ${stationSuffix}`, ...endPt });

      for (let hIdx = 0; hIdx < pickedHubs.length - 1; hIdx++) {
        const a = pickedHubs[hIdx];
        const b = pickedHubs[hIdx + 1];
        const railCurve = buildRailTrackCurve(a, b, 24);
        const legKm =
          Math.round(haversineKm(a.latitude, a.longitude, b.latitude, b.longitude) * 1.14 * 10) /
          10;
        const railSpeed = legKm >= 250 ? 135 : 105;
        const legMin = Math.max(12, Math.round((legKm / railSpeed) * 60) + 10);

        railSegments.push({
          id: `rail-track-${idx}-${hIdx}`,
          mode: "train",
          fromLabel: a.name,
          toLabel: b.name,
          boardingStation: a.name,
          alightingStation: b.name,
          distanceKm: legKm,
          durationMinutes: legMin,
          speedKmh: railSpeed,
          geometry: { type: "LineString", coordinates: railCurve },
        });
      }
    }

    const railAllCoords = railSegments.flatMap((s, i) =>
      i === 0 ? s.geometry.coordinates : s.geometry.coordinates.slice(1)
    );
    const railTotalKm =
      Math.round(railSegments.reduce((a, s) => a + s.distanceKm, 0) * 10) / 10;
    const railTotalMin = railSegments.reduce((a, s) => a + s.durationMinutes, 0);
    const railCombo = uniqueModesOf(railSegments);

    accepted.push({
      id: "route-train",
      labelKey: "train",
      title: hasRealFerry
        ? locale === "tr"
          ? "Tren + Feribot"
          : "Rail + Ferry"
        : locale === "tr"
          ? "Demiryolu Hattı"
          : "Rail Corridor",
      modeCombo: railCombo,
      travelMode: "train",
      viaHint: baseRoad.viaHint,
      speedBasis: formatModeComboBasis(railSegments, locale),
      distanceKm: railTotalKm,
      durationMinutes: railTotalMin,
      geometry: { type: "LineString", coordinates: railAllCoords },
      segments: railSegments,
      waypoints: baseRoad.waypoints,
    });

    // 2) HYBRID (Drive + Express Train, only on long overland corridors >= 500km without ferry hops)
    if (baseRoad.distanceKm >= 500 && !hasRealFerry && baseRoad.geometry.coordinates.length >= 6) {
      const coords = baseRoad.geometry.coordinates;
      const splitIdx = Math.floor(coords.length * 0.45);
      const leg1Coords = coords.slice(0, splitIdx + 1);
      const leg2Coords = coords.slice(splitIdx);

      const transferCity =
        baseRoad.waypoints[Math.floor(baseRoad.waypoints.length / 2)]?.name ||
        majorCities.find((c) => c.alongT >= 0.35 && c.alongT <= 0.65)?.name ||
        (locale === "tr" ? "Aktarma Merkezi" : "Transfer Hub");

      const leg1Km = Math.round(baseRoad.distanceKm * 0.45 * 10) / 10;
      const leg2Km = Math.round(baseRoad.distanceKm * 0.55 * 10) / 10;
      const leg1Min = Math.round((leg1Km / 85) * 60);
      const leg2Min = Math.round((leg2Km / 130) * 60) + 25;

      const hybridSegments: RouteSegment[] = [
        {
          id: "hybrid-drive",
          mode: "drive",
          fromLabel: origin.name,
          toLabel: transferCity,
          distanceKm: leg1Km,
          durationMinutes: leg1Min,
          speedKmh: 85,
          geometry: { type: "LineString", coordinates: leg1Coords },
        },
        {
          id: "hybrid-rail",
          mode: "train",
          fromLabel: transferCity,
          toLabel: destination.name,
          boardingStation: transferCity,
          alightingStation: destination.name,
          distanceKm: leg2Km,
          durationMinutes: leg2Min,
          speedKmh: 130,
          geometry: { type: "LineString", coordinates: leg2Coords },
        },
      ];

      accepted.push({
        id: "route-hybrid",
        labelKey: "hybrid",
        title: `${transferCity} ${locale === "tr" ? "Aktarmalı" : "Transfer"}`,
        modeCombo: ["drive", "train"],
        travelMode: "hybrid",
        viaHint: transferCity,
        speedBasis: formatModeComboBasis(hybridSegments, locale),
        distanceKm: baseRoad.distanceKm,
        durationMinutes: leg1Min + leg2Min,
        geometry: baseRoad.geometry,
        segments: hybridSegments,
        waypoints: baseRoad.waypoints,
      });
    }

    // 3) FLIGHT (Supports both direct flights >= 320km AND multi-stop city-to-city flight hops!)
    if (straightKm >= 320 || stops.length >= 3) {
      const flightSegments: RouteSegment[] = [];
      let totalAirKm = 0;
      let totalAirMin = 0;
      const allArcCoords: [number, number][] = [];

      for (let i = 0; i < stops.length - 1; i++) {
        const a = stops[i];
        const b = stops[i + 1];
        const legKm =
          Math.round(haversineKm(a.latitude, a.longitude, b.latitude, b.longitude) * 10) /
          10;
        const legMin = Math.round((legKm / 820) * 60) + (i === 0 ? 120 : 75);
        const arc = buildFlightArc(a, b, 32);
        totalAirKm += legKm;
        totalAirMin += legMin;
        if (allArcCoords.length === 0) allArcCoords.push(...arc);
        else allArcCoords.push(...arc.slice(1));

        flightSegments.push({
          id: `flight-leg-${i}`,
          mode: "flight",
          fromLabel: `${a.name} Airport`,
          toLabel: `${b.name} Airport`,
          distanceKm: legKm,
          durationMinutes: legMin,
          speedKmh: 820,
          geometry: { type: "LineString", coordinates: arc },
        });
      }

      accepted.push({
        id: "route-flight",
        labelKey: "flight",
        title:
          stops.length > 2
            ? locale === "tr"
              ? `${stops.length - 1} Uçuşlu Tur`
              : `${stops.length - 1}-Leg Flight`
            : locale === "tr"
              ? "Direkt Uçuş"
              : "Direct Flight",
        modeCombo: ["flight"],
        travelMode: "flight",
        viaHint: `${origin.name} → ${destination.name}`,
        speedBasis:
          locale === "tr"
            ? "Uçak · 820 km/sa + havalimanı süresi"
            : "Flight · 820 km/h + airport buffer",
        distanceKm: Math.round(totalAirKm * 10) / 10,
        durationMinutes: totalAirMin,
        geometry: { type: "LineString", coordinates: allArcCoords },
        segments: flightSegments,
        waypoints: [],
      });
    }
  }

  // Cache ALL computed route alternatives in server memory for 15 min -> 0ms OSRM on route & mode switches!
  if (routeAlternativesCache.size >= 80) {
    const oldest = routeAlternativesCache.keys().next().value;
    if (oldest) routeAlternativesCache.delete(oldest);
  }
  routeAlternativesCache.set(stopsSig, {
    expiresAt: Date.now() + 15 * 60_000,
    alternatives: accepted,
  });

  const { list, activeIdx } = selectForStyle(accepted);
  const activeRoute = list[activeIdx];

  return {
    origin: {
      name: origin.name,
      latitude: origin.latitude,
      longitude: origin.longitude,
    },
    destination: {
      name: destination.name,
      latitude: destination.latitude,
      longitude: destination.longitude,
    },
    mandatoryStops: stops.map((s) => ({
      name: s.name,
      latitude: s.latitude,
      longitude: s.longitude,
    })),
    distanceKm: activeRoute.distanceKm,
    durationMinutes: activeRoute.durationMinutes,
    speedBasis: activeRoute.speedBasis,
    geometry: activeRoute.geometry,
    segments: activeRoute.segments,
    waypoints: activeRoute.waypoints,
    alternatives: list,
    activeRouteIndex: activeIdx,
    corridorStyle,
  };
}
