import type { CategoryId, Locale, VerifiedPlace } from "@/types/travel";
import { fastDistKm } from "./geo";

const USER_AGENT = "TrailsTravelGuide/2.0 (https://github.com/Emirisr/trails)";
const OVERPASS_ENDPOINTS = ["https://overpass-api.de/api/interpreter"];

const OVERPASS_CACHE_TTL_MS = 30 * 60_000;
const OVERPASS_CACHE_MAX = 160;
let overpassCooldownUntil = 0;

export interface LiveOsmVenue {
  name: string;
  normName: string;
  amenity: "restaurant" | "cafe" | "bar" | "pub";
  latitude: number;
  longitude: number;
  hasWebsite: boolean;
  hasHours: boolean;
  hasWikidata: boolean;
  address?: string;
}

export interface OverpassCityData {
  places: VerifiedPlace[];
  liveFoodVenues: LiveOsmVenue[];
}

const overpassCache = new Map<
  string,
  { expiresAt: number; data: OverpassCityData }
>();
const inflightOverpass = new Map<string, Promise<OverpassCityData>>();

const CHAIN_OR_LOW_VALUE_DINING_PATTERN =
  /(mcdonald|burger king|\bkfc\b|popeyes|subway\b|wendy|starbucks|domino|pizza hut|little caesars|simit sarayı|kahve dünyası|espressolab|gloria jean|costa coffee|caffè nero|dunkin|five guys|vapiano|nordsee|backwerk|kamps|yormas|dean\s*&\s*david|hans im glück|l'osteria|peter pane|mensa\b|kantine|canteen|cafeteria|imbiss|döner|kebab|kebap haus|fast food|takeaway|take away|tostçu|çiğ köfte|çiğköfte|kıraathane|çay ocağı|nargile|büfe\b)/i;

const FAKE_VIEWPOINT_PATTERN =
  /(great view|nice view|good view|best view|view of|view on|photo spot|selfie|sunset spot|blick auf|aussicht auf|forum romanum view|panoramic view$|viewpoint$)/i;

interface OverpassElement {
  type: "node" | "way" | "relation";
  id: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  tags?: Record<string, string>;
}

function pickName(tags: Record<string, string>, locale: Locale): string | null {
  const candidates =
    locale === "tr"
      ? [tags["name:tr"], tags.name, tags["name:en"]]
      : [tags["name:en"], tags.name];
  for (const c of candidates) {
    if (!c) continue;
    const trimmed = c.trim();
    if (trimmed.length >= 2 && trimmed.length <= 64) return trimmed;
  }
  return null;
}

function classifyOverpassElement(
  tags: Record<string, string>,
  name: string
): { category: CategoryId; score: number } | null {
  const tourism = tags.tourism ?? "";
  const amenity = tags.amenity ?? "";
  const historic = tags.historic ?? "";
  const hasWikidata = Boolean(tags.wikidata || tags.wikipedia);
  const hasHeritage = Boolean(tags.heritage || tags["heritage:operator"]);
  const startYear = tags.start_date
    ? Number.parseInt(tags.start_date.slice(0, 4), 10)
    : NaN;
  const isHistoricVenue = Number.isFinite(startYear) && startYear > 1200 && startYear <= 1980;
  const hasAward = Boolean(tags.award || tags["michelin:stars"] || tags.stars);

  // 1) Wikidata-verified museums, viewpoints, iconic landmarks & cable cars
  if (tourism === "museum" || tourism === "gallery") {
    if (!hasWikidata) return null;
    return {
      category: "museum",
      score: 46 + (hasHeritage ? 4 : 0) + (tags.wikipedia ? 6 : 0),
    };
  }

  if (tourism === "viewpoint") {
    if (!hasWikidata || FAKE_VIEWPOINT_PATTERN.test(name)) return null;
    return {
      category: "viewpoint",
      score: 40 + (tags.wikipedia ? 5 : 0),
    };
  }

  if (tags.aerialway === "station") {
    // Keep only panoramic summit/upper cable-car stations (skip ski lifts and lower base stations!)
    if (/(ski|lift|chair|t-bar|drag|nedre|lower|bottom|base|valley|talstation|alt istasyon)/i.test(name)) {
      return null;
    }
    return {
      category: "viewpoint",
      score: 46 + (hasWikidata ? 8 : 0),
    };
  }

  if (
    tourism === "attraction" ||
    tourism === "zoo" ||
    tourism === "theme_park" ||
    historic ||
    amenity === "townhall" ||
    amenity === "theatre" ||
    amenity === "arts_centre"
  ) {
    if (!hasWikidata) return null;
    if (/(statue|memorial|plaque|bust|fountain|wayside)/i.test(historic)) return null;
    return {
      category: "must_see",
      score: 44 + (hasHeritage ? 4 : 0) + (tags.wikipedia ? 6 : 0),
    };
  }

  // 2) Dining & Cafés: strict prominence signals (Wikidata / historic / award > rich verified core venues)
  if (
    amenity === "restaurant" ||
    amenity === "cafe" ||
    amenity === "bar" ||
    amenity === "pub"
  ) {
    if (CHAIN_OR_LOW_VALUE_DINING_PATTERN.test(name)) return null;
    if (tags.brand || tags["brand:wikidata"]) {
      // Allow only if the venue ITSELF has a wikidata entry (not a franchise chain brand!)
      if (!hasWikidata) return null;
    }

    const category: CategoryId = amenity === "restaurant" ? "eat" : "drink";
    let score = 0;

    if (hasWikidata) {
      // Encyclopedic / legendary local institution (e.g. Apfelweinwirtschaft Fichtekränzi, Café Central)
      score = 39 + (tags.wikipedia ? 3 : 0) + (isHistoricVenue ? 2 : 0);
    } else if (hasAward || hasHeritage || isHistoricVenue) {
      score = 34;
    } else {
      // Verified living central venue (fallback when Wikivoyage is sparse in smaller cities)
      const hasWebsite = Boolean(tags.website || tags["contact:website"]);
      const hasHours = Boolean(tags.opening_hours);
      const hasCuisine = Boolean(tags.cuisine);
      const hasPhone = Boolean(tags.phone || tags["contact:phone"]);
      const hasStreet = Boolean(tags["addr:street"]);
      if (!hasWebsite || !hasHours) return null;
      score =
        21 +
        (hasCuisine ? 2 : 0) +
        (hasPhone ? 1 : 0) +
        (hasStreet ? 1 : 0) +
        (tags.outdoor_seating === "yes" ? 1 : 0);
    }

    return { category, score };
  }

  return null;
}

function buildOverpassCopy(
  category: CategoryId,
  tags: Record<string, string>,
  cityName: string,
  locale: Locale
): { editorialNote: string; tip: string } {
  const cuisine = tags.cuisine
    ?.split(";")
    .map((s) => s.trim().replace(/_/g, " "))
    .filter(Boolean)
    .slice(0, 2)
    .join(", ");

  if (locale === "tr") {
    switch (category) {
      case "eat":
        return {
          editorialNote: cuisine
            ? `${cityName} merkezinde ${cuisine} mutfağıyla öne çıkan, doğrulanmış açık restoran durağı.`
            : `${cityName} mutfak kültüründe öne çıkan doğrulanmış restoran durağı.`,
          tip: tags.opening_hours
            ? `Güncel çalışma saatleriyle doğrulanmış mekan; öğle veya akşam molasında yöresel spesiyalleri dene.`
            : "Bölgenin imza lezzetlerini ve günün öne çıkan tabaklarını dene.",
        };
      case "drink":
        return {
          editorialNote: `${cityName} merkezinde kahve veya yerel içecek molası için öne çıkan doğrulanmış durak.`,
          tip: "Yürüyüş rotası arasında dinlenmek ve yerel atmosferi görmek için ideal nokta.",
        };
      case "museum":
        return {
          editorialNote: `${cityName} tarihini, sanatını ve kalıcı koleksiyonlarını barındıran doğrulanmış müze.`,
          tip: "Ana sergi salonlarını rahat gezmek için en az 45–60 dakika ayır.",
        };
      case "viewpoint":
        return {
          editorialNote: `${cityName} silüetini en net açıdan izleyebileceğin doğrulanmış seyir noktası.`,
          tip: "Gün batımından 30 dakika önce veya berrak sabah ışığında ziyaret et.",
        };
      default:
        return {
          editorialNote: `${cityName} merkezinde tarihsel ve mimari kimliğiyle bilinen doğrulanmış simge durak.`,
          tip: "Gündüz ışığında dış cephe ve çevre dokusuyla birlikte keşfet.",
        };
    }
  }

  switch (category) {
    case "eat":
      return {
        editorialNote: cuisine
          ? `Verified central restaurant in ${cityName} known for ${cuisine} cuisine.`
          : `Verified standout restaurant in central ${cityName}.`,
        tip: "Ask for regional house specialties and check peak dinner hours.",
      };
    case "drink":
      return {
        editorialNote: `Verified central café or tavern in ${cityName} for a well-paced break.`,
        tip: "Great mid-itinerary stop to recharge.",
      };
    case "museum":
      return {
        editorialNote: `Verified museum and cultural collection in ${cityName}.`,
        tip: "Plan at least 45–60 minutes for the main permanent galleries.",
      };
    case "viewpoint":
      return {
        editorialNote: `Verified panoramic viewpoint overlooking ${cityName}.`,
        tip: "Visit in clear morning light or just before sunset.",
      };
    default:
      return {
        editorialNote: `Verified historic or cultural landmark in ${cityName}.`,
        tip: "Explore in clear daylight alongside the surrounding streets.",
      };
  }
}

/**
 * Single fast Overpass query (~300-600ms, 3.5s hard cap, 2 mirrors, 30-min cache) that returns:
 * 1) Wikidata-verified museums, viewpoints, landmarks & legendary dining institutions
 * 2) Verified living central restaurants/cafes (website + opening_hours + cuisine) as fallback for smaller cities
 */
export async function fetchOverpassCityData(params: {
  cityName: string;
  center: { latitude: number; longitude: number };
  locale: Locale;
  radiusM?: number;
}): Promise<OverpassCityData> {
  const { cityName, center, locale, radiusM = 2800 } = params;
  const cacheKey = `${center.latitude.toFixed(3)}:${center.longitude.toFixed(3)}:${radiusM}::${locale}`;

  const cached = overpassCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.data;
  }

  // Circuit breaker: if public Overpass is overloaded/timing out, skip instantly (0ms) for 60s
  // instead of stalling every city & intercity stage by 4-8 seconds!
  if (Date.now() < overpassCooldownUntil) {
    return { places: [], liveFoodVenues: [] };
  }

  const existing = inflightOverpass.get(cacheKey);
  if (existing) return existing;

  const lat = center.latitude.toFixed(5);
  const lng = center.longitude.toFixed(5);
  const tourismRadius = Math.max(3800, radiusM + 1000);
  // Two separate `out` blocks in ONE single HTTP request (~400ms):
  // Block 1: Wikidata-verified landmark buildings/museums/cable cars (way/relation) NEVER truncated by dining nodes!
  // Block 2: Live central dining/cafés with website+hours (used for Wikivoyage alive-check + fallback).
  const query = `[out:json][timeout:6];
(
  nwr["tourism"~"^(museum|viewpoint|attraction|gallery|zoo|theme_park)$"]["wikidata"](around:${tourismRadius},${lat},${lng});
  nwr["historic"~"^(castle|palace|cathedral|ruins|archaeological_site|city_gate|fort|fortress)$"]["wikidata"](around:${tourismRadius},${lat},${lng});
  nwr["amenity"~"^(townhall|theatre|arts_centre)$"]["wikidata"](around:${tourismRadius},${lat},${lng});
  nwr["aerialway"="station"]["name"](around:${tourismRadius},${lat},${lng});
);
out center tags 120;
(
  nwr["amenity"~"^(restaurant|cafe|bar|pub)$"]["wikidata"](around:${tourismRadius},${lat},${lng});
  nwr["amenity"~"^(restaurant|cafe|bar|pub)$"]["name"]["website"]["opening_hours"](around:${radiusM},${lat},${lng});
);
out center tags 240;`;

  const task = (async (): Promise<OverpassCityData> => {
    let elements: OverpassElement[] = [];

    for (const endpoint of OVERPASS_ENDPOINTS) {
      try {
        const res = await fetch(endpoint, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            "User-Agent": USER_AGENT,
            Accept: "application/json",
          },
          body: `data=${encodeURIComponent(query)}`,
          signal: AbortSignal.timeout(2400),
          cache: "no-store",
        });
        if (!res.ok) {
          if (res.status === 429 || res.status >= 500) {
            overpassCooldownUntil = Date.now() + 60_000;
          }
          continue;
        }
        const json = (await res.json()) as { elements?: OverpassElement[] };
        elements = json.elements ?? [];
        break;
      } catch {
        overpassCooldownUntil = Date.now() + 60_000;
      }
    }

    if (elements.length === 0) return { places: [], liveFoodVenues: [] };

    const places: VerifiedPlace[] = [];
    const liveFoodVenues: LiveOsmVenue[] = [];
    const seen = new Set<string>();

    for (const el of elements) {
      const tags = el.tags;
      if (!tags) continue;
      const eLat = el.lat ?? el.center?.lat;
      const eLon = el.lon ?? el.center?.lon;
      if (typeof eLat !== "number" || typeof eLon !== "number") continue;

      const name = pickName(tags, locale);
      if (!name) continue;

      const normKey = name
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/ı/g, "i")
        .replace(/\s+/g, " ")
        .trim();

      const amenity = tags.amenity;
      if (
        amenity === "restaurant" ||
        amenity === "cafe" ||
        amenity === "bar" ||
        amenity === "pub"
      ) {
        const streetAddr = [tags["addr:street"], tags["addr:housenumber"]]
          .filter(Boolean)
          .join(" ")
          .trim();
        liveFoodVenues.push({
          name,
          normName: normKey,
          amenity,
          latitude: eLat,
          longitude: eLon,
          hasWebsite: Boolean(tags.website || tags["contact:website"]),
          hasHours: Boolean(tags.opening_hours),
          hasWikidata: Boolean(tags.wikidata || tags.wikipedia),
          address: streetAddr || undefined,
        });
      }

      const classified = classifyOverpassElement(tags, name);
      if (!classified) continue;

      if (seen.has(normKey)) continue;
      seen.add(normKey);

      const distKm = fastDistKm(center.latitude, center.longitude, eLat, eLon);
      const proximityBonus = distKm <= 1.2 ? 3 : distKm <= 2.2 ? 1 : 0;
      const streetAddr = [tags["addr:street"], tags["addr:housenumber"]]
        .filter(Boolean)
        .join(" ")
        .trim();
      const copy = buildOverpassCopy(classified.category, tags, cityName, locale);

      places.push({
        id: `ovp-${el.type}-${el.id}`,
        name,
        category: classified.category,
        editorialNote: copy.editorialNote,
        tip: copy.tip,
        address: streetAddr || cityName,
        city: cityName,
        latitude: eLat,
        longitude: eLon,
        notabilityScore: classified.score + proximityBonus,
        verifiedBy: "osm",
      });
    }

    places.sort((a, b) => (b.notabilityScore ?? 0) - (a.notabilityScore ?? 0));

    const data: OverpassCityData = { places, liveFoodVenues };
    if (overpassCache.size >= OVERPASS_CACHE_MAX) {
      const oldest = overpassCache.keys().next().value;
      if (oldest !== undefined) overpassCache.delete(oldest);
    }
    overpassCache.set(cacheKey, {
      expiresAt: Date.now() + OVERPASS_CACHE_TTL_MS,
      data,
    });

    return data;
  })();

  inflightOverpass.set(cacheKey, task);
  try {
    return await task;
  } finally {
    inflightOverpass.delete(cacheKey);
  }
}

export async function fetchOverpassCityPlaces(params: {
  cityName: string;
  center: { latitude: number; longitude: number };
  locale: Locale;
}): Promise<VerifiedPlace[]> {
  const res = await fetchOverpassCityData(params);
  return res.places;
}
