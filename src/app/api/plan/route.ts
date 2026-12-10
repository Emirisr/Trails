import { NextRequest, NextResponse } from "next/server";
import { PlanRequestSchema, type TravelPlanResponse } from "@/types/travel";
import { computeBbox, parseQueryIntent } from "@/lib/geo";
import { geocodeCity } from "@/lib/routing";
import { buildMultiPointTravelPlan } from "@/lib/multi-point-engine";
import { curateWithLlm, hasConfiguredLlm } from "@/lib/llm";
import {
  deduplicatePlaces,
  discoverCityWithTransit,
  verifyCandidates,
} from "@/lib/places";
import {
  getCuratedAmsterdam,
  getCuratedEdirneToOslo,
  getCuratedIstanbul,
  matchCuratedPreset,
} from "@/lib/mock-data";

const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX = 60;
const MAX_TRACKED_IPS = 2000;
const MAX_BODY_BYTES = 8_192;
const requestLog = new Map<string, number[]>();

const CACHE_TTL_MS = 15 * 60_000;
const CACHE_MAX_ENTRIES = 80;
const planCache = new Map<
  string,
  { expiresAt: number; data: TravelPlanResponse }
>();
const inflightPlans = new Map<string, Promise<TravelPlanResponse | null>>();

function getCachedPlan(key: string): TravelPlanResponse | null {
  const entry = planCache.get(key);
  if (!entry) return null;
  if (Date.now() > entry.expiresAt) {
    planCache.delete(key);
    return null;
  }
  return entry.data;
}

function setCachedPlan(key: string, data: TravelPlanResponse): void {
  if (planCache.size >= CACHE_MAX_ENTRIES) {
    const oldestKey = planCache.keys().next().value;
    if (oldestKey) planCache.delete(oldestKey);
  }
  planCache.set(key, { expiresAt: Date.now() + CACHE_TTL_MS, data });
}

function isRateLimited(clientKey: string): boolean {
  const now = Date.now();
  const timestamps = (requestLog.get(clientKey) ?? []).filter(
    (t) => now - t < RATE_LIMIT_WINDOW_MS
  );
  if (timestamps.length >= RATE_LIMIT_MAX) {
    requestLog.set(clientKey, timestamps);
    return true;
  }
  if (!requestLog.has(clientKey) && requestLog.size >= MAX_TRACKED_IPS) {
    const oldestIp = requestLog.keys().next().value;
    if (oldestIp !== undefined) requestLog.delete(oldestIp);
  }
  timestamps.push(now);
  requestLog.set(clientKey, timestamps);
  return false;
}

export async function POST(request: NextRequest) {
  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (contentLength > MAX_BODY_BYTES) {
    return NextResponse.json(
      { error: "Request payload too large." },
      { status: 413 }
    );
  }

  const ip =
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim().slice(0, 64) ||
    request.headers.get("x-real-ip")?.trim().slice(0, 64) ||
    "local";

  if (isRateLimited(ip)) {
    return NextResponse.json(
      { error: "Too many requests. Please wait a moment and try again." },
      { status: 429 }
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON payload." }, { status: 400 });
  }

  const parsed = PlanRequestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error: "Invalid request parameters.",
        details: parsed.error.issues.map((i) => i.message),
      },
      { status: 400 }
    );
  }

  const { query, locale, routeIndex, corridorStyle = "direct" } = parsed.data;
  const cacheKey = `${query.trim().toLowerCase()}::${locale}::${
    routeIndex ?? "auto"
  }::${corridorStyle}`;
  const cached = getCachedPlan(cacheKey);
  if (cached) {
    return NextResponse.json(cached);
  }

  const preset = matchCuratedPreset(query);
  const llmAvailable = hasConfiguredLlm();
  const intent = parseQueryIntent(query);

  // ==========================================================================
  // 2+ STOPS ZERO-GAP END-TO-END ROUTE & GUIDE ENGINE (3 MODES + ALTERNATIVES)
  // ==========================================================================
  if (intent.mode === "route" && intent.stops.length >= 2) {
    const geocodedStops: NonNullable<Awaited<ReturnType<typeof geocodeCity>>>[] =
      [];
    for (let i = 0; i < intent.stops.length; i += 4) {
      const wave = await Promise.all(
        intent.stops.slice(i, i + 4).map((stopName) => geocodeCity(stopName))
      );
      for (const geo of wave) {
        if (geo) geocodedStops.push(geo);
      }
    }

    if (geocodedStops.length < 2) {
      if (preset === "edirne_oslo" && intent.stops.length === 2) {
        return NextResponse.json(getCuratedEdirneToOslo(locale));
      }
      return NextResponse.json(
        {
          error:
            locale === "tr"
              ? "Girilen şehir veya noktalardan bazıları haritada bulunamadı."
              : "Could not locate some of the specified stops on the map.",
        },
        { status: 404 }
      );
    }

    let multiPlan: TravelPlanResponse | null;
    const existingInflight = inflightPlans.get(cacheKey);
    if (existingInflight) {
      multiPlan = await existingInflight;
    } else {
      const task = buildMultiPointTravelPlan({
        query,
        geocodedStops,
        mode: corridorStyle,
        locale,
        activeRouteIndex: routeIndex,
      });
      inflightPlans.set(cacheKey, task);
      try {
        multiPlan = await task;
      } finally {
        inflightPlans.delete(cacheKey);
      }
    }

    if (!multiPlan) {
      if (preset === "edirne_oslo" && intent.stops.length === 2) {
        return NextResponse.json(getCuratedEdirneToOslo(locale));
      }
      return NextResponse.json(
        {
          error:
            locale === "tr"
              ? "Bu noktalar arasında kesintisiz rota hesaplanamadı."
              : "Could not calculate a continuous route between these points.",
        },
        { status: 422 }
      );
    }

    setCachedPlan(cacheKey, multiPlan);
    return NextResponse.json(multiPlan);
  }

  // ==========================================================================
  // SINGLE DESTINATION MODE: Places + Real Transit Hubs + 6 Multimodal TSP Trails!
  // ==========================================================================
  const cityGeo = await geocodeCity(intent.destination);
  if (!cityGeo) {
    if (preset === "amsterdam") return NextResponse.json(getCuratedAmsterdam(locale));
    if (preset === "istanbul") return NextResponse.json(getCuratedIstanbul(locale));
    return NextResponse.json(
      {
        error:
          locale === "tr"
            ? "Aranan şehir veya konum bulunamadı."
            : "Could not locate the requested destination.",
      },
      { status: 404 }
    );
  }

  const curatedBase =
    preset === "amsterdam"
      ? getCuratedAmsterdam(locale)
      : preset === "istanbul"
      ? getCuratedIstanbul(locale)
      : null;

  // Use the historic tourist center when curated (e.g. Sultanahmet/Galata for Istanbul instead of Aksaray/Yenikapı!)
  const cityCenter = curatedBase?.center ?? {
    latitude: cityGeo.latitude,
    longitude: cityGeo.longitude,
  };
  const localizedCityName = curatedBase?.title ?? cityGeo.name;

  // Ultra-fast OpenFreeMap vector-tile + regional Wikipedia discovery (< 900ms!)
  const { places: livePlaces, transitHubs } = await discoverCityWithTransit({
    cityName: localizedCityName,
    center: cityCenter,
    locale,
  });

  let llmPlaces: TravelPlanResponse["places"] = [];
  let llmTitle: string | undefined;
  let llmSubtitle: string | undefined;
  let providerNote: string | undefined;

  if (llmAvailable) {
    const llmResult = await curateWithLlm({
      mode: "destination",
      locale,
      destinationName: cityGeo.displayName,
    });
    if (llmResult) {
      llmPlaces = await verifyCandidates({
        candidates: llmResult.itinerary.places,
        mode: "destination",
        anchor: cityCenter,
      });
      llmTitle = llmResult.itinerary.title;
      llmSubtitle = llmResult.itinerary.subtitle;
      providerNote = llmResult.provider;
    }
  }

  const mergedPlaces = deduplicatePlaces(
    [...llmPlaces, ...(curatedBase?.places ?? []), ...livePlaces],
    false
  );

  if (mergedPlaces.length === 0) {
    if (curatedBase) return NextResponse.json(curatedBase);
    return NextResponse.json(
      {
        error:
          locale === "tr"
            ? "Bu konum için doğrulanmış duraklar şu an alınamadı. Lütfen tekrar dene."
            : "Could not retrieve verified places for this destination right now.",
      },
      { status: 503 }
    );
  }

  const response: TravelPlanResponse = {
    query,
    locale,
    mode: "destination",
    title: llmTitle ?? curatedBase?.title ?? cityGeo.name,
    subtitle:
      llmSubtitle ??
      (locale === "tr"
        ? `${mergedPlaces.length} doğrulanmış nokta · ${transitHubs.length} toplu taşıma istasyonu.`
        : `${mergedPlaces.length} verified places · ${transitHubs.length} transit stations.`),
    center: cityCenter,
    bbox: computeBbox(
      mergedPlaces.length > 0
        ? [
            ...mergedPlaces.slice(0, 60),
            ...mergedPlaces.filter((p) => p.city && p.city !== cityGeo.name).slice(0, 20),
          ]
        : mergedPlaces
    ),
    transitHubs,
    places: mergedPlaces,
    source: llmPlaces.length > 0 ? "llm_verified" : "osm_live",
    providerNote,
    generatedAt: new Date().toISOString(),
  };
  setCachedPlan(cacheKey, response);
  return NextResponse.json(response);
}
