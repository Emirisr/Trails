import type {
  CategoryId,
  CorridorStyle,
  Locale,
  RouteCityLoop,
  RouteOption,
  RouteSegment,
  RouteStage,
  RouteStageRole,
  RouteSummary,
  RouteWaypoint,
  SegmentMode,
  TransitHub,
  TravelPlanResponse,
  VerifiedPlace,
} from "@/types/travel";
import {
  computeBbox,
  createRouteSpatialIndex,
  fastDistKm,
  haversineKm,
  optimizeOrderTsp,
  pathLengthKm,
  sampleRouteCoordinates,
} from "./geo";
import {
  extractRealMultimodalSegments,
  hasDeadEndBacktrack,
  queryOsrmProfile,
  simplifyDouglasPeucker,
  type GeocodedLocation,
  type RawOsrmRoute,
} from "./routing";
import {
  discoverSettlementsFromZ9Tiles,
  fetchAndDecodePoiTile,
  getOpenFreeMapTemplate,
  latLonToTile,
  type DiscoveredSettlement,
} from "./tile-poi";

const USER_AGENT = "TrailsTravelGuide/2.0 (https://github.com/trails-app)";

// ============================================================================
// IN-MEMORY CACHES FOR FAST MODE & ALTERNATIVE SWITCHING
// ============================================================================

interface CachedStagePool {
  expiresAt: number;
  places: VerifiedPlace[];
  transitHubs: TransitHub[];
}

interface CachedOsrmPair {
  expiresAt: number;
  route: RawOsrmRoute | null;
}

const stagePoolCache = new Map<string, CachedStagePool>();
const inflightStagePools = new Map<
  string,
  Promise<{ places: VerifiedPlace[]; transitHubs: TransitHub[] }>
>();
const wikiRichCache = new Map<string, { expiresAt: number; pages: WikiRichEntry[] }>();
const intercityLegCache = new Map<string, CachedOsrmPair>();
const inflightIntercityLegs = new Map<string, Promise<RawOsrmRoute | null>>();
const cityChainRouteCache = new Map<string, CachedOsrmPair>();
const inflightCityChains = new Map<string, Promise<RawOsrmRoute | null>>();

function putBounded<K, V>(map: Map<K, V>, key: K, val: V, max: number): void {
  if (map.size >= max) {
    const first = map.keys().next().value;
    if (first !== undefined) map.delete(first);
  }
  map.set(key, val);
}

async function runWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;

  const runners = Array.from(
    { length: Math.min(concurrency, Math.max(1, items.length)) },
    async () => {
      while (cursor < items.length) {
        const idx = cursor++;
        results[idx] = await worker(items[idx], idx);
      }
    }
  );

  await Promise.all(runners);
  return results;
}

// ============================================================================
// STEP 1: ECONOMICAL / SHORTEST MULTI-POINT ORDER OPTIMIZER
// ============================================================================

interface StopOrderingResult {
  economicalStops: GeocodedLocation[];
  userOrderedStops: GeocodedLocation[];
  wasReordered: boolean;
}

export function computeEconomicalStopOrder(
  stops: GeocodedLocation[]
): StopOrderingResult {
  if (stops.length <= 2) {
    return {
      economicalStops: stops,
      userOrderedStops: stops,
      wasReordered: false,
    };
  }

  const rawLen = pathLengthKm(stops);
  const fixedEnds = optimizeOrderTsp(stops, { fixStart: true, fixEnd: true });
  const fixedLen = pathLengthKm(fixedEnds);

  const openEnd = optimizeOrderTsp(stops, { fixStart: true, fixEnd: false });
  const openLen = pathLengthKm(openEnd);

  // If leaving end open saves >= 17% and >= 40 km (e.g. "İstanbul - İzmir - Bursa" -> "İstanbul - Bursa - İzmir"),
  // adopt the true geographical economical order!
  let chosen = stops;
  if (openLen < fixedLen * 0.83 && fixedLen - openLen >= 40) {
    chosen = openEnd;
  } else if (fixedLen < rawLen - 12) {
    chosen = fixedEnds;
  }

  const wasReordered = chosen.some((s, idx) => s.name !== stops[idx].name);
  return {
    economicalStops: chosen,
    userOrderedStops: stops,
    wasReordered,
  };
}

// ============================================================================
// STEP 2: RICH WIKIPEDIA HERITAGE, RUINS, MUSEUMS & LOCAL FLAVOR HARVESTER
// ============================================================================

interface WikiRichEntry {
  pageid: number;
  title: string;
  length?: number;
  description?: string;
  extract?: string;
  pageviews?: Record<string, number | null>;
  coordinates?: Array<{ lat: number; lon: number }>;
}

const WIKI_NOISE_REGEX =
  /(station|railway|metro|tram|airport|aerodrome|havalimanı|havaalanı|otogar|school|high school|academy|university|college|lisesi|lise\b|ilkokul|ortaokul|üniversite|universite|fakülte|fakulte|okul|kolej|enstitü|hospital|clinic|medical|hastane|tıp merkezi|football|soccer|basketball|volleyball|stadium|arena|stadyum|stadion|spor salonu|spor kulübü|belediyespor|election|seçim|municipality|borough|province|prefecture|district|canton|county|department|commune|neighbourhood|neighborhood|quarter of|suburb of|village in|town in|city in|belediyesi|belediye\b|kaymakamlık|valilik|ilçesi|mahallesi|beldesi|eyalet|vilayet|sancak|company|corporation|stock exchange|defunct|former|murder|attack|bombing|massacre|disaster|earthquake|fire of|battle of|siege of|treaty of|crash|accident|facia|faciası|kazası|patlaması|yangını|depremi|muharebesi|muharebe\b|savaşı|savaşları|kuşatması|isyanı|antlaşması|katliamı|saldırısı|suikastı|prison|jail|cezaevi|cemetery|burial ground|mezarlık|mezarlığı|embassy|consulate|ministry|adliye|karakol|kışla|office building|residential|motorway|highway|autobahn|junction|interchange|power plant|santral|barajı|\briver\b|nehri|ırmağı|\bçayı\b|\bderesi\b|ovası|havzası|radio station|television|newspaper|alışveriş merkezi|büstü|çocuk parkı|oyun parkı|painting by|oil on canvas|novel by|film\b)/i;

function classifyHeritageCategory(title: string, textBody: string): CategoryId {
  const text = `${title} ${textBody}`.toLowerCase();
  if (
    /\b(museum|gallery|kunsthalle|pinakothek|müze|müzesi|galeri|arkeoloji müzesi|etnografya)\b/.test(
      text
    )
  ) {
    return "museum";
  }
  if (
    /\b(viewpoint|lookout|observatory|waterfall|canyon|gorge|lake|fjord|cliff|bay|beach|valley|national park|botanical|şelale|şelalesi|kanyon|kanyonu|göl|gölü|vadi|vadisi|tepe|tepesi|koy|koyu|plaj|milli park|tabiat parkı|peribaca)\b/.test(
      text
    )
  ) {
    return "viewpoint";
  }
  if (
    /\b(restaurant|bistro|bakery|taverna|lokanta|lokantası|köftecisi|kebap|iskender|fırın|fırını|mutfağı|food hall|tatlıcısı)\b/.test(
      text
    )
  ) {
    return "eat";
  }
  if (
    /\b(café|cafe|coffee|coffeehouse|pub|bar|brewery|winery|kahve|kahvehanesi|şarap|bağları)\b/.test(
      text
    )
  ) {
    return "drink";
  }
  if (
    /\b(market|bazaar|marketplace|arcade|passage|çarşı|çarşısı|bedesten|hanı|arasta|pazar)\b/.test(
      text
    )
  ) {
    return "shopping";
  }
  return "must_see";
}

function defaultVisitMinutesFor(category: CategoryId, isRuinsOrMajor = false): number {
  if (isRuinsOrMajor) return 60;
  switch (category) {
    case "museum":
      return 50;
    case "must_see":
      return 35;
    case "eat":
      return 45;
    case "viewpoint":
      return 25;
    case "shopping":
      return 30;
    case "drink":
      return 25;
  }
}

function cleanWikiExtract(rawExtract: string | undefined, rawDesc: string | undefined): string | null {
  const source = rawExtract?.trim() || rawDesc?.trim();
  if (!source || source.length < 14) return null;

  const cleaned = source
    .replace(/\s*\([^)]*telaffuz[^)]*\)/gi, "")
    .replace(/\s*\(\/[^)]+\/\)/g, "")
    .replace(/\s+/g, " ")
    .trim();

  if (cleaned.length < 14) return null;
  if (cleaned.length <= 255) {
    return cleaned.endsWith(".") ? cleaned : `${cleaned}.`;
  }

  const cut = cleaned.slice(0, 250);
  const lastPeriod = cut.lastIndexOf(".");
  if (lastPeriod >= 90) {
    return cut.slice(0, lastPeriod + 1);
  }
  const lastSpace = cut.lastIndexOf(" ");
  return `${cut.slice(0, lastSpace > 80 ? lastSpace : 245)}…`;
}

function buildActionableTip(
  category: CategoryId,
  title: string,
  textBody: string,
  locale: Locale
): string {
  const combined = `${title} ${textBody}`.toLowerCase();
  const isAncient =
    /(antik|ören|ruins|archaeolog|acropolis|akropol|höyük|tümülüs|amphitheat|tiyatro|necropol|kervansaray|manastır|abbey|monastery)/i.test(
      combined
    );

  if (locale === "tr") {
    if (isAncient) {
      return "Antik tiyatro, ana sütunlu cadde ve taş işçiliği detaylarını rahat gezmek için yürüyüş ayakkabısı tercih et.";
    }
    switch (category) {
      case "museum":
        return "Girişte ana koleksiyon haritasını alıp en ikonik eserlerin bulunduğu salonlara öncelik ver.";
      case "eat":
        return "Bölgenin coğrafi işaretli imza yemeklerini ve günlük taze çıkan yöresel tabaklarını mutlaka dene.";
      case "drink":
        return "Şehir yürüyüşünün ortasında kısa bir kahve veya yerel içecek molası için ideal durak.";
      case "viewpoint":
        return "En net panoramik fotoğraf ve yumuşak ışık için sabah erken veya gün batımı öncesi saatleri yakala.";
      case "shopping":
        return "Tarihi avlu ve pasaj içindeki yerel zanaat atölyelerini, baharat ve yöresel ürün tezgahlarını keşfet.";
      default:
        return "Yapının hem dış mimari cephesini hem de avlu/iç mekan detaylarını görerek bir sonraki durağa yürüyerek bağlan.";
    }
  }

  if (isAncient) {
    return "Wear comfortable walking shoes to explore the main ruins, stone reliefs, and upper terraces.";
  }
  switch (category) {
    case "museum":
      return "Prioritize the signature permanent collection halls and check opening hours before arrival.";
    case "eat":
      return "Order the house regional specialty and freshly prepared local dishes.";
    case "drink":
      return "Ideal mid-walk stop to relax and soak in the neighborhood atmosphere.";
    case "viewpoint":
      return "Visit in clear morning light or 30 minutes before sunset for the best panorama.";
    case "shopping":
      return "Browse independent local craft stalls and traditional regional delicacies inside the market.";
    default:
      return "Take time for both the exterior architecture and inner courtyard before walking to the next stop.";
  }
}

async function fetchWikipediaRichNear(params: {
  latitude: number;
  longitude: number;
  radiusKm: number;
  lang: "tr" | "en";
}): Promise<WikiRichEntry[]> {
  const { latitude, longitude, radiusKm, lang } = params;
  const clampedRadius = Math.max(4, Math.min(95, Math.round(radiusKm)));
  const cKey = `${lang}:${latitude.toFixed(2)}:${longitude.toFixed(2)}:${clampedRadius}`;
  const cached = wikiRichCache.get(cKey);
  if (cached && Date.now() < cached.expiresAt) return cached.pages;

  const keywords =
    lang === "tr"
      ? "(müze OR antik OR ören OR kale OR saray OR camii OR kilise OR manastır OR medrese OR kervansaray OR hanı OR çarşı OR şelale OR kanyon OR gölü OR kulesi OR köprü OR meydanı OR mutfağı OR kebap OR köfte)"
      : "(museum OR ancient OR ruins OR archaeological OR castle OR palace OR cathedral OR mosque OR monastery OR abbey OR fortress OR waterfall OR canyon OR market OR bazaar OR bridge OR tower OR square OR viewpoint OR restaurant OR winery)";

  const url = new URL(`https://${lang}.wikipedia.org/w/api.php`);
  url.searchParams.set("action", "query");
  url.searchParams.set("generator", "search");
  url.searchParams.set(
    "gsrsearch",
    `nearcoord:${clampedRadius}km,${latitude.toFixed(4)},${longitude.toFixed(4)} ${keywords}`
  );
  url.searchParams.set("gsrlimit", "45");
  url.searchParams.set("prop", "coordinates|description|info|pageviews|extracts");
  url.searchParams.set("colimit", "max");
  url.searchParams.set("pvipdays", "3");
  url.searchParams.set("exintro", "1");
  url.searchParams.set("explaintext", "1");
  url.searchParams.set("exsentences", "2");
  url.searchParams.set("exlimit", "max");
  url.searchParams.set("format", "json");

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const res = await fetch(url.toString(), {
      signal: controller.signal,
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      cache: "no-store",
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      query?: { pages?: Record<string, WikiRichEntry> };
    };
    const pages = data.query?.pages ? Object.values(data.query.pages) : [];
    putBounded(wikiRichCache, cKey, { expiresAt: Date.now() + 60 * 60_000, pages }, 350);
    return pages;
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

function computeWikiFameScore(page: WikiRichEntry): number {
  const views = Object.values(page.pageviews ?? {}).reduce<number>(
    (acc, v) => acc + (typeof v === "number" ? v : 0),
    0
  );
  const len = page.length ?? 0;
  const rawPop = views * 4.5 + Math.round(len / 65);
  const fameBonus = Math.min(28, Math.max(4, Math.floor(Math.log2(Math.max(12, rawPop)) * 2.35)));
  return 22 + fameBonus;
}

function wikiPagesToVerifiedPlaces(params: {
  pages: WikiRichEntry[];
  cityLabel: string;
  locale: Locale;
  anchorLat: number;
  anchorLng: number;
  maxDistKm: number;
}): VerifiedPlace[] {
  const { pages, cityLabel, locale, anchorLat, anchorLng, maxDistKm } = params;
  const cityLower = cityLabel.toLowerCase();
  const sorted = [...pages].sort((a, b) => computeWikiFameScore(b) - computeWikiFameScore(a));
  const out: VerifiedPlace[] = [];

  for (const page of sorted) {
    const coord = page.coordinates?.[0];
    if (!coord) continue;
    if (page.length !== undefined && page.length < 1100) continue;

    const title = page.title.trim();
    const titleLower = title.toLowerCase();
    const body = `${page.description ?? ""} ${page.extract ?? ""}`;

    if (
      title.length < 3 ||
      /^\d{4}\b/.test(title) ||
      /^(list of|timeline of|history of|geography of|economy of|demographics of|culture of)/i.test(
        title
      ) ||
      titleLower === cityLower ||
      titleLower.startsWith(`${cityLower},`) ||
      WIKI_NOISE_REGEX.test(`${title} ${ page.description ?? "" }`)
    ) {
      continue;
    }

    const dist = fastDistKm(anchorLat, anchorLng, coord.lat, coord.lon);
    if (dist > maxDistKm) continue;

    const category = classifyHeritageCategory(title, body);
    const fameScore = computeWikiFameScore(page);
    const isRuins = /(antik|ören|ruins|archaeolog|acropolis|akropol|höyük|kervansaray|manastır)/i.test(
      `${title} ${body}`
    );

    const editorialNote =
      cleanWikiExtract(page.extract, page.description) ??
      (locale === "tr"
        ? `${cityLabel} çevresinde tarihi ve kültürel önemiyle öne çıkan miras noktası.`
        : `Notable historic and cultural landmark near ${cityLabel}.`);

    const tip = buildActionableTip(category, title, body, locale);

    out.push({
      id: `mp-wiki-${page.pageid}`,
      name: title,
      category,
      editorialNote,
      tip,
      address: cityLabel,
      city: cityLabel,
      latitude: coord.lat,
      longitude: coord.lon,
      notabilityScore: fameScore + (isRuins ? 5 : 0),
      visitMinutes: defaultVisitMinutesFor(category, isRuins),
      verifiedBy: "wikipedia",
    });
  }

  return out;
}

// ============================================================================
// STEP 3: STAGE POOL HARVESTER (COMBINES VECTOR TILES + RICH WIKIPEDIA)
// ============================================================================

async function harvestStageGuidePool(params: {
  name: string;
  latitude: number;
  longitude: number;
  role: RouteStageRole;
  mode: CorridorStyle;
  locale: Locale;
  seedPlace?: VerifiedPlace;
}): Promise<{ places: VerifiedPlace[]; transitHubs: TransitHub[] }> {
  const { name, latitude, longitude, role, locale, seedPlace } = params;
  const isStandalone = role === "standalone";

  const cacheKey = `${name.toLowerCase()}::${latitude.toFixed(3)}::${longitude.toFixed(3)}::${
    isStandalone ? "tight" : "urban_core"
  }::${locale}`;
  const withSeed = (base: { places: VerifiedPlace[]; transitHubs: TransitHub[] }) => {
    if (
      seedPlace &&
      !base.places.some((p) => p.name.toLowerCase() === seedPlace.name.toLowerCase())
    ) {
      return { places: [seedPlace, ...base.places], transitHubs: base.transitHubs };
    }
    return base;
  };

  const cached = stagePoolCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return withSeed(cached);
  }

  const inflight = inflightStagePools.get(cacheKey);
  if (inflight) {
    return withSeed(await inflight);
  }

  const task = (async () => {
    const template = await getOpenFreeMapTemplate();
    const centerTile = latLonToTile(latitude, longitude, 14);
    // Crisp 3x3 z14 tile grid (9 tiles = ~5km x 5km downtown core) — fast (<350ms), zero suburban outskirts!
    const gridR = 1;

    const tiles: { z: number; x: number; y: number }[] = [];
    for (let dx = -gridR; dx <= gridR; dx++) {
      for (let dy = -gridR; dy <= gridR; dy++) {
        tiles.push({ z: 14, x: centerTile.x + dx, y: centerTile.y + dy });
      }
    }

    const wikiRadiusKm = isStandalone ? 2.2 : 3.4;

    const [decodedTiles, wikiEn, wikiTr] = await Promise.all([
      Promise.all(tiles.map((t) => fetchAndDecodePoiTile(template, t, locale, name))),
      fetchWikipediaRichNear({ latitude, longitude, radiusKm: wikiRadiusKm, lang: "en" }),
      locale === "tr"
        ? fetchWikipediaRichNear({ latitude, longitude, radiusKm: wikiRadiusKm, lang: "tr" })
        : Promise.resolve([]),
    ]);

    const orderedWikiPages = locale === "tr" ? [...wikiTr, ...wikiEn] : wikiEn;
    const wikiPlaces = wikiPagesToVerifiedPlaces({
      pages: orderedWikiPages,
      cityLabel: name,
      locale,
      anchorLat: latitude,
      anchorLng: longitude,
      maxDistKm: isStandalone ? 2.8 : 4.5,
    });

    const tilePlaces: VerifiedPlace[] = [];
    const transitHubs: TransitHub[] = [];
    const seenTransit = new Set<string>();

    for (const d of decodedTiles) {
      for (const p of d.places) {
        const distFromCenter = fastDistKm(latitude, longitude, p.latitude, p.longitude);
        if (distFromCenter > (isStandalone ? 2.8 : 4.8)) continue;
        tilePlaces.push({
          ...p,
          city: name,
          address: name,
          visitMinutes: p.visitMinutes ?? defaultVisitMinutesFor(p.category),
        });
      }
      for (const h of d.transitHubs) {
        if (fastDistKm(latitude, longitude, h.latitude, h.longitude) > 5.2) continue;
        const tKey = `${h.kind}:${h.name.toLowerCase()}:${Math.round(h.latitude * 200)}`;
        if (seenTransit.has(tKey)) continue;
        seenTransit.add(tKey);
        transitHubs.push(h);
        if (transitHubs.length >= 110) break;
      }
    }

    const combined = [...wikiPlaces, ...tilePlaces];
    const seenNames = new Set<string>();
    const unique: VerifiedPlace[] = [];

    for (const item of combined) {
      const normName = item.name
        .toLowerCase()
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/\s+/g, " ")
        .trim();
      if (seenNames.has(normName)) continue;

      // Fine 28m dedup so neighboring world-class museums/landmarks on the same historic square are ALL preserved!
      const duplicateSpot = unique.some(
        (u) =>
          u.category === item.category &&
          fastDistKm(u.latitude, u.longitude, item.latitude, item.longitude) < 0.028
      );
      if (duplicateSpot) continue;

      seenNames.add(normName);
      unique.push(item);
    }

    if (unique.length === 0) {
      unique.push({
        id: `mp-anchor-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
        name: locale === "tr" ? `${name} Kent Merkezi` : `${name} Historic Center`,
        category: "must_see",
        editorialNote:
          locale === "tr"
            ? `${name} güzergahının merkezi buluşma ve şehir içi keşif başlangıç noktası.`
            : `Central town square and exploration anchor of ${name}.`,
        tip:
          locale === "tr"
            ? "Ana meydan çevresindeki yerel dükkan ve sokak dokusunu yürüyerek keşfet."
            : "Stroll around the main town square and surrounding local streets.",
        address: name,
        city: name,
        latitude,
        longitude,
        notabilityScore: 20,
        visitMinutes: 30,
        verifiedBy: "osm",
      });
    }

    const stored = { places: unique, transitHubs };
    putBounded(
      stagePoolCache,
      cacheKey,
      { expiresAt: Date.now() + 30 * 60_000, ...stored },
      180
    );
    return stored;
  })();

  inflightStagePools.set(cacheKey, task);
  try {
    return withSeed(await task);
  } finally {
    inflightStagePools.delete(cacheKey);
  }
}

// ============================================================================
// STEP 4: CORRIDOR DISCOVERY PER LEG (CITIES + FAMOUS STANDALONE GEMS)
// ============================================================================

interface CandidateStageNode {
  id: string;
  name: string;
  role: RouteStageRole;
  latitude: number;
  longitude: number;
  rank: number;
  fameScore: number;
  alongT: number; // 0..1 along leg
  distToPrimaryKm: number;
  signedLateralKm: number; // < 0 left/west/north flank, > 0 right/east/south flank
  seedPlace?: VerifiedPlace;
}

interface LegWorld {
  from: GeocodedLocation;
  to: GeocodedLocation;
  straightKm: number;
  primaryRoad: RawOsrmRoute;
  osrmAltRoads: RawOsrmRoute[];
  majorCities: CandidateStageNode[];
  mediumCities: CandidateStageNode[];
  standaloneGems: CandidateStageNode[];
  flankPivots: {
    left: { name: string; latitude: number; longitude: number } | null;
    right: { name: string; latitude: number; longitude: number } | null;
  };
}

async function discoverLegWorld(params: {
  from: GeocodedLocation;
  to: GeocodedLocation;
  allMandatoryStops: GeocodedLocation[];
  mode: CorridorStyle;
  locale: Locale;
}): Promise<LegWorld | null> {
  const { from, to, allMandatoryStops, mode, locale } = params;
  const straightKm = haversineKm(from.latitude, from.longitude, to.latitude, to.longitude);

  const osrmRoutes = await queryOsrmProfile([from, to], "driving", true, true, 9500);
  if (osrmRoutes.length === 0) return null;

  const primaryRoad = osrmRoutes[0];
  const osrmAltRoads = osrmRoutes.slice(1);
  const roadIndex = createRouteSpatialIndex(primaryRoad.geometry.coordinates);

  const template = await getOpenFreeMapTemplate();

  // Compute generous corridor + both flanks bounding box
  let minLat = Math.min(from.latitude, to.latitude);
  let maxLat = Math.max(from.latitude, to.latitude);
  let minLng = Math.min(from.longitude, to.longitude);
  let maxLng = Math.max(from.longitude, to.longitude);

  const step = Math.max(1, Math.floor(primaryRoad.geometry.coordinates.length / 60));
  for (let i = 0; i < primaryRoad.geometry.coordinates.length; i += step) {
    const [lng, lat] = primaryRoad.geometry.coordinates[i];
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    if (lng < minLng) minLng = lng;
    if (lng > maxLng) maxLng = lng;
  }

  const padKm = Math.max(45, Math.min(220, straightKm * 0.34));
  const avgLat = (minLat + maxLat) * 0.5;
  const cosLat = Math.max(0.25, Math.cos((avgLat * Math.PI) / 180));
  const padLat = padKm / 111.32;
  const padLng = padLat / cosLat;

  const discZoom = straightKm > 1400 ? 7 : straightKm > 380 ? 8 : 9;
  const tl = latLonToTile(Math.min(80, maxLat + padLat), Math.max(-179, minLng - padLng), discZoom);
  const br = latLonToTile(Math.max(-80, minLat - padLat), Math.min(179, maxLng + padLng), discZoom);

  const rawTiles: { z: number; x: number; y: number }[] = [];
  for (let x = tl.x; x <= br.x; x++) {
    for (let y = tl.y; y <= br.y; y++) {
      rawTiles.push({ z: discZoom, x, y });
    }
  }

  let tiles = rawTiles;
  if (tiles.length > 40) {
    const tStep = tiles.length / 40;
    tiles = Array.from({ length: 40 }, (_, i) => tiles[Math.floor(i * tStep)]);
  }

  const settlements = await discoverSettlementsFromZ9Tiles(template, tiles, locale);

  // Directed chord A -> B for signed flank (+ / -) and monotonic progress check
  const ax = from.longitude * cosLat * 111.32;
  const ay = from.latitude * 111.32;
  const bx = to.longitude * cosLat * 111.32;
  const by = to.latitude * 111.32;
  const abLen = Math.max(1, Math.hypot(bx - ax, by - ay));
  const ux = (bx - ax) / abLen;
  const uy = (by - ay) / abLen;

  const mandatoryNames = new Set(allMandatoryStops.map((s) => s.name.toLowerCase()));
  const minEndpointBufferKm = Math.max(24, Math.min(42, straightKm * 0.16));
  const maxCorridorLateralKm = Math.max(48, Math.min(210, straightKm * 0.34));

  const majorCities: CandidateStageNode[] = [];
  const mediumCities: CandidateStageNode[] = [];
  const allFlankTowns: Array<DiscoveredSettlement & { signedLateralKm: number; distToPrimaryKm: number; alongT: number }> = [];

  for (const s of settlements) {
    if (s.kind === "village") continue;
    const sLower = s.name.toLowerCase();
    if (mandatoryNames.has(sLower)) continue;

    const nearMandatory = allMandatoryStops.some(
      (ms) => fastDistKm(ms.latitude, ms.longitude, s.latitude, s.longitude) < minEndpointBufferKm
    );
    if (nearMandatory) continue;

    const px = s.longitude * cosLat * 111.32;
    const py = s.latitude * 111.32;
    const chordT = ((px - ax) * ux + (py - ay) * uy) / abLen;
    if (chordT < 0.06 || chordT > 0.94) continue;

    const signedLateralKm = (px - ax) * -uy + (py - ay) * ux;
    const rm = roadIndex.query(s.latitude, s.longitude);
    const distToPrimaryKm = rm.distanceKm < 900 ? rm.distanceKm : Math.abs(signedLateralKm);
    if (distToPrimaryKm > maxCorridorLateralKm) continue;

    const alongT = rm.distanceKm < 900 ? rm.progress : chordT;

    allFlankTowns.push({
      ...s,
      signedLateralKm,
      distToPrimaryKm,
      alongT,
    });

    // Major Cities: OpenMapTiles assigns rank 2..9 to major cities like Amsterdam, Frankfurt, Dortmund, Cologne, Düsseldorf, Bursa, Antalya!
    const isMajor = s.kind === "city" && s.rank <= 9;
    const isMedium =
      !isMajor &&
      ((s.kind === "city" && s.rank <= 12) || (s.kind === "town" && s.rank <= 9));

    if (!isMajor && !isMedium) continue;

    const fameScore =
      (s.kind === "city" ? 46 : 28) + Math.max(0, (12 - s.rank) * 3.2);

    const node: CandidateStageNode = {
      id: `city-${sLower.replace(/[^a-z0-9]+/g, "-")}-${Math.round(s.latitude * 10)}`,
      name: s.name,
      role: isMajor ? "major_city" : "medium_city",
      latitude: s.latitude,
      longitude: s.longitude,
      rank: s.rank,
      fameScore,
      alongT,
      distToPrimaryKm,
      signedLateralKm,
    };

    if (isMajor) majorCities.push(node);
    else mediumCities.push(node);
  }

  // Deduplicate nearby settlements within 22 km keeping higher fameScore
  const dedupNodes = (list: CandidateStageNode[], minSepKm: number): CandidateStageNode[] => {
    const sorted = [...list].sort((a, b) => b.fameScore - a.fameScore);
    const out: CandidateStageNode[] = [];
    for (const item of sorted) {
      if (
        out.some(
          (x) => fastDistKm(x.latitude, x.longitude, item.latitude, item.longitude) < minSepKm
        )
      ) {
        continue;
      }
      out.push(item);
    }
    return out.sort((a, b) => a.alongT - b.alongT);
  };

  const cleanMajor = dedupNodes(majorCities, 28);
  const cleanMedium = dedupNodes(
    mediumCities.filter(
      (m) =>
        !cleanMajor.some(
          (maj) => fastDistKm(maj.latitude, maj.longitude, m.latitude, m.longitude) < 24
        )
    ),
    20
  );

  // Pick left/right highway-shaping pivots (~16-55 km off primary road near middle of leg) for Direct Mode alternatives
  const pickPivot = (side: -1 | 1) => {
    const pool = allFlankTowns
      .filter(
        (t) =>
          t.alongT >= 0.25 &&
          t.alongT <= 0.75 &&
          t.distToPrimaryKm >= 14 &&
          t.distToPrimaryKm <= Math.max(42, Math.min(95, straightKm * 0.28)) &&
          (side === -1 ? t.signedLateralKm < -6 : t.signedLateralKm > 6)
      )
      .sort((a, b) => {
        const sA = (a.kind === "city" ? 30 : 15) - a.rank * 2 - Math.abs(a.alongT - 0.5) * 20;
        const sB = (b.kind === "city" ? 30 : 15) - b.rank * 2 - Math.abs(b.alongT - 0.5) * 20;
        return sB - sA;
      });

    if (pool[0]) {
      return {
        name: pool[0].name,
        latitude: pool[0].latitude,
        longitude: pool[0].longitude,
      };
    }

    // Only use real road-connected settlements as flank pivots (never water/wilderness coordinates!)
    const broader = allFlankTowns
      .filter(
        (t) =>
          t.alongT >= 0.2 &&
          t.alongT <= 0.8 &&
          t.distToPrimaryKm >= 10 &&
          (side === -1 ? t.signedLateralKm < -3 : t.signedLateralKm > 3)
      )
      .sort((a, b) => a.rank - b.rank);
    if (broader[0]) {
      return {
        name: broader[0].name,
        latitude: broader[0].latitude,
        longitude: broader[0].longitude,
      };
    }
    return null;
  };

  // Discover Famous Standalone Places, Ancient Ruins (Ören Yerleri), Museums & Local Gems for Detailed & Wander modes!
  const standaloneGems: CandidateStageNode[] = [];
  if (mode !== "direct" && straightKm >= 35) {
    const sampleCount = Math.max(2, Math.min(6, Math.round(straightKm / 120) + 1));
    const roadSamples = sampleRouteCoordinates(primaryRoad.geometry.coordinates, sampleCount);

    const searchAnchors: Array<{ latitude: number; longitude: number; radiusKm: number }> =
      roadSamples.map((s) => ({
        latitude: s.latitude,
        longitude: s.longitude,
        radiusKm: mode === "wander" ? Math.min(65, Math.max(28, straightKm * 0.18)) : 32,
      }));

    // In Wander mode, also add 2 flank discovery anchors so scenic detours find off-highway ruins, canyons & museums!
    if (mode === "wander" && straightKm >= 110) {
      const flankOffsetKm = Math.min(55, Math.max(25, straightKm * 0.16));
      for (const side of [-1, 1] as const) {
        const midLat = (from.latitude + to.latitude) * 0.5 + (ux * flankOffsetKm * side) / 111.32;
        const midLng =
          (from.longitude + to.longitude) * 0.5 + (-uy * flankOffsetKm * side) / (111.32 * cosLat);
        searchAnchors.push({ latitude: midLat, longitude: midLng, radiusKm: 42 });
      }
    }

    const wikiBatches = await runWithConcurrency(searchAnchors.slice(0, 8), 4, async (anc) => {
      const [enP, trP] = await Promise.all([
        fetchWikipediaRichNear({
          latitude: anc.latitude,
          longitude: anc.longitude,
          radiusKm: anc.radiusKm,
          lang: "en",
        }),
        locale === "tr"
          ? fetchWikipediaRichNear({
              latitude: anc.latitude,
              longitude: anc.longitude,
              radiusKm: anc.radiusKm,
              lang: "tr",
            })
          : Promise.resolve([]),
      ]);
      return locale === "tr" ? [...trP, ...enP] : enP;
    });

    const flatPages = wikiBatches.flat();
    const candidatePlaces = wikiPagesToVerifiedPlaces({
      pages: flatPages,
      cityLabel: `${from.name} – ${to.name}`,
      locale,
      anchorLat: (from.latitude + to.latitude) * 0.5,
      anchorLng: (from.longitude + to.longitude) * 0.5,
      maxDistKm: straightKm * 0.72 + 45,
    });

    const minFameForStandalone = mode === "detailed" ? 36 : 27;
    const maxRoadDistForStandalone =
      mode === "detailed"
        ? Math.min(42, Math.max(22, straightKm * 0.16))
        : Math.min(85, Math.max(36, straightKm * 0.28));

    const allKnownCities = [...allMandatoryStops, ...cleanMajor, ...cleanMedium];

    for (const wp of candidatePlaces) {
      if ((wp.notabilityScore ?? 0) < minFameForStandalone) continue;

      // Must be genuinely standalone (> 9 km from any mandatory/major/medium city center; otherwise that city's pool already includes it!)
      const insideKnownCity = allKnownCities.some(
        (c) => fastDistKm(c.latitude, c.longitude, wp.latitude, wp.longitude) < 9.5
      );
      if (insideKnownCity) continue;

      const px = wp.longitude * cosLat * 111.32;
      const py = wp.latitude * 111.32;
      const chordT = ((px - ax) * ux + (py - ay) * uy) / abLen;
      if (chordT < 0.07 || chordT > 0.93) continue;

      const signedLateralKm = (px - ax) * -uy + (py - ay) * ux;
      const rm = roadIndex.query(wp.latitude, wp.longitude);
      const distToPrimaryKm = rm.distanceKm < 900 ? rm.distanceKm : Math.abs(signedLateralKm);
      if (distToPrimaryKm > maxRoadDistForStandalone) continue;

      standaloneGems.push({
        id: `gem-${wp.id}`,
        name: wp.name,
        role: "standalone",
        latitude: wp.latitude,
        longitude: wp.longitude,
        rank: 4,
        fameScore: (wp.notabilityScore ?? 30) + 6,
        alongT: rm.distanceKm < 900 ? rm.progress : chordT,
        distToPrimaryKm,
        signedLateralKm,
        seedPlace: wp,
      });
    }
  }

  const cleanGems = dedupNodes(standaloneGems, 18).slice(0, 14);

  return {
    from,
    to,
    straightKm,
    primaryRoad,
    osrmAltRoads,
    majorCities: cleanMajor,
    mediumCities: cleanMedium,
    standaloneGems: cleanGems,
    flankPivots: {
      left: pickPivot(-1),
      right: pickPivot(1),
    },
  };
}

// ============================================================================
// STEP 5: 3-MODE MULTI-ALTERNATIVE BLUEPRINT PLANNER
// ============================================================================

interface PlannedLegTransition {
  intermediateNodes: CandidateStageNode[];
  shapingVia?: { latitude: number; longitude: number }; // Optional road-shaping pivot when 0 intermediate cities are entered
}

interface RouteBlueprint {
  id: string;
  labelKey: RouteOption["labelKey"];
  customTitle?: string;
  customDescription?: string;
  mandatoryStops: GeocodedLocation[];
  legPlans: PlannedLegTransition[];
}

function selectProgressiveBandNodes(params: {
  pool: CandidateStageNode[];
  targetCount: number;
  flankBias: "center" | "left" | "right" | "s_curve";
  penalizeIds: Set<string>;
  from: GeocodedLocation;
  to: GeocodedLocation;
}): CandidateStageNode[] {
  const { pool, targetCount, flankBias, penalizeIds, from, to } = params;
  if (pool.length === 0 || targetCount <= 0) return [];

  const chosen: CandidateStageNode[] = [];
  const bandWidth = 0.84 / targetCount;

  for (let b = 0; b < targetCount; b++) {
    const tMin = 0.08 + b * bandWidth;
    const tMax = tMin + bandWidth + 0.04;

    const candidates = pool.filter((cand) => {
      if (cand.alongT < tMin || cand.alongT > tMax) return false;
      if (flankBias === "left" && cand.signedLateralKm > 14) return false;
      if (flankBias === "right" && cand.signedLateralKm < -14) return false;
      return true;
    });

    const scored = candidates
      .map((cand) => {
        let s = cand.fameScore;
        if (penalizeIds.has(cand.id)) s -= 18;

        if (flankBias === "center") {
          s -= cand.distToPrimaryKm * 0.42;
        } else if (flankBias === "left") {
          s += Math.min(18, Math.max(0, -cand.signedLateralKm * 0.35)) - cand.distToPrimaryKm * 0.14;
        } else if (flankBias === "right") {
          s += Math.min(18, Math.max(0, cand.signedLateralKm * 0.35)) - cand.distToPrimaryKm * 0.14;
        } else {
          // Smooth S-curve: gentle preference for rich detours without harsh cross-highway jumps
          const prevLat = chosen.length > 0 ? chosen[chosen.length - 1].signedLateralKm : 0;
          const lateralJump = Math.abs(cand.signedLateralKm - prevLat);
          s += Math.min(14, cand.distToPrimaryKm * 0.22) - Math.max(0, lateralJump - 35) * 0.45;
        }

        return { cand, s };
      })
      .sort((a, bItem) => bItem.s - a.s);

    for (const { cand } of scored) {
      const minNodeGapKm = targetCount >= 6 ? 14 : 20;
      const prev = chosen[chosen.length - 1];
      if (prev) {
        if (cand.alongT <= prev.alongT + 0.025) continue;
        if (fastDistKm(prev.latitude, prev.longitude, cand.latitude, cand.longitude) < minNodeGapKm) continue;
        // Strict forward progress toward destination `to`: never move backward away from `to`!
        const prevDistToEnd = fastDistKm(prev.latitude, prev.longitude, to.latitude, to.longitude);
        const candDistToEnd = fastDistKm(cand.latitude, cand.longitude, to.latitude, to.longitude);
        if (candDistToEnd > prevDistToEnd + 4) continue;
      } else {
        const startDistToEnd = fastDistKm(from.latitude, from.longitude, to.latitude, to.longitude);
        const candDistToEnd = fastDistKm(cand.latitude, cand.longitude, to.latitude, to.longitude);
        if (candDistToEnd > startDistToEnd + 14) continue;
      }

      chosen.push(cand);
      break;
    }
  }

  return chosen;
}

async function buildBlueprintsForMode(params: {
  mode: CorridorStyle;
  ordering: StopOrderingResult;
  legWorlds: LegWorld[];
  locale: Locale;
}): Promise<RouteBlueprint[]> {
  const { mode, ordering, legWorlds, locale } = params;
  const { economicalStops, userOrderedStops, wasReordered } = ordering;
  const totalStraightKm = legWorlds.reduce((acc, w) => acc + w.straightKm, 0);

  // ==========================================================================
  // MODE 1: DIRECT ("1. Direkt Mod")
  // - Enters intermediate cities ONLY if they are major worth-seeing cities (`major_city`)
  //   right on or very close to that specific road (`<= 16 km`)!
  // - Otherwise goes DIRECTLY from user point to user point!
  // - Always builds 2–3 genuine Direct Alternatives!
  // ==========================================================================
  if (mode === "direct") {
    const blueprints: RouteBlueprint[] = [];

    const majorOnPolyline = (
      leg: LegWorld,
      coords: [number, number][],
      maxOnRouteKm = 16.5,
      excludeIds?: Set<string>
    ): CandidateStageNode[] => {
      const idx = createRouteSpatialIndex(coords);
      const maxPerLeg = Math.max(1, Math.min(4, Math.floor(leg.straightKm / 185) + 1));
      const hits = leg.majorCities
        .filter((c) => c.rank <= 7 && !excludeIds?.has(c.id))
        .map((c) => ({ c, m: idx.query(c.latitude, c.longitude) }))
        .filter(({ m }) => m.distanceKm <= maxOnRouteKm)
        .sort((a, b) => b.c.fameScore - a.c.fameScore)
        .slice(0, maxPerLeg)
        .map(({ c, m }) => ({ ...c, alongT: m.progress }))
        .sort((a, b) => a.alongT - b.alongT);

      const monotonic: CandidateStageNode[] = [];
      for (const h of hits) {
        const prev = monotonic[monotonic.length - 1];
        if (
          prev &&
          fastDistKm(prev.latitude, prev.longitude, leg.to.latitude, leg.to.longitude) <=
            fastDistKm(h.latitude, h.longitude, leg.to.latitude, leg.to.longitude) + 5
        ) {
          continue;
        }
        monotonic.push(h);
      }
      return monotonic;
    };

    // Blueprint 1: Primary Shortest / Economical Direct Route
    const primaryLegPlans = legWorlds.map((leg) => ({
      intermediateNodes: majorOnPolyline(leg, leg.primaryRoad.geometry.coordinates, 16.5),
    }));
    const usedInPrimaryDirect = new Set(
      primaryLegPlans.flatMap((lp) => lp.intermediateNodes.map((n) => n.id))
    );

    blueprints.push({
      id: "direct-0",
      labelKey: wasReordered ? "optimized" : "primary",
      customTitle: wasReordered
        ? locale === "tr"
          ? "En Tasarruflu Direkt Hat"
          : "Shortest Economical Direct"
        : locale === "tr"
        ? "Ana Direkt Hat"
        : "Primary Direct Route",
      mandatoryStops: economicalStops,
      legPlans: primaryLegPlans,
    });

    // Blueprint 2: Alternative Direct Corridor (distinct major cities or parallel highway)
    const alt1LegPlans: PlannedLegTransition[] = await Promise.all(
      legWorlds.map(async (leg) => {
        if (leg.osrmAltRoads[0]) {
          const majors = majorOnPolyline(
            leg,
            leg.osrmAltRoads[0].geometry.coordinates,
            16.5,
            usedInPrimaryDirect
          );
          if (majors.length > 0) {
            return { intermediateNodes: majors };
          }
          const midCoord =
            leg.osrmAltRoads[0].geometry.coordinates[
              Math.floor(leg.osrmAltRoads[0].geometry.coordinates.length / 2)
            ];
          return {
            intermediateNodes: [],
            shapingVia: midCoord ? { latitude: midCoord[1], longitude: midCoord[0] } : undefined,
          };
        }

        if (leg.flankPivots.left) {
          const viaRes = await queryOsrmProfile(
            [leg.from, leg.flankPivots.left, leg.to],
            "driving",
            false,
            false,
            5500
          );
          if (viaRes[0] && viaRes[0].distance <= leg.primaryRoad.distance * 1.32) {
            const majors = majorOnPolyline(
              leg,
              viaRes[0].geometry.coordinates,
              17,
              usedInPrimaryDirect
            );
            return {
              intermediateNodes: majors,
              shapingVia: majors.length === 0 ? leg.flankPivots.left : undefined,
            };
          }
        }

        return { intermediateNodes: [] };
      })
    );

    blueprints.push({
      id: "direct-1",
      labelKey: "alternative",
      customTitle:
        locale === "tr" ? "Alternatif Direkt Koridor" : "Alternative Direct Corridor",
      mandatoryStops: economicalStops,
      legPlans: alt1LegPlans,
    });

    // Blueprint 3: User's Written Order (if N >= 3 and reordered), OR Non-Stop Direct (if Primary entered cities), OR Right-Flank Direct Corridor
    if (wasReordered) {
      blueprints.push({
        id: "direct-2",
        labelKey: "ordered",
        customTitle:
          locale === "tr" ? "Yazdığın Sıra · Direkt Hat" : "Your Stop Order · Direct",
        mandatoryStops: userOrderedStops,
        legPlans: userOrderedStops.slice(0, -1).map(() => ({ intermediateNodes: [] })),
      });
    } else if (usedInPrimaryDirect.size > 0) {
      blueprints.push({
        id: "direct-2",
        labelKey: "east",
        customTitle:
          locale === "tr"
            ? "Ara Şehirsiz Doğrudan Ekspres"
            : "Non-Stop Express Direct",
        mandatoryStops: economicalStops,
        legPlans: legWorlds.map(() => ({ intermediateNodes: [] })),
      });
    } else {
      const alt2LegPlans: PlannedLegTransition[] = await Promise.all(
        legWorlds.map(async (leg) => {
          if (leg.flankPivots.right) {
            const viaRes = await queryOsrmProfile(
              [leg.from, leg.flankPivots.right, leg.to],
              "driving",
              false,
              false,
              5500
            );
            if (viaRes[0] && viaRes[0].distance <= leg.primaryRoad.distance * 1.34) {
              const majors = majorOnPolyline(leg, viaRes[0].geometry.coordinates, 17);
              return {
                intermediateNodes: majors,
                shapingVia: majors.length === 0 ? leg.flankPivots.right : undefined,
              };
            }
          }
          return { intermediateNodes: [] };
        })
      );

      blueprints.push({
        id: "direct-2",
        labelKey: "east",
        customTitle:
          locale === "tr" ? "Doğu / Güney Direkt Hat" : "Secondary Direct Corridor",
        mandatoryStops: economicalStops,
        legPlans: alt2LegPlans,
      });
    }

    return blueprints;
  }

  // ==========================================================================
  // MODE 2 ("detailed") & MODE 3 ("wander" — Geze Tozma)
  // Generates 3 genuinely distinct corridor alternatives!
  // ==========================================================================
  const maxTotalIntermediate = mode === "detailed" ? 9 : 14;
  const usedAcrossAlts = new Set<string>();

  const specs: Array<{
    id: string;
    labelKey: RouteOption["labelKey"];
    flank: "center" | "left" | "right" | "s_curve";
    titleTr: string;
    titleEn: string;
  }> =
    mode === "detailed"
      ? [
          {
            id: "detailed-0",
            labelKey: "primary",
            flank: "center",
            titleTr: "Ana Detaylı Kültür Rotası",
            titleEn: "Primary Detailed Route",
          },
          {
            id: "detailed-1",
            labelKey: "west",
            flank: "left",
            titleTr: "Alternatif Detaylı · Kuzey/Batı",
            titleEn: "Detailed Alt · West/North",
          },
          {
            id: "detailed-2",
            labelKey: "east",
            flank: "right",
            titleTr: "Alternatif Detaylı · Güney/Doğu",
            titleEn: "Detailed Alt · East/South",
          },
        ]
      : [
          {
            id: "wander-0",
            labelKey: "scenic",
            flank: "s_curve",
            titleTr: "Geze Tozma · Tarih, Ören & Lezzet",
            titleEn: "Grand Wander · Ruins & Food",
          },
          {
            id: "wander-1",
            labelKey: "west",
            flank: "left",
            titleTr: "Geze Tozma · Kuzey/Batı Kıvrımı",
            titleEn: "Grand Wander · West/North Curve",
          },
          {
            id: "wander-2",
            labelKey: "east",
            flank: "right",
            titleTr: "Geze Tozma · Güney/Doğu Kıvrımı",
            titleEn: "Grand Wander · East/South Curve",
          },
        ];

  const blueprints: RouteBlueprint[] = [];

  for (const spec of specs) {
    const legPlans: PlannedLegTransition[] = [];

    for (const leg of legWorlds) {
      const legShare = leg.straightKm / Math.max(1, totalStraightKm);
      const rawTarget =
        mode === "detailed"
          ? leg.straightKm < 80
            ? 1
            : leg.straightKm < 230
            ? 2
            : leg.straightKm < 550
            ? 4
            : 5
          : leg.straightKm < 80
          ? 2
          : leg.straightKm < 230
          ? 4
          : leg.straightKm < 550
          ? 7
          : 9;

      const capForLeg = Math.max(
        1,
        Math.min(rawTarget, Math.ceil(maxTotalIntermediate * Math.max(0.25, legShare)))
      );

      const maxLateralKm =
        mode === "detailed"
          ? Math.min(58, Math.max(24, leg.straightKm * 0.2))
          : Math.min(95, Math.max(38, leg.straightKm * 0.3));

      const pool = [
        ...leg.majorCities,
        ...leg.mediumCities,
        ...leg.standaloneGems,
      ].filter((c) => c.distToPrimaryKm <= maxLateralKm);

      const picked = selectProgressiveBandNodes({
        pool,
        targetCount: capForLeg,
        flankBias: spec.flank,
        penalizeIds: usedAcrossAlts,
        from: leg.from,
        to: leg.to,
      });

      for (const p of picked) usedAcrossAlts.add(p.id);

      // If sparse region had 0 intermediate towns on a left/right alt, use highway pivot so the alt still takes a distinct road!
      const shapingVia =
        picked.length === 0
          ? spec.flank === "left"
            ? leg.flankPivots.left ?? undefined
            : spec.flank === "right"
            ? leg.flankPivots.right ?? undefined
            : undefined
          : undefined;

      legPlans.push({ intermediateNodes: picked, shapingVia });
    }

    blueprints.push({
      id: spec.id,
      labelKey: spec.labelKey,
      customTitle: locale === "tr" ? spec.titleTr : spec.titleEn,
      mandatoryStops: economicalStops,
      legPlans,
    });
  }

  return blueprints;
}

// ============================================================================
// STEP 6: STAGE CURATION & DIRECTIONAL ENTRY->EXIT TSP ORDERING
// ============================================================================

function getTargetStopConfig(
  mode: CorridorStyle,
  role: RouteStageRole,
  urbanPoolSize: number
): { count: number; maxRadiusKm: number; categoryCycle: CategoryId[] } {
  const isMandatory =
    role === "origin" || role === "destination" || role === "mandatory_stop";
  const effectiveRole: RouteStageRole =
    role === "medium_city" && urbanPoolSize >= 28 ? "major_city" : role;

  if (mode === "direct") {
    return {
      count: isMandatory ? 8 : 6,
      maxRadiusKm: isMandatory ? 2.1 : 1.8,
      categoryCycle: [
        "must_see",
        "must_see",
        "museum",
        "viewpoint",
        "eat",
        "must_see",
        "shopping",
        "drink",
      ],
    };
  }

  if (mode === "detailed") {
    if (effectiveRole === "standalone") {
      return {
        count: 2,
        maxRadiusKm: 1.5,
        categoryCycle: ["must_see", "museum", "viewpoint"],
      };
    }
    if (effectiveRole === "medium_city") {
      return {
        count: 8,
        maxRadiusKm: 2.2,
        categoryCycle: [
          "must_see",
          "museum",
          "eat",
          "must_see",
          "viewpoint",
          "shopping",
          "drink",
          "museum",
        ],
      };
    }
    if (effectiveRole === "major_city") {
      return {
        count: 13,
        maxRadiusKm: 2.8,
        categoryCycle: [
          "must_see",
          "museum",
          "eat",
          "must_see",
          "viewpoint",
          "shopping",
          "museum",
          "drink",
          "must_see",
          "eat",
          "museum",
          "viewpoint",
          "must_see",
        ],
      };
    }
    return {
      count: 15,
      maxRadiusKm: 3.0,
      categoryCycle: [
        "must_see",
        "museum",
        "eat",
        "must_see",
        "viewpoint",
        "shopping",
        "drink",
        "museum",
        "must_see",
        "eat",
        "museum",
        "viewpoint",
        "must_see",
        "shopping",
        "eat",
      ],
    };
  }

  // MODE 3: "wander" (Geze Tozma — 15-19 central stops strictly inside compact ~3.3km downtown core!)
  if (effectiveRole === "standalone") {
    return {
      count: 3,
      maxRadiusKm: 1.8,
      categoryCycle: ["must_see", "museum", "eat", "viewpoint"],
    };
  }
  if (effectiveRole === "medium_city") {
    return {
      count: 10,
      maxRadiusKm: 2.5,
      categoryCycle: [
        "must_see",
        "museum",
        "eat",
        "must_see",
        "viewpoint",
        "shopping",
        "museum",
        "eat",
        "drink",
        "must_see",
      ],
    };
  }
  if (effectiveRole === "major_city") {
    return {
      count: 16,
      maxRadiusKm: 3.2,
      categoryCycle: [
        "must_see",
        "museum",
        "eat",
        "must_see",
        "viewpoint",
        "shopping",
        "museum",
        "eat",
        "drink",
        "must_see",
        "museum",
        "viewpoint",
        "eat",
        "shopping",
        "must_see",
        "museum",
      ],
    };
  }
  return {
    count: 19,
    maxRadiusKm: 3.5,
    categoryCycle: [
      "must_see",
      "museum",
      "eat",
      "must_see",
      "viewpoint",
      "shopping",
      "museum",
      "eat",
      "must_see",
      "drink",
      "museum",
      "viewpoint",
      "eat",
      "must_see",
      "shopping",
      "museum",
      "drink",
      "must_see",
      "eat",
    ],
  };
}

function selectAndOrderDirectionalStops(params: {
  pool: VerifiedPlace[];
  stageCenter: { latitude: number; longitude: number };
  prevAnchor: { latitude: number; longitude: number } | null;
  nextAnchor: { latitude: number; longitude: number } | null;
  mode: CorridorStyle;
  role: RouteStageRole;
  variantShift: number;
}): VerifiedPlace[] {
  const { pool, stageCenter, prevAnchor, nextAnchor, mode, role, variantShift } = params;
  const urbanCoreCount = pool.filter(
    (p) => fastDistKm(stageCenter.latitude, stageCenter.longitude, p.latitude, p.longitude) <= 3.6
  ).length;
  const cfg = getTargetStopConfig(mode, role, urbanCoreCount);

  const scoreItem = (p: VerifiedPlace) => {
    const dist = fastDistKm(
      stageCenter.latitude,
      stageCenter.longitude,
      p.latitude,
      p.longitude
    );
    const fame =
      (p.notabilityScore ?? 14) +
      (p.verifiedBy === "wikipedia" ? 7 : 0) +
      (p.verifiedBy === "curated" ? 10 : 0);
    return { p, dist, score: fame - dist * 2.1 };
  };

  let inRadius = pool
    .map(scoreItem)
    .filter((x) => x.dist <= cfg.maxRadiusKm)
    .sort((a, b) => b.score - a.score);

  // Strict hard urban limit: NEVER expand into distant suburbs or outside the city!
  if (inRadius.length < Math.min(cfg.count, pool.length)) {
    const hardCapKm = Math.min(4.8, cfg.maxRadiusKm * 1.18);
    inRadius = pool
      .map(scoreItem)
      .filter((x) => x.dist <= hardCapKm)
      .sort((a, b) => b.score - a.score);
  }

  if (inRadius.length === 0) {
    inRadius = pool
      .map(scoreItem)
      .sort((a, b) => a.dist - b.dist)
      .slice(0, Math.min(4, cfg.count));
  }

  const rawPicked: VerifiedPlace[] = [];
  const usedIds = new Set<string>();

  const canAdd = (cand: VerifiedPlace) => {
    if (usedIds.has(cand.id)) return false;
    return !rawPicked.some(
      (s) => fastDistKm(s.latitude, s.longitude, cand.latitude, cand.longitude) < 0.035
    );
  };

  if (inRadius[0]) {
    rawPicked.push(inRadius[0].p);
    usedIds.add(inRadius[0].p.id);
  }

  for (const desiredCat of cfg.categoryCycle) {
    if (rawPicked.length >= cfg.count) break;
    const catMatches = inRadius.filter((x) => x.p.category === desiredCat && canAdd(x.p));
    if (catMatches.length > 0) {
      const idx =
        variantShift > 0 && catMatches.length > 2 && rawPicked.length >= 3
          ? Math.min(catMatches.length - 1, variantShift % 2)
          : 0;
      const chosen = catMatches[idx].p;
      rawPicked.push(chosen);
      usedIds.add(chosen.id);
    }
  }

  for (const item of inRadius) {
    if (rawPicked.length >= cfg.count) break;
    if (!canAdd(item.p)) continue;
    rawPicked.push(item.p);
    usedIds.add(item.p.id);
  }

  // Prune isolated suburban/edge outliers (> 1.55 km from their nearest neighbor in the city tour)
  // so no single stop ever causes an absurd multi-kilometer detour!
  const picked =
    rawPicked.length >= 4
      ? rawPicked.filter((cand, idx) => {
          if (idx === 0) return true;
          let minNeighborKm = Infinity;
          for (let j = 0; j < rawPicked.length; j++) {
            if (j === idx) continue;
            const d = fastDistKm(
              cand.latitude,
              cand.longitude,
              rawPicked[j].latitude,
              rawPicked[j].longitude
            );
            if (d < minNeighborKm) minNeighborKm = d;
          }
          return minNeighborKm <= 1.15;
        })
      : rawPicked;

  if (picked.length <= 1) return picked;
  if (picked.length === 2) {
    if (prevAnchor) {
      const d0 = fastDistKm(prevAnchor.latitude, prevAnchor.longitude, picked[0].latitude, picked[0].longitude);
      const d1 = fastDistKm(prevAnchor.latitude, prevAnchor.longitude, picked[1].latitude, picked[1].longitude);
      return d1 < d0 ? [picked[1], picked[0]] : picked;
    }
    if (nextAnchor) {
      const d0 = fastDistKm(nextAnchor.latitude, nextAnchor.longitude, picked[0].latitude, picked[0].longitude);
      const d1 = fastDistKm(nextAnchor.latitude, nextAnchor.longitude, picked[1].latitude, picked[1].longitude);
      return d0 < d1 ? [picked[1], picked[0]] : picked;
    }
    return picked;
  }

  // Directional Entry -> Exit TSP:
  // Enters city from the stop facing `prevAnchor` and exits from the stop facing `nextAnchor`!
  let startIdx = 0;
  let endIdx = picked.length - 1;

  if (prevAnchor && nextAnchor) {
    let bestStartScore = Infinity;
    for (let i = 0; i < picked.length; i++) {
      const d = fastDistKm(
        prevAnchor.latitude,
        prevAnchor.longitude,
        picked[i].latitude,
        picked[i].longitude
      );
      if (d < bestStartScore) {
        bestStartScore = d;
        startIdx = i;
      }
    }

    let bestEndScore = Infinity;
    for (let i = 0; i < picked.length; i++) {
      if (i === startIdx) continue;
      const d = fastDistKm(
        nextAnchor.latitude,
        nextAnchor.longitude,
        picked[i].latitude,
        picked[i].longitude
      );
      if (d < bestEndScore) {
        bestEndScore = d;
        endIdx = i;
      }
    }

    const middle = picked.filter((_, idx) => idx !== startIdx && idx !== endIdx);
    return optimizeOrderTsp([picked[startIdx], ...middle, picked[endIdx]], {
      fixStart: true,
      fixEnd: true,
    });
  }

  if (!prevAnchor && nextAnchor) {
    // Origin city: finish at the stop closest to outgoing nextAnchor!
    let bestEndScore = Infinity;
    for (let i = 0; i < picked.length; i++) {
      const d = fastDistKm(
        nextAnchor.latitude,
        nextAnchor.longitude,
        picked[i].latitude,
        picked[i].longitude
      );
      if (d < bestEndScore) {
        bestEndScore = d;
        endIdx = i;
      }
    }
    // Start at the stop furthest from endStop so the tour sweeps cleanly across the city toward the highway exit!
    let bestStartDist = -1;
    for (let i = 0; i < picked.length; i++) {
      if (i === endIdx) continue;
      const d = fastDistKm(
        picked[endIdx].latitude,
        picked[endIdx].longitude,
        picked[i].latitude,
        picked[i].longitude
      );
      if (d > bestStartDist) {
        bestStartDist = d;
        startIdx = i;
      }
    }
    const middle = picked.filter((_, idx) => idx !== startIdx && idx !== endIdx);
    return optimizeOrderTsp([picked[startIdx], ...middle, picked[endIdx]], {
      fixStart: true,
      fixEnd: true,
    });
  }

  if (prevAnchor && !nextAnchor) {
    // Destination city: enter at the stop closest to incoming prevAnchor!
    let bestStartScore = Infinity;
    for (let i = 0; i < picked.length; i++) {
      const d = fastDistKm(
        prevAnchor.latitude,
        prevAnchor.longitude,
        picked[i].latitude,
        picked[i].longitude
      );
      if (d < bestStartScore) {
        bestStartScore = d;
        startIdx = i;
      }
    }
    const rest = picked.filter((_, idx) => idx !== startIdx);
    return optimizeOrderTsp([picked[startIdx], ...rest], {
      fixStart: true,
      fixEnd: false,
    });
  }

  return optimizeOrderTsp(picked);
}

// ============================================================================
// STEP 7: ZERO-GAP STREET + INTERCITY + FERRY STITCHER
// Guarantees mathematical `seg[i].end === seg[i+1].start` across 100% of legs!
// ============================================================================

function sameCoord(a: [number, number], b: [number, number]): boolean {
  return Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(a[1] - b[1]) < 1e-6;
}

function lockSegmentEndpoints(
  coords: [number, number][],
  exactStart: [number, number],
  exactEnd: [number, number]
): [number, number][] {
  if (coords.length === 0) return [exactStart, exactEnd];
  const out = [...coords];
  if (!sameCoord(out[0], exactStart)) {
    out.unshift(exactStart);
  } else {
    out[0] = exactStart;
  }
  if (!sameCoord(out[out.length - 1], exactEnd)) {
    out.push(exactEnd);
  } else {
    out[out.length - 1] = exactEnd;
  }
  return out;
}

function weldAllSegmentsEndToEnd(segments: RouteSegment[]): RouteSegment[] {
  if (segments.length <= 1) return segments;
  const out: RouteSegment[] = segments.map((s) => ({
    ...s,
    geometry: {
      type: "LineString" as const,
      coordinates: [...s.geometry.coordinates],
    },
  }));

  for (let i = 0; i < out.length - 1; i++) {
    const currCoords = out[i].geometry.coordinates;
    const nextCoords = out[i + 1].geometry.coordinates;
    if (currCoords.length === 0 || nextCoords.length === 0) continue;

    const endPt = currCoords[currCoords.length - 1];
    const nextStart = nextCoords[0];
    if (!sameCoord(endPt, nextStart)) {
      nextCoords.unshift([endPt[0], endPt[1]]);
    } else {
      nextCoords[0] = [endPt[0], endPt[1]];
    }
  }
  return out;
}

async function fetchCityChainOsrm(
  stops: VerifiedPlace[]
): Promise<RawOsrmRoute | null> {
  if (stops.length < 2) return null;
  const sig = stops
    .map((s) => `${s.latitude.toFixed(4)},${s.longitude.toFixed(4)}`)
    .join(";");

  const cached = cityChainRouteCache.get(sig);
  if (cached && Date.now() < cached.expiresAt) return cached.route;

  const inflight = inflightCityChains.get(sig);
  if (inflight) return inflight;

  const task = (async () => {
    const pts = stops.map((s) => ({ latitude: s.latitude, longitude: s.longitude }));
    const chunkSize = 18;
    const chunks: Array<Array<{ latitude: number; longitude: number }>> = [];
    for (let i = 0; i < pts.length - 1; i += chunkSize - 1) {
      const slice = pts.slice(i, Math.min(pts.length, i + chunkSize));
      if (slice.length >= 2) chunks.push(slice);
    }

    const chunkRoutes = await Promise.all(
      chunks.map(async (chunk) => {
        const footRes = await queryOsrmProfile(chunk, "foot", false, true, 4500);
        if (footRes[0]) return footRes[0];
        const driveRes = await queryOsrmProfile(chunk, "driving", false, true, 4500);
        return driveRes[0] ?? null;
      })
    );

    let route: RawOsrmRoute | null = null;
    if (chunkRoutes.every((r) => r !== null)) {
      const valid = chunkRoutes as RawOsrmRoute[];
      const allLegs = valid.flatMap((r) => r.legs ?? []);
      const allCoords: [number, number][] = [];
      let totalDist = 0;
      let totalDur = 0;
      for (const r of valid) {
        totalDist += r.distance;
        totalDur += r.duration;
        if (allCoords.length === 0) allCoords.push(...r.geometry.coordinates);
        else allCoords.push(...r.geometry.coordinates.slice(1));
      }
      route = {
        distance: totalDist,
        duration: totalDur,
        legs: allLegs,
        geometry: { type: "LineString", coordinates: allCoords },
      };
    }

    putBounded(
      cityChainRouteCache,
      sig,
      { expiresAt: Date.now() + 30 * 60_000, route },
      220
    );
    return route;
  })();

  inflightCityChains.set(sig, task);
  try {
    return await task;
  } finally {
    inflightCityChains.delete(sig);
  }
}

async function buildCityStageSegments(params: {
  stageId: string;
  stageName: string;
  stops: VerifiedPlace[];
  transitHubs: TransitHub[];
}): Promise<{
  segments: RouteSegment[];
  distanceKm: number;
  durationMinutes: number;
  usedTransit: boolean;
  usedTransitHubs: TransitHub[];
  arrivalTransitByStopIdx: Map<
    number,
    {
      mode: SegmentMode;
      fromStation: string;
      toStation: string;
      durationMinutes: number;
    }
  >;
}> {
  const { stageId, stageName, stops, transitHubs } = params;
  const arrivalTransitByStopIdx = new Map<
    number,
    {
      mode: SegmentMode;
      fromStation: string;
      toStation: string;
      durationMinutes: number;
    }
  >();
  if (stops.length < 2) {
    return {
      segments: [],
      distanceKm: 0,
      durationMinutes: 0,
      usedTransit: false,
      usedTransitHubs: [],
      arrivalTransitByStopIdx,
    };
  }

  const osrmRoute = await fetchCityChainOsrm(stops);
  const osrmLegs = osrmRoute?.legs ?? [];

  const findHubNear = (lat: number, lng: number, maxKm = 0.58) => {
    let best: TransitHub | null = null;
    let bestScore = -Infinity;
    let bestD = maxKm;
    for (const h of transitHubs) {
      const d = fastDistKm(lat, lng, h.latitude, h.longitude);
      if (d > maxKm) continue;
      const kindBonus =
        h.kind === "metro" ? 0.14 : h.kind === "tram" ? 0.1 : h.kind === "ferry" ? 0.08 : 0;
      const score = kindBonus - d;
      if (score > bestScore) {
        bestScore = score;
        best = h;
        bestD = d;
      }
    }
    return best ? { hub: best, distKm: bestD } : null;
  };

  const segments: RouteSegment[] = [];
  const usedHubMap = new Map<string, TransitHub>();
  let totalKm = 0;
  let totalMin = 0;
  let usedTransit = false;

  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i];
    const b = stops[i + 1];
    const exactA: [number, number] = [a.longitude, a.latitude];
    const exactB: [number, number] = [b.longitude, b.latitude];

    // Extract real street coordinates from OSRM leg `i`
    const leg = osrmLegs[i];
    const rawStepCoords: [number, number][] = [];
    if (leg?.steps && leg.steps.length > 0) {
      for (const st of leg.steps) {
        const c = st.geometry?.coordinates;
        if (!c || c.length === 0) continue;
        if (rawStepCoords.length === 0) rawStepCoords.push(...c);
        else rawStepCoords.push(...c.slice(1));
      }
    }

    const straightKm = fastDistKm(a.latitude, a.longitude, b.latitude, b.longitude);
    const streetWalkKm =
      leg && leg.distance > 0 ? leg.distance / 1000 : straightKm * 1.25;

    // Smart "When Needed" Public Transit (~1km+ hop across downtown)
    const shouldTryTransit = straightKm >= 0.88 || streetWalkKm >= 1.1;
    const nearA = shouldTryTransit ? findHubNear(a.latitude, a.longitude, 0.58) : null;
    const nearB = shouldTryTransit ? findHubNear(b.latitude, b.longitude, 0.58) : null;

    if (
      nearA &&
      nearB &&
      nearA.hub.id !== nearB.hub.id &&
      nearA.hub.name.toLowerCase() !== nearB.hub.name.toLowerCase()
    ) {
      const hubSpanKm = fastDistKm(
        nearA.hub.latitude,
        nearA.hub.longitude,
        nearB.hub.latitude,
        nearB.hub.longitude
      );

      if (hubSpanKm >= 0.55 && nearA.distKm + nearB.distKm < straightKm * 0.72) {
        const hubACoord: [number, number] = [nearA.hub.longitude, nearA.hub.latitude];
        const hubBCoord: [number, number] = [nearB.hub.longitude, nearB.hub.latitude];
        const rideMode: SegmentMode =
          nearA.hub.kind === "ferry" && nearB.hub.kind === "ferry"
            ? "ferry"
            : nearA.hub.kind === "metro" || nearB.hub.kind === "metro"
            ? "metro"
            : nearA.hub.kind === "tram" || nearB.hub.kind === "tram"
            ? "tram"
            : "train";
        const rideSpeed =
          rideMode === "metro"
            ? 30
            : rideMode === "train"
            ? 36
            : rideMode === "ferry"
            ? 18
            : 19;

        const w1Km = Math.max(0.04, Math.round(nearA.distKm * 1.2 * 100) / 100);
        const w1Min = Math.max(1, Math.round((w1Km / 4.8) * 60));
        const rideKm = Math.max(0.55, Math.round(hubSpanKm * 1.14 * 100) / 100);
        const rideMin = Math.max(3, Math.round((rideKm / rideSpeed) * 60) + 2);
        const w2Km = Math.max(0.04, Math.round(nearB.distKm * 1.2 * 100) / 100);
        const w2Min = Math.max(1, Math.round((w2Km / 4.8) * 60));

        usedTransit = true;
        usedHubMap.set(nearA.hub.id, nearA.hub);
        usedHubMap.set(nearB.hub.id, nearB.hub);
        arrivalTransitByStopIdx.set(i + 1, {
          mode: rideMode,
          fromStation: nearA.hub.name,
          toStation: nearB.hub.name,
          durationMinutes: w1Min + rideMin + w2Min,
        });

        segments.push({
          id: `${stageId}-w1-${i}`,
          mode: "walk",
          context: "city",
          stageId,
          fromLabel: a.name,
          toLabel: nearA.hub.name,
          distanceKm: w1Km,
          durationMinutes: w1Min,
          speedKmh: 4.8,
          geometry: { type: "LineString", coordinates: [exactA, hubACoord] },
        });

        const railPts: [number, number][] = [];
        const dLng = hubBCoord[0] - hubACoord[0];
        const dLat = hubBCoord[1] - hubACoord[1];
        const span = Math.hypot(dLng, dLat);
        const bend = Math.min(0.005, span * 0.065);
        const nx = span > 0 ? -dLat / span : 0;
        const ny = span > 0 ? dLng / span : 0;
        for (let s = 0; s <= 12; s++) {
          const t = s / 12;
          const c = Math.sin(Math.PI * t) * bend;
          railPts.push([hubACoord[0] + dLng * t + nx * c, hubACoord[1] + dLat * t + ny * c]);
        }
        railPts[0] = hubACoord;
        railPts[railPts.length - 1] = hubBCoord;

        segments.push({
          id: `${stageId}-tr-${i}`,
          mode: rideMode,
          context: "city",
          stageId,
          fromLabel: nearA.hub.name,
          toLabel: nearB.hub.name,
          boardingStation: nearA.hub.name,
          alightingStation: nearB.hub.name,
          distanceKm: rideKm,
          durationMinutes: rideMin,
          speedKmh: rideSpeed,
          geometry: { type: "LineString", coordinates: railPts },
        });

        segments.push({
          id: `${stageId}-w2-${i}`,
          mode: "walk",
          context: "city",
          stageId,
          fromLabel: nearB.hub.name,
          toLabel: b.name,
          distanceKm: w2Km,
          durationMinutes: w2Min,
          speedKmh: 4.8,
          geometry: { type: "LineString", coordinates: [hubBCoord, exactB] },
        });

        totalKm += w1Km + rideKm + w2Km;
        totalMin += w1Min + rideMin + w2Min;
        continue;
      }
    }

    const simplifiedStreet =
      rawStepCoords.length >= 2
        ? simplifyDouglasPeucker(rawStepCoords, 0.00008, 220)
        : [exactA, exactB];

    const lockedCoords = lockSegmentEndpoints(simplifiedStreet, exactA, exactB);
    const distKm = Math.max(0.08, Math.round(streetWalkKm * 100) / 100);
    const walkMin = Math.max(2, Math.round((distKm / 4.8) * 60));

    segments.push({
      id: `${stageId}-walk-${i}`,
      mode: "walk",
      context: "city",
      stageId,
      fromLabel: `${stageName} · ${a.name}`,
      toLabel: b.name,
      distanceKm: distKm,
      durationMinutes: walkMin,
      speedKmh: 4.8,
      geometry: { type: "LineString", coordinates: lockedCoords },
    });

    totalKm += distKm;
    totalMin += walkMin;
  }

  return {
    segments: weldAllSegmentsEndToEnd(segments),
    distanceKm: Math.round(totalKm * 10) / 10,
    durationMinutes: Math.max(5, Math.round(totalMin)),
    usedTransit,
    usedTransitHubs: Array.from(usedHubMap.values()),
    arrivalTransitByStopIdx,
  };
}

async function fetchIntercityConnectorSegments(params: {
  fromPlace: VerifiedPlace;
  fromStageName: string;
  toPlace: VerifiedPlace;
  toStageName: string;
  shapingVia?: { latitude: number; longitude: number };
  locale: Locale;
  legPrefix: string;
}): Promise<RouteSegment[]> {
  const {
    fromPlace,
    fromStageName,
    toPlace,
    toStageName,
    shapingVia,
    locale,
    legPrefix,
  } = params;

  const exactStart: [number, number] = [fromPlace.longitude, fromPlace.latitude];
  const exactEnd: [number, number] = [toPlace.longitude, toPlace.latitude];

  const sig = [
    `${fromPlace.latitude.toFixed(4)},${fromPlace.longitude.toFixed(4)}`,
    ...(shapingVia ? [`${shapingVia.latitude.toFixed(3)},${shapingVia.longitude.toFixed(3)}`] : []),
    `${toPlace.latitude.toFixed(4)},${toPlace.longitude.toFixed(4)}`,
  ].join("->");

  let route: RawOsrmRoute | null = null;
  const cached = intercityLegCache.get(sig);
  if (cached && Date.now() < cached.expiresAt) {
    route = cached.route;
  } else {
    const existingInflight = inflightIntercityLegs.get(sig);
    if (existingInflight) {
      route = await existingInflight;
    } else {
      const task = (async () => {
        const waypoints = shapingVia
          ? [
              { latitude: fromPlace.latitude, longitude: fromPlace.longitude },
              shapingVia,
              { latitude: toPlace.latitude, longitude: toPlace.longitude },
            ]
          : [
              { latitude: fromPlace.latitude, longitude: fromPlace.longitude },
              { latitude: toPlace.latitude, longitude: toPlace.longitude },
            ];

        let resolved: RawOsrmRoute | null = null;
        const res = await queryOsrmProfile(waypoints, "driving", false, true, 7500);
        if (res[0] && (!shapingVia || !hasDeadEndBacktrack(res[0]))) {
          resolved = res[0];
        } else if (shapingVia) {
          const fallbackDirect = await queryOsrmProfile(
            [
              { latitude: fromPlace.latitude, longitude: fromPlace.longitude },
              { latitude: toPlace.latitude, longitude: toPlace.longitude },
            ],
            "driving",
            false,
            true,
            6500
          );
          resolved = fallbackDirect[0] ?? null;
        }

        putBounded(
          intercityLegCache,
          sig,
          { expiresAt: Date.now() + 30 * 60_000, route: resolved },
          280
        );
        return resolved;
      })();

      inflightIntercityLegs.set(sig, task);
      try {
        route = await task;
      } finally {
        inflightIntercityLegs.delete(sig);
      }
    }
  }

  const fromLabel = `${fromStageName} (${fromPlace.name})`;
  const toLabel = `${toStageName} (${toPlace.name})`;

  if (!route) {
    const distKm =
      Math.round(
        haversineKm(
          fromPlace.latitude,
          fromPlace.longitude,
          toPlace.latitude,
          toPlace.longitude
        ) *
          1.18 *
          10
      ) / 10;
    const durMin = Math.max(5, Math.round((distKm / 80) * 60));
    return [
      {
        id: `${legPrefix}-fallback-drive`,
        mode: "drive",
        context: "intercity",
        fromLabel,
        toLabel,
        distanceKm: distKm,
        durationMinutes: durMin,
        speedKmh: 80,
        geometry: { type: "LineString", coordinates: [exactStart, exactEnd] },
      },
    ];
  }

  const rawSegments = extractRealMultimodalSegments(
    route,
    fromLabel,
    toLabel,
    locale,
    legPrefix
  ).map((s) => ({
    ...s,
    context: "intercity" as const,
  }));

  if (rawSegments.length === 0) {
    return [
      {
        id: `${legPrefix}-direct-drive`,
        mode: "drive",
        context: "intercity",
        fromLabel,
        toLabel,
        distanceKm: Math.max(0.5, Math.round((route.distance / 1000) * 10) / 10),
        durationMinutes: Math.max(2, Math.round(route.duration / 60)),
        speedKmh: 82,
        geometry: {
          type: "LineString",
          coordinates: lockSegmentEndpoints(route.geometry.coordinates, exactStart, exactEnd),
        },
      },
    ];
  }

  // Lock exact first & last vertices to `fromPlace` and `toPlace` and weld internal ferry junctions!
  rawSegments[0].geometry.coordinates = lockSegmentEndpoints(
    rawSegments[0].geometry.coordinates,
    exactStart,
    rawSegments.length === 1
      ? exactEnd
      : rawSegments[0].geometry.coordinates[rawSegments[0].geometry.coordinates.length - 1]
  );

  const lastIdx = rawSegments.length - 1;
  if (lastIdx > 0) {
    rawSegments[lastIdx].geometry.coordinates = lockSegmentEndpoints(
      rawSegments[lastIdx].geometry.coordinates,
      rawSegments[lastIdx].geometry.coordinates[0],
      exactEnd
    );
  }

  return weldAllSegmentsEndToEnd(rawSegments);
}

// ============================================================================
// STEP 8: MATERIALIZE FULL END-TO-END STITCHED ROUTE OPTION
// ============================================================================

interface RawStageDescriptor {
  id: string;
  name: string;
  role: RouteStageRole;
  latitude: number;
  longitude: number;
  seedPlace?: VerifiedPlace;
  shapingViaAfter?: { latitude: number; longitude: number };
}

function buildStageSubtitle(
  role: RouteStageRole,
  mode: CorridorStyle,
  stopCount: number,
  locale: Locale
): string {
  if (locale === "tr") {
    if (role === "standalone") {
      return `Özel kültür & doğa durağı · ${stopCount} doğrulanmış nokta`;
    }
    if (mode === "direct") {
      return `En verimli süre/performans şehir özeti · ${stopCount} ana durak`;
    }
    if (mode === "detailed") {
      return `Kapsamlı şehir içi kültür ve lezzet rotası · ${stopCount} seçkin durak`;
    }
    return `Geze Tozma tam keşif haritası · ${stopCount} tarih, müze ve lezzet durağı`;
  }

  if (role === "standalone") {
    return `Signature heritage & nature stopover · ${stopCount} verified spots`;
  }
  if (mode === "direct") {
    return `High-efficiency quick city highlights · ${stopCount} top stops`;
  }
  if (mode === "detailed") {
    return `Detailed in-city culture & food route · ${stopCount} curated stops`;
  }
  return `Full-immersion city trail · ${stopCount} heritage, museum & food stops`;
}

async function materializeBlueprintOption(params: {
  blueprint: RouteBlueprint;
  optionIndex: number;
  mode: CorridorStyle;
  locale: Locale;
}): Promise<{
  option: RouteOption;
  allTransitHubs: TransitHub[];
} | null> {
  const { blueprint, optionIndex, mode, locale } = params;
  const { mandatoryStops, legPlans } = blueprint;

  // 1) Flatten ordered chain of Stage Descriptors from Origin -> ... -> Destination
  const stageSpecs: RawStageDescriptor[] = [];
  for (let i = 0; i < mandatoryStops.length; i++) {
    const ms = mandatoryStops[i];
    const role: RouteStageRole =
      i === 0
        ? "origin"
        : i === mandatoryStops.length - 1
        ? "destination"
        : "mandatory_stop";

    const interNodes = i < legPlans.length ? legPlans[i].intermediateNodes : [];
    const shapingVia =
      i < legPlans.length && interNodes.length === 0
        ? legPlans[i].shapingVia
        : undefined;

    stageSpecs.push({
      id: `${blueprint.id}-stage-${stageSpecs.length}`,
      name: ms.name,
      role,
      latitude: ms.latitude,
      longitude: ms.longitude,
      shapingViaAfter: shapingVia,
    });

    for (const node of interNodes) {
      stageSpecs.push({
        id: `${blueprint.id}-stage-${stageSpecs.length}`,
        name: node.name,
        role: node.role,
        latitude: node.latitude,
        longitude: node.longitude,
        seedPlace: node.seedPlace,
      });
    }
  }

  if (stageSpecs.length < 2) return null;

  // 2) Harvest pools for all stages in parallel (hits cache across alternatives!)
  const stagePools = await runWithConcurrency(stageSpecs, 5, (st) =>
    harvestStageGuidePool({
      name: st.name,
      latitude: st.latitude,
      longitude: st.longitude,
      role: st.role,
      mode,
      locale,
      seedPlace: st.seedPlace,
    })
  );

  // 3) Select & directionally order stops (Entry -> Exit TSP) for every stage
  const stageOrderedStops: VerifiedPlace[][] = [];
  const globalSeenPlaceNames = new Set<string>();

  for (let k = 0; k < stageSpecs.length; k++) {
    const st = stageSpecs[k];
    const prevAnchor =
      k > 0
        ? { latitude: stageSpecs[k - 1].latitude, longitude: stageSpecs[k - 1].longitude }
        : null;
    const nextAnchor =
      k < stageSpecs.length - 1
        ? { latitude: stageSpecs[k + 1].latitude, longitude: stageSpecs[k + 1].longitude }
        : null;

    const filteredPool = stagePools[k].places.filter(
      (p) => !globalSeenPlaceNames.has(p.name.toLowerCase())
    );
    const poolToUse = filteredPool.length > 0 ? filteredPool : stagePools[k].places;

    const ordered = selectAndOrderDirectionalStops({
      pool: poolToUse,
      stageCenter: { latitude: st.latitude, longitude: st.longitude },
      prevAnchor,
      nextAnchor,
      mode,
      role: st.role,
      variantShift: optionIndex,
    });

    for (const p of ordered) {
      globalSeenPlaceNames.add(p.name.toLowerCase());
    }
    stageOrderedStops.push(ordered);
  }

  // 4) Fetch ALL In-City Street Chains AND ALL Intercity Exit->Entry Connectors in PARALLEL!
  const cityBuildsPromise = runWithConcurrency(stageSpecs, 5, (st, k) =>
    buildCityStageSegments({
      stageId: st.id,
      stageName: st.name,
      stops: stageOrderedStops[k],
      transitHubs: stagePools[k].transitHubs,
    })
  );

  const intercityIndices = Array.from({ length: stageSpecs.length - 1 }, (_, k) => k);
  const intercityBuildsPromise = runWithConcurrency(intercityIndices, 5, async (k) => {
    const fromStops = stageOrderedStops[k];
    const toStops = stageOrderedStops[k + 1];
    const exitPlace = fromStops[fromStops.length - 1];
    const entryPlace = toStops[0];

    return fetchIntercityConnectorSegments({
      fromPlace: exitPlace,
      fromStageName: stageSpecs[k].name,
      toPlace: entryPlace,
      toStageName: stageSpecs[k + 1].name,
      shapingVia: stageSpecs[k].shapingViaAfter,
      locale,
      legPrefix: `${blueprint.id}-ic-${k}`,
    });
  });

  const [cityBuilds, intercityBuilds] = await Promise.all([
    cityBuildsPromise,
    intercityBuildsPromise,
  ]);

  // 5) Stitch ALL segments end-to-end: City_0 -> Intercity_0_1 -> City_1 -> ... -> City_M!
  const rawAllSegments: RouteSegment[] = [];
  const stages: RouteStage[] = [];
  const cityLoops: RouteCityLoop[] = [];
  const orderedAllPlaces: VerifiedPlace[] = [];
  const allTransitHubs: TransitHub[] = [];
  const seenTransitIds = new Set<string>();

  let globalStopCounter = 0;
  let totalIntercityKm = 0;
  let totalCityKm = 0;
  let totalVisitMinutes = 0;

  // Preliminary total stops count for normalized `routeOrder` (0..1)
  const totalStopsCount = Math.max(
    1,
    stageOrderedStops.reduce((acc, arr) => acc + arr.length, 0)
  );

  for (let k = 0; k < stageSpecs.length; k++) {
    const st = stageSpecs[k];
    const cityRes = cityBuilds[k];
    const rawStops = stageOrderedStops[k];

    // ONLY collect transit stations that are ACTUALLY USED by the active city route!
    for (const h of cityRes.usedTransitHubs) {
      const tk = `${h.kind}:${h.name.toLowerCase()}`;
      if (!seenTransitIds.has(tk)) {
        seenTransitIds.add(tk);
        allTransitHubs.push(h);
      }
    }

    const enrichedStagePlaces: VerifiedPlace[] = rawStops.map((p, stopIdxInStage) => {
      globalStopCounter += 1;
      const visitMin = p.visitMinutes ?? defaultVisitMinutesFor(p.category);
      totalVisitMinutes += visitMin;
      const arrivalTransit = cityRes.arrivalTransitByStopIdx.get(stopIdxInStage);
      return {
        ...p,
        id: `${blueprint.id}-p-${globalStopCounter}-${p.id}`,
        city: st.name,
        address: p.address || st.name,
        detourKm: 0,
        routeOrder: (globalStopCounter - 1) / Math.max(1, totalStopsCount - 1),
        stopNumber: globalStopCounter,
        stageId: st.id,
        stageName: st.name,
        stageRole: st.role,
        visitMinutes: visitMin,
        ...(arrivalTransit ? { arrivalTransit } : {}),
      };
    });

    orderedAllPlaces.push(...enrichedStagePlaces);
    rawAllSegments.push(...cityRes.segments);
    totalCityKm += cityRes.distanceKm;

    // Build focused City Loop entry whenever stage has >= 2 stops
    if (enrichedStagePlaces.length >= 2 && cityRes.segments.length >= 1) {
      const loopCoords = cityRes.segments.flatMap((s, idx) =>
        idx === 0 ? s.geometry.coordinates : s.geometry.coordinates.slice(1)
      );
      cityLoops.push({
        cityName: st.name,
        stageRole: st.role,
        latitude: st.latitude,
        longitude: st.longitude,
        placeIds: enrichedStagePlaces.map((p) => p.id),
        distanceKm: cityRes.distanceKm,
        durationMinutes: cityRes.durationMinutes,
        speedBasis: cityRes.usedTransit
          ? locale === "tr"
            ? "Yürüyüş + Akıllı Toplu Taşıma"
            : "Walk + Smart Public Transit"
          : locale === "tr"
          ? "Yürüyüş · kent merkezi sokak hattı"
          : "Walk · downtown street path",
        transitHubs: cityRes.usedTransitHubs,
        segments: cityRes.segments,
        geometry: { type: "LineString", coordinates: loopCoords },
      });
    }

    // Intercity connector after stage `k` (if k < last)
    let nextIntercityLeg: RouteStage["nextIntercityLeg"] | undefined;
    if (k < stageSpecs.length - 1) {
      const icSegs = intercityBuilds[k];
      rawAllSegments.push(...icSegs);
      const icKm = Math.round(icSegs.reduce((a, s) => a + s.distanceKm, 0) * 10) / 10;
      const icMin = icSegs.reduce((a, s) => a + s.durationMinutes, 0);
      totalIntercityKm += icKm;

      const modes: SegmentMode[] = [];
      for (const s of icSegs) {
        if (!modes.includes(s.mode)) modes.push(s.mode);
      }

      const exitStop = enrichedStagePlaces[enrichedStagePlaces.length - 1];
      const nextEntryStop = stageOrderedStops[k + 1][0];

      nextIntercityLeg = {
        fromStopName: exitStop.name,
        toStopName: nextEntryStop.name,
        toStageName: stageSpecs[k + 1].name,
        distanceKm: icKm,
        durationMinutes: icMin,
        modes,
      };
    }

    const stageVisitMin = enrichedStagePlaces.reduce(
      (acc, p) => acc + (p.visitMinutes ?? 35),
      0
    );

    stages.push({
      id: st.id,
      name: st.name,
      role: st.role,
      subtitle: buildStageSubtitle(st.role, mode, enrichedStagePlaces.length, locale),
      latitude: st.latitude,
      longitude: st.longitude,
      placeIds: enrichedStagePlaces.map((p) => p.id),
      cityRouteDistanceKm: cityRes.distanceKm,
      cityRouteDurationMinutes: cityRes.durationMinutes,
      estimatedVisitMinutes: stageVisitMin,
      nextIntercityLeg,
    });
  }

  // 6) Final strict end-to-end weld across EVERY segment!
  const weldedSegments = weldAllSegmentsEndToEnd(rawAllSegments);
  const fullCoordinates: [number, number][] = [];
  for (let i = 0; i < weldedSegments.length; i++) {
    const coords = weldedSegments[i].geometry.coordinates;
    if (coords.length === 0) continue;
    if (fullCoordinates.length === 0) {
      fullCoordinates.push(...coords);
    } else {
      fullCoordinates.push(...coords.slice(1));
    }
  }

  if (fullCoordinates.length < 2) return null;

  const totalDistanceKm = Math.round((totalIntercityKm + totalCityKm) * 10) / 10;
  const totalTravelMinutes = weldedSegments.reduce(
    (acc, s) => acc + s.durationMinutes,
    0
  );

  const uniqueModes: SegmentMode[] = [];
  for (const s of weldedSegments) {
    if (!uniqueModes.includes(s.mode)) uniqueModes.push(s.mode);
  }

  const intermediateStageNames = stageSpecs
    .slice(1, -1)
    .map((s) => s.name);

  const viaChainText =
    intermediateStageNames.length > 0
      ? intermediateStageNames.slice(0, 4).join(" · ") +
        (intermediateStageNames.length > 4
          ? ` +${intermediateStageNames.length - 4}`
          : "")
      : locale === "tr"
      ? "Doğrudan Bağlantı"
      : "Direct Connection";

  const title =
    intermediateStageNames.length > 0
      ? `${blueprint.customTitle ?? ""} · ${intermediateStageNames
          .slice(0, 3)
          .join(" · ")}`.replace(/^\s*·\s*/, "")
      : blueprint.customTitle ||
        (locale === "tr" ? "Doğrudan Kesintisiz Hat" : "Direct Continuous Route");

  const ferryCount = weldedSegments.filter((s) => s.mode === "ferry").length;
  const speedBasis =
    locale === "tr"
      ? `Şehirlerarası ${Math.round(totalIntercityKm)} km${
          ferryCount > 0 ? ` (${ferryCount} feribot)` : ""
        } + Şehir içi ${totalCityKm.toFixed(1)} km · ${stages.length} durak bölgesi · ${
          orderedAllPlaces.length
        } nokta`
      : `Intercity ${Math.round(totalIntercityKm)} km${
          ferryCount > 0 ? ` (${ferryCount} ferry)` : ""
        } + In-city ${totalCityKm.toFixed(1)} km · ${stages.length} stages · ${
          orderedAllPlaces.length
        } stops`;

  let runningKm = 0;
  const waypoints: RouteWaypoint[] = stages.slice(1, -1).map((st, idx) => {
    runningKm += stages[idx].nextIntercityLeg?.distanceKm ?? 0;
    return {
      name: st.name,
      latitude: st.latitude,
      longitude: st.longitude,
      distanceFromStartKm: Math.round(runningKm),
      role: st.role,
    };
  });

  const option: RouteOption = {
    id: blueprint.id,
    labelKey: blueprint.labelKey,
    title,
    description: viaChainText,
    modeCombo: uniqueModes,
    travelMode: "drive",
    viaHint: viaChainText,
    speedBasis,
    distanceKm: totalDistanceKm,
    durationMinutes: totalTravelMinutes,
    intercityDistanceKm: Math.round(totalIntercityKm * 10) / 10,
    cityTourDistanceKm: Math.round(totalCityKm * 10) / 10,
    totalVisitMinutes,
    geometry: { type: "LineString", coordinates: fullCoordinates },
    segments: weldedSegments,
    waypoints,
    places: orderedAllPlaces,
    cityLoops,
    stages,
  };

  return { option, allTransitHubs };
}

// ============================================================================
// PUBLIC ENTRYPOINT: BUILD COMPLETE 2+ POINT ZERO-GAP TRAVEL PLAN
// ============================================================================

export async function buildMultiPointTravelPlan(params: {
  query: string;
  geocodedStops: GeocodedLocation[];
  mode: CorridorStyle;
  locale: Locale;
  activeRouteIndex?: number;
}): Promise<TravelPlanResponse | null> {
  const { query, geocodedStops, mode, locale, activeRouteIndex } = params;
  if (geocodedStops.length < 2) return null;

  // 1) Compute most economical / shortest stop sequence
  const ordering = computeEconomicalStopOrder(geocodedStops);
  const { economicalStops } = ordering;

  // 2) Discover corridor cities, flanks & standalone heritage along every leg in parallel
  const legPairs = economicalStops.slice(0, -1).map((from, idx) => ({
    from,
    to: economicalStops[idx + 1],
  }));

  const legWorldsRaw = await runWithConcurrency(legPairs, 4, ({ from, to }) =>
    discoverLegWorld({
      from,
      to,
      allMandatoryStops: economicalStops,
      mode,
      locale,
    })
  );

  if (legWorldsRaw.some((w) => w === null)) {
    return null;
  }
  const legWorlds = legWorldsRaw as LegWorld[];
  const baseDirectKm =
    legWorlds.reduce((acc, w) => acc + w.primaryRoad.distance, 0) / 1000;

  // 3) Generate mode-specific multi-corridor blueprints (Direct / Detailed / Geze Tozma)
  const blueprints = await buildBlueprintsForMode({
    mode,
    ordering,
    legWorlds,
    locale,
  });

  // 4) Materialize all alternative routes with zero-gap stitched street + highway geometries
  const materialized = await Promise.all(
    blueprints.map((bp) =>
      materializeBlueprintOption({
        blueprint: bp,
        optionIndex: 0,
        mode,
        locale,
      })
    )
  );

  // Filter valid & enforce reasonable detour cap in Geze Tozma ("ÇOK OLMAMASI ŞARTIYLA")
  const maxAllowedRatio =
    mode === "direct" ? 1.42 : mode === "detailed" ? 1.48 : 1.62;

  const validOptions: RouteOption[] = [];
  const mergedTransitHubs: TransitHub[] = [];
  const seenHubKeys = new Set<string>();

  for (const item of materialized) {
    if (!item) continue;
    const { option, allTransitHubs } = item;

    if (
      validOptions.length > 0 &&
      (option.intercityDistanceKm ?? option.distanceKm) > baseDirectKm * maxAllowedRatio
    ) {
      continue;
    }

    // Avoid exact duplicate geometry + stop signatures, while keeping distinct corridor alternatives
    const isExactDup = validOptions.some((existing) => {
      const sameDist = Math.abs(existing.distanceKm - option.distanceKm) < 2.5;
      const sameStages =
        (existing.stages ?? []).map((s) => s.name).join(">") ===
        (option.stages ?? []).map((s) => s.name).join(">");
      return sameDist && sameStages;
    });
    if (isExactDup && validOptions.length >= 1) continue;

    validOptions.push(option);
    for (const h of allTransitHubs) {
      const hk = `${h.kind}:${h.name.toLowerCase()}`;
      if (!seenHubKeys.has(hk)) {
        seenHubKeys.add(hk);
        mergedTransitHubs.push(h);
      }
    }
  }

  // Fallback guarantee: if a narrow peninsula/island only yielded 1 distinct road geometry,
  // generate a 2nd alternative with an alternate curated in-city & stopover selection so user ALWAYS has alternatives!
  if (validOptions.length === 1 && blueprints[0]) {
    const secondPass = await materializeBlueprintOption({
      blueprint: {
        ...blueprints[0],
        id: `${mode}-alt-curated`,
        labelKey: "alternative",
        customTitle:
          locale === "tr"
            ? "Alternatif Kültür & Lezzet Seçkisi"
            : "Alternative Culture & Food Selection",
      },
      optionIndex: 1,
      mode,
      locale,
    });
    if (secondPass) {
      validOptions.push(secondPass.option);
    }
  }

  if (validOptions.length === 0) return null;

  const safeActiveIdx =
    activeRouteIndex !== undefined
      ? Math.max(0, Math.min(activeRouteIndex, validOptions.length - 1))
      : 0;

  const activeOpt = validOptions[safeActiveIdx];
  const originStop = economicalStops[0];
  const destStop = economicalStops[economicalStops.length - 1];

  const allCoordsAcrossOptions = validOptions.flatMap(
    (o) => o.geometry.coordinates
  );
  const activePlaces = activeOpt.places ?? [];

  const routeTitle =
    economicalStops.length <= 4
      ? economicalStops.map((s) => s.name).join(" → ")
      : `${originStop.name} → … → ${destStop.name} (${economicalStops.length} ${
          locale === "tr" ? "Ana Nokta" : "Main Stops"
        })`;

  const modeBadgeTr =
    mode === "direct"
      ? "Direkt Mod"
      : mode === "detailed"
      ? "Detaylı Mod"
      : "Geze Tozma Modu";
  const modeBadgeEn =
    mode === "direct"
      ? "Direct Mode"
      : mode === "detailed"
      ? "Detailed Mode"
      : "Grand Wander Mode";

  const subtitle =
    locale === "tr"
      ? `${modeBadgeTr} · ${validOptions.length} alternatif kesintisiz rota · ${
          activeOpt.stages?.length ?? 2
        } bölge ve ${activePlaces.length} uç uca ekli rehber durağı.`
      : `${modeBadgeEn} · ${validOptions.length} continuous route options · ${
          activeOpt.stages?.length ?? 2
        } stages and ${activePlaces.length} end-to-end guide stops.`;

  const routeSummary: RouteSummary = {
    origin: {
      name: originStop.name,
      latitude: originStop.latitude,
      longitude: originStop.longitude,
    },
    destination: {
      name: destStop.name,
      latitude: destStop.latitude,
      longitude: destStop.longitude,
    },
    mandatoryStops: economicalStops.map((s) => ({
      name: s.name,
      latitude: s.latitude,
      longitude: s.longitude,
    })),
    distanceKm: activeOpt.distanceKm,
    durationMinutes: activeOpt.durationMinutes,
    speedBasis: activeOpt.speedBasis,
    geometry: activeOpt.geometry,
    segments: activeOpt.segments,
    waypoints: activeOpt.waypoints,
    alternatives: validOptions,
    activeRouteIndex: safeActiveIdx,
    corridorStyle: mode,
    cityLoops: activeOpt.cityLoops ?? [],
    stages: activeOpt.stages ?? [],
  };

  return {
    query,
    locale,
    mode: "route",
    title: routeTitle,
    subtitle,
    center: {
      latitude: (originStop.latitude + destStop.latitude) * 0.5,
      longitude: (originStop.longitude + destStop.longitude) * 0.5,
    },
    bbox: computeBbox(activePlaces, allCoordsAcrossOptions),
    route: routeSummary,
    transitHubs: mergedTransitHubs.slice(0, 140),
    places: activePlaces,
    source: "osm_live",
    generatedAt: new Date().toISOString(),
  };
}
