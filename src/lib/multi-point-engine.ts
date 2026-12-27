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
import { fetchOverpassCityData } from "./overpass";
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
const inflightWikiRich = new Map<string, Promise<WikiRichEntry[]>>();
const intercityLegCache = new Map<string, CachedOsrmPair>();
const inflightIntercityLegs = new Map<string, Promise<RawOsrmRoute | null>>();
const primaryRoadCache = new Map<
  string,
  { expiresAt: number; routes: RawOsrmRoute[] }
>();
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
  langlinks?: Array<{ lang: string; "*": string }>;
  sourceLang?: "tr" | "en";
}

const WIKI_NOISE_REGEX =
  /(station|railway|metro|tram|airport|aerodrome|havalimanı|havaalanı|otogar|school|high school|academy|university|college|lisesi|lise\b|ilkokul|ortaokul|üniversite|universite|fakülte|fakulte|okul|kolej|enstitü|hospital|clinic|medical|hastane|tıp merkezi|football|soccer|basketball|volleyball|stadium|arena|stadyum|stadion|spor salonu|spor kulübü|belediyespor|election|seçim|municipality|borough|province|prefecture|district|canton|county|department|commune|neighbourhood|neighborhood|quarter of|suburb of|village in|town in|city in|locality in|settlement in|hamlet in|small locality|tätort|småort|unincorporated|census-designated|yerleşim yeri|köyü\b|\bköy\b|\bcamp\b|camping|kamp alanı|stugby|caravan|belediyesi|belediye\b|kaymakamlık|valilik|ilçesi|mahallesi|beldesi|\bsemt\b|\bsemti\b|eyalet|vilayet|sancak|metropolitan area|büyükşehir|geographical region|coğrafi bölge|macroregion|traditional region|historical region|tarihi bölge|\bbölgesi\b|\bfylke\b|\blandskap\b|\blandsdel\b|(?:kuzey|güney|doğu|batı|orta|northern|southern|eastern|western|central)\s+(?:norveç|norway|isveç|sweden|finlandiya|finland|almanya|germany|fransa|france|italya|italy|ispanya|spain|türkiye|turkey|anadolu|anatolia|avrupa|europe|iskandinav|scandinavia|britanya|britain|ingiltere|england|iskoçya|scotland|irlanda|ireland|yunanistan|greece|japonya|japan|rusya|russia|polonya|poland|avusturya|austria|isviçre|switzerland)|konstantinopolis|constantinople|byzantium|bizantion|imparatorlu|empire\b|başkenti|former capital|capital of|historical city|tarihi şehir|tarihi kent|sultanate|kingdom of|republic of|duchy of|confederation|konfederasyon|historical state|former country|patriarchate|archdiocese|diocese|prelature|bishopric|eparchy|parish\b|piskoposlu|mountain range|mountains of|dağları\b|sıradağ|\balps\b|\balpler\b|national park|millî park|milli park|nature reserve|naturreservat|tabiat parkı|tabiat koruma|biosphere reserve|wilderness|archipelago|takımada|peninsula|yarımada|plateau\b|platosu\b|tundra\b|glacier\b|buzulu\b|\bfjord\b|fiyordu|fiyort\b|gulf of|körfezi\b|\bhaliç\b|golden horn|\bbosphorus\b|boğazı\b|marmara denizi|sea of |denizi\b|strait of|prens adaları|princes' islands|former palace|demolished|yıkılmış|proposed|unbuilt|planned skyscraper|cancelled|under construction|company|corporation|stock exchange|defunct|former|murder|assassination|attack|bombing|massacre|bloodbath|katliam|katliamı|disaster|earthquake|fire of|battle of|siege of|treaty of|crash|accident|facia|faciası|kazası|patlaması|yangını|depremi|muharebesi|muharebe\b|savaşı|savaşları|kuşatması|isyanı|antlaşması|saldırısı|suikastı|suikast\b|prison|jail|cezaevi|cemetery|burial ground|mezarlık|mezarlığı|embassy|consulate|ministry|government building|regjeringskvartalet|tax office|adliye|karakol|kışla|office building|residential|motorway|highway|autobahn|junction|interchange|power plant|santral|barajı|\briver\b|nehri|ırmağı|\bçayı\b|\bderesi\b|ovası|havzası|radio station|television|newspaper|alışveriş merkezi|büstü|büst\b|heykeli|heykel\b|\bstatue\b|sculpture\b|anıtı\b|çeşmesi|çeşme\b|sebili|türbesi|mescidi|mescit\b|çocuk parkı|oyun parkı|painting by|oil on canvas|novel by|film\b|iş hanı|iş merkezi|rezidans|iskelesi\b|krallığı|krallıgı|cumhuriyeti|dükalığı|prensliği|eski ülke|tarihi devlet|festival\b|festivali|convention center|convention centre|congress hall|congress center|exhibition center|exhibition hall|fuar merkezi|kongre merkezi|finlandia hall|finlandia salonu|finlandia-talo|kruununhaka|katajanokka|tromsøya|spacetec|road tunnel|subsea tunnel|tüneli|\btunnel\b|fjärden|sundet\b|vannet\b|inlet\b|strait\b|waterbody|body of water|city district|district of\b|subdivision of|urban district|residential district|inner-city district)/i;

/**
 * Detects coarse macro-geography Wikipedia coordinates (e.g. 65.0000, 14.0000 for Scandinavian Mountains
 * or 69.6667, 19.0000 for Northern Norway) that point to vast regions/mountain ranges/open sea
 * rather than visitable street-level landmarks.
 */
function isCoarseMacroCoordinate(lat: number, lon: number): boolean {
  const latHalf = Math.abs(lat * 2 - Math.round(lat * 2)) < 0.0005;
  const lonHalf = Math.abs(lon * 2 - Math.round(lon * 2)) < 0.0005;
  const latMinute = Math.abs(lat * 60 - Math.round(lat * 60)) < 0.003;
  const lonMinute = Math.abs(lon * 60 - Math.round(lon * 60)) < 0.003;
  // Exact 0.5°/1.0° on both axes (e.g. 65.0, 14.0) OR exact degree-minute on both + exact 0.5° on one axis (e.g. 69°40'N 19°00'E)
  return (latHalf && lonHalf) || (latMinute && lonMinute && (latHalf || lonHalf));
}

function classifyHeritageCategory(title: string, shortDesc: string): CategoryId {
  // Classify ONLY on title + short description using Unicode-safe word boundaries so Turkish
  // "barışın" (Ara Pacis — Barış Sunağı!) NEVER matches ASCII `\bbar\b` as a bar/café!
  const text = `${title} ${shortDesc}`.toLowerCase();
  const isStatueOrPark =
    /(heykel|büst|statue|sculpture|fountain|çeşme|park\b|parkı|square|meydan)/i.test(
      text
    );
  if (
    !isStatueOrPark &&
    /(?<![\p{L}\p{N}])(museum|art gallery|gallery of art|kunsthalle|pinakothek|st[äa]del|liebieghaus|schirn|senckenberg|louvre|prado|uffizi|rijksmuseum|hermitage|albertina|belvedere|müze|müzesi|sanat galerisi|arkeoloji müzesi|etnografya)(?![\p{L}\p{N}])/iu.test(
      text
    )
  ) {
    return "museum";
  }
  if (
    /(?<![\p{L}\p{N}])(viewpoint|lookout|observatory|observation deck|main tower|fernsehturm|television tower|waterfall|canyon|gorge|cliff|valley|national park|botanical|şelale|şelalesi|kanyon|kanyonu|vadi|vadisi|tepe|tepesi|milli park|tabiat parkı|peribaca)(?![\p{L}\p{N}])/iu.test(
      text
    )
  ) {
    return "viewpoint";
  }
  if (
    /(?<![\p{L}\p{N}])(restaurant|bistro|bakery|taverna|trattoria|osteria|lokanta|lokantası|köftecisi|kebap|iskender|fırın|fırını|mutfağı|food hall|tatlıcısı)(?![\p{L}\p{N}])/iu.test(
      text
    )
  ) {
    return "eat";
  }
  if (
    /(?<![\p{L}\p{N}])(caf[eé]|coffee|coffeehouse|pub|bar|brewery|winery|kahve|kahvehanesi|şarap|bağları)(?![\p{L}\p{N}])/iu.test(
      text
    )
  ) {
    return "drink";
  }
  if (
    /(?<![\p{L}\p{N}])(market|bazaar|marketplace|arcade|passage|çarşı|çarşısı|bedesten|hanı|arasta|pazar)(?![\p{L}\p{N}])/iu.test(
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

  const isBuilding =
    /(kilise|cami|katedral|saray|kale|hisar|müze|medrese|manastır|hanı|bazilika|sinagog|kule|kulesi|köşk|kasrı|tiyatro|opera|church|cathedral|mosque|palace|castle|fortress|museum|abbey|monastery|tower|basilica|synagogue|theatre|hall|kirke|dom\b|schloss|burg\b)/i.test(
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
        return isBuilding
          ? "Yapının dış mimari cephesini ve iç mekan detaylarını görerek bir sonraki durağa yürüyerek bağlan."
          : "Gündüz ışığında çevreyi keşfedip yürüyüş hattından bir sonraki durağa geç.";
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
      return isBuilding
        ? "Take time for both the exterior architecture and interior details before walking to the next stop."
        : "Explore the surroundings in clear daylight before continuing to the next stop.";
  }
}

async function fetchWikipediaRichNear(params: {
  latitude: number;
  longitude: number;
  radiusKm: number;
  lang: "tr" | "en";
  includeTrLangLinks?: boolean;
}): Promise<WikiRichEntry[]> {
  const { latitude, longitude, radiusKm, lang, includeTrLangLinks = false } = params;
  const clampedRadius = Math.max(4, Math.min(95, Math.round(radiusKm)));
  const cKey = `${lang}:${includeTrLangLinks ? "lltr:" : ""}${latitude.toFixed(2)}:${longitude.toFixed(2)}:${clampedRadius}`;
  const cached = wikiRichCache.get(cKey);
  if (cached && Date.now() < cached.expiresAt) return cached.pages;

  const existingInflight = inflightWikiRich.get(cKey);
  if (existingInflight) return existingInflight;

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
  const fetchLangLinks = includeTrLangLinks || lang === "en";
  url.searchParams.set(
    "prop",
    fetchLangLinks
      ? "coordinates|description|info|pageviews|extracts|langlinks"
      : "coordinates|description|info|pageviews|extracts"
  );
  url.searchParams.set("colimit", "max");
  url.searchParams.set("pvipdays", "3");
  url.searchParams.set("exintro", "1");
  url.searchParams.set("explaintext", "1");
  url.searchParams.set("exsentences", "2");
  url.searchParams.set("exlimit", "max");
  if (fetchLangLinks) {
    url.searchParams.set("lllimit", "max");
  }
  url.searchParams.set("format", "json");

  const task = (async (): Promise<WikiRichEntry[]> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3800);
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
      const pages = (data.query?.pages ? Object.values(data.query.pages) : []).map((p) => ({
        ...p,
        sourceLang: lang,
      }));
      putBounded(wikiRichCache, cKey, { expiresAt: Date.now() + 60 * 60_000, pages }, 450);
      return pages;
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  })();

  inflightWikiRich.set(cKey, task);
  try {
    return await task;
  } finally {
    inflightWikiRich.delete(cKey);
  }
}

function getRichViews(page: WikiRichEntry): number {
  return Object.values(page.pageviews ?? {}).reduce<number>(
    (acc, v) => acc + (typeof v === "number" ? v : 0),
    0
  );
}

function computeWikiFameScore(page: WikiRichEntry): number {
  const views = getRichViews(page);
  const len = page.length ?? 0;
  const langCount = page.langlinks?.length ?? 0;
  // Global language count + pageviews cleanly separates Colosseum (142 langs -> 74) from Baths of Nero (18 langs -> 44)!
  const langScore = Math.min(34, Math.round(Math.sqrt(langCount) * 3.1));
  const viewScore = Math.min(
    24,
    Math.max(4, Math.floor(Math.log2(Math.max(8, views * 3 + len / 120)) * 2.0))
  );
  return 18 + langScore + viewScore;
}

function buildLocalizedWikiFallbackNote(
  category: CategoryId,
  cityLabel: string,
  locale: Locale
): string {
  const isCorridor = cityLabel.includes("–") || cityLabel.includes(" - ");
  if (locale === "tr") {
    if (isCorridor) {
      switch (category) {
        case "museum":
          return `${cityLabel} güzergâhı üzerinde öne çıkan doğrulanmış müze ve kültür durağı.`;
        case "viewpoint":
          return `${cityLabel} güzergâhı boyunca panoramik manzara sunan doğrulanmış seyir noktası.`;
        case "shopping":
          return `${cityLabel} güzergâhı üzerindeki tarihi çarşı ve yerel kültür durağı.`;
        case "eat":
          return `${cityLabel} güzergâhı üzerinde yöresel lezzetler sunan seçkin gastronomi durağı.`;
        case "drink":
          return `${cityLabel} güzergâhında kısa mola vermek için öne çıkan yerel durak.`;
        default:
          return `${cityLabel} güzergâhı üzerinde tarihsel ve kültürel önemiyle öne çıkan miras durağı.`;
      }
    }
    switch (category) {
      case "museum":
        return `${cityLabel} tarihini, sanatını ve kültürel koleksiyonlarını bir araya getiren öne çıkan müze.`;
      case "viewpoint":
        return `${cityLabel} panoramasını ve çevresini en net açıdan izleyebileceğin popüler seyir noktası.`;
      case "shopping":
        return `${cityLabel} yerel kültürünü ve geleneksel dokusunu yaşatan tarihi çarşı ve pazar noktası.`;
      case "eat":
        return `${cityLabel} yöresel mutfağını deneyimleyebileceğin seçkin gastronomi durağı.`;
      case "drink":
        return `${cityLabel} şehir yürüyüşü arasında mola vermek için öne çıkan yerel durak.`;
      default:
        return `${cityLabel} merkezinde tarihsel ve mimari önemiyle öne çıkan miras noktası.`;
    }
  }
  if (isCorridor) {
    return `Verified regional highlight along the ${cityLabel} route.`;
  }
  switch (category) {
    case "museum":
      return `Standout museum preserving the art, archaeology, and cultural history of ${cityLabel}.`;
    case "viewpoint":
      return `Popular viewpoint framing panoramic vistas across ${cityLabel}.`;
    case "shopping":
      return `Historic market and local shopping landmark in ${cityLabel}.`;
    case "eat":
      return `Well-regarded local culinary stop in ${cityLabel}.`;
    case "drink":
      return `Notable café or local gathering spot in ${cityLabel}.`;
    default:
      return `Notable historic and architectural landmark in ${cityLabel}.`;
  }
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
  const cityBaseLower = cityLower
    .split(/\s+am\s+|\s+an\s+der\s+|\s+on\s+|,/)[0]
    .trim();
  // Native locale pages first so TR articles always win over EN equivalents in TR mode!
  const sorted = [...pages].sort((a, b) => {
    const aNative = a.sourceLang === locale ? 1 : 0;
    const bNative = b.sourceLang === locale ? 1 : 0;
    if (aNative !== bNative) return bNative - aNative;
    return computeWikiFameScore(b) - computeWikiFameScore(a);
  });
  const out: VerifiedPlace[] = [];

  for (const page of sorted) {
    const coord = page.coordinates?.[0];
    if (!coord) continue;
    if (isCoarseMacroCoordinate(coord.lat, coord.lon)) continue;
    const views = getRichViews(page);
    const len = page.length ?? 0;
    // Real fame floor: reject obscure 0-view stubs!
    if (len < 2000 && views < 12) continue;
    if (views < 5 && len < 5500) continue;

    const rawTitle = page.title.trim();
    const trLinkedTitle =
      locale === "tr" && page.sourceLang === "en"
        ? page.langlinks?.find((l) => l.lang === "tr")?.["*"]?.trim()
        : undefined;
    const title = (trLinkedTitle || rawTitle).replace(/\s*\([^)]*\)\s*$/, "").trim();
    const titleLower = title.toLowerCase();
    const rawTitleLower = rawTitle.toLowerCase();
    const body = `${page.description ?? ""} ${page.extract ?? ""}`;

    if (
      title.length < 3 ||
      /^\d{4}\b/.test(title) ||
      /^(list of|timeline of|history of|geography of|economy of|demographics of|culture of)/i.test(
        rawTitle
      ) ||
      titleLower === cityLower ||
      rawTitleLower === cityLower ||
      titleLower === cityBaseLower ||
      rawTitleLower === cityBaseLower ||
      titleLower.startsWith(`${cityLower},`) ||
      titleLower.startsWith(`${cityBaseLower},`) ||
      WIKI_NOISE_REGEX.test(`${rawTitle} ${title} ${page.description ?? ""}`)
    ) {
      continue;
    }

    const dist = fastDistKm(anchorLat, anchorLng, coord.lat, coord.lon);
    if (dist > maxDistKm) continue;

    const fameScore = computeWikiFameScore(page);
    const isRuins = /(antik|ören|ruins|archaeolog|acropolis|akropol|höyük|kervansaray|manastır)/i.test(
      `${rawTitle} ${title} ${page.description ?? ""}`
    );
    const totalScore = fameScore;

    // If a native-locale place already exists within 150m, boost its fame score and skip foreign duplicate!
    const existingNearby = out.find(
      (u) => fastDistKm(u.latitude, u.longitude, coord.lat, coord.lon) < 0.15
    );
    if (existingNearby) {
      if ((existingNearby.notabilityScore ?? 0) < totalScore) {
        existingNearby.notabilityScore = totalScore;
      }
      continue;
    }

    const category = classifyHeritageCategory(`${rawTitle} ${title}`, page.description ?? "");
    const copyMatchesLocale = !page.sourceLang || page.sourceLang === locale;

    const editorialNote =
      (copyMatchesLocale ? cleanWikiExtract(page.extract, page.description) : null) ??
      buildLocalizedWikiFallbackNote(category, cityLabel, locale);

    const tip = buildActionableTip(category, `${rawTitle} ${title}`, body, locale);

    out.push({
      id: `mp-wiki-${page.sourceLang ?? locale}-${page.pageid}`,
      name: title,
      category,
      editorialNote,
      tip,
      address: cityLabel,
      city: cityLabel,
      latitude: coord.lat,
      longitude: coord.lon,
      notabilityScore: totalScore,
      visitMinutes: defaultVisitMinutesFor(category, isRuins),
      verifiedBy: "wikipedia",
    });
  }

  return out.sort((a, b) => (b.notabilityScore ?? 0) - (a.notabilityScore ?? 0));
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
    const isMajorOrMandatory =
      role === "origin" ||
      role === "destination" ||
      role === "mandatory_stop" ||
      role === "major_city";

    const [decodedTiles, wikiEn, wikiTr, ovpData] = await Promise.all([
      Promise.all(tiles.map((t) => fetchAndDecodePoiTile(template, t, locale, name))),
      fetchWikipediaRichNear({
        latitude,
        longitude,
        radiusKm: wikiRadiusKm,
        lang: "en",
        includeTrLangLinks: locale === "tr",
      }),
      locale === "tr"
        ? fetchWikipediaRichNear({ latitude, longitude, radiusKm: wikiRadiusKm, lang: "tr" })
        : Promise.resolve([]),
      isMajorOrMandatory
        ? fetchOverpassCityData({
            cityName: name,
            center: { latitude, longitude },
            locale,
            radiusM: 2200,
          }).catch(() => ({ places: [], liveFoodVenues: [] }))
        : Promise.resolve({ places: [], liveFoodVenues: [] }),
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

    const ovpPlaces: VerifiedPlace[] = ovpData.places
      .filter((p) => fastDistKm(latitude, longitude, p.latitude, p.longitude) <= 3.6)
      .map((p) => ({
        ...p,
        city: name,
        visitMinutes: p.visitMinutes ?? defaultVisitMinutesFor(p.category),
      }));

    const tilePlaces: VerifiedPlace[] = [];
    const transitHubs: TransitHub[] = [];
    const seenTransit = new Set<string>();

    for (const d of decodedTiles) {
      for (const p of d.places) {
        const distFromCenter = fastDistKm(latitude, longitude, p.latitude, p.longitude);
        if (distFromCenter > (isStandalone ? 2.8 : 4.8)) continue;
        // For rural/standalone heritage stops, NEVER pull random rank-1 village diners, campsites, or corner shops!
        if (
          isStandalone &&
          (p.category === "eat" || p.category === "drink" || p.category === "shopping")
        ) {
          continue;
        }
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

    const combined = [...wikiPlaces, ...ovpPlaces, ...tilePlaces].sort(
      (a, b) => (b.notabilityScore ?? 0) - (a.notabilityScore ?? 0)
    );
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

      // Fine 28m same-category dedup + 450m substring dedup so dual-entrance markets/parks
      // (e.g. "Mercato Esquilino" vs "Nuovo Mercato Esquilino") NEVER appear twice!
      const duplicateSpot = unique.some((u) => {
        const d = fastDistKm(u.latitude, u.longitude, item.latitude, item.longitude);
        if (u.category === item.category && d < 0.028) return true;
        if (u.category === item.category && d < 0.45) {
          const uNorm = u.name
            .toLowerCase()
            .normalize("NFD")
            .replace(/[\u0300-\u036f]/g, "")
            .replace(/ı/g, "i")
            .replace(/\s+/g, " ")
            .trim();
          if (
            (uNorm.length >= 6 && normName.includes(uNorm)) ||
            (normName.length >= 6 && uNorm.includes(normName))
          ) {
            return true;
          }
        }
        return false;
      });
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

  const primarySig = `${from.latitude.toFixed(4)},${from.longitude.toFixed(4)}->${to.latitude.toFixed(4)},${to.longitude.toFixed(4)}`;
  const cachedPrimary = primaryRoadCache.get(primarySig);
  let osrmRoutes: RawOsrmRoute[];
  if (cachedPrimary && Date.now() < cachedPrimary.expiresAt) {
    osrmRoutes = cachedPrimary.routes;
  } else {
    osrmRoutes = await queryOsrmProfile([from, to], "driving", true, true, 9500);
    if (osrmRoutes.length > 0) {
      putBounded(
        primaryRoadCache,
        primarySig,
        { expiresAt: Date.now() + 30 * 60_000, routes: osrmRoutes },
        180
      );
    }
  }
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

  const padKm = Math.max(55, Math.min(280, straightKm * 0.34));
  const avgLat = (minLat + maxLat) * 0.5;
  const cosLat = Math.max(0.25, Math.cos((avgLat * Math.PI) / 180));
  const padLat = padKm / 111.32;
  const padLng = padLat / cosLat;

  // Use z9 up to 550 km, z8 up to 1400 km, and fall back to z7 ONLY if the rectangular grid would exceed 56 tiles
  // (NEVER drop/skip tiles inside the corridor, which previously skipped Trondheim's z8 tile at high latitudes!)
  let discZoom = straightKm > 1400 ? 7 : straightKm > 550 ? 8 : 9;
  let tl = latLonToTile(Math.min(80, maxLat + padLat), Math.max(-179, minLng - padLng), discZoom);
  let br = latLonToTile(Math.max(-80, minLat - padLat), Math.min(179, maxLng + padLng), discZoom);
  while (discZoom > 6 && (br.x - tl.x + 1) * (br.y - tl.y + 1) > 64) {
    discZoom -= 1;
    tl = latLonToTile(Math.min(80, maxLat + padLat), Math.max(-179, minLng - padLng), discZoom);
    br = latLonToTile(Math.max(-80, minLat - padLat), Math.min(179, maxLng + padLng), discZoom);
  }

  const tiles: { z: number; x: number; y: number }[] = [];
  for (let x = tl.x; x <= br.x; x++) {
    for (let y = tl.y; y <= br.y; y++) {
      tiles.push({ z: discZoom, x, y });
    }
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
  // Mode-aware endpoint buffer so nearby iconic cities (e.g. Düsseldorf 24km from Duisburg) are NEVER deleted in Detailed/Wander!
  const minEndpointBufferKm =
    mode === "direct"
      ? Math.max(20, Math.min(34, straightKm * 0.1))
      : mode === "detailed"
      ? Math.max(12, Math.min(20, straightKm * 0.055))
      : Math.max(8, Math.min(14, straightKm * 0.04));
  const chordMargin = mode === "direct" ? 0.06 : mode === "detailed" ? 0.03 : 0.02;
  const maxCorridorLateralKm = Math.max(65, Math.min(280, straightKm * 0.36));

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
    if (chordT < chordMargin || chordT > 1 - chordMargin) continue;

    const signedLateralKm = (px - ax) * -uy + (py - ay) * ux;
    const rm = roadIndex.query(s.latitude, s.longitude);
    const distToPrimaryKm = rm.distanceKm < 900 ? rm.distanceKm : Math.abs(signedLateralKm);
    const isMajorCand = s.kind === "city" && s.rank <= 9;
    const lateralLimit = isMajorCand
      ? maxCorridorLateralKm
      : Math.min(180, maxCorridorLateralKm);
    if (distToPrimaryKm > lateralLimit) continue;

    const alongT = rm.distanceKm < 900 ? rm.progress : chordT;

    allFlankTowns.push({
      ...s,
      signedLateralKm,
      distToPrimaryKm,
      alongT,
    });

    // Major Cities: OpenMapTiles assigns class="city" & rank 2..9 to major/regional cities
    // (Düsseldorf, Köln, Bonn, Wiesbaden, Mainz, Frankfurt, Mannheim, Heidelberg, Karlsruhe, Leverkusen, etc.)
    const isMajor = s.kind === "city" && s.rank <= 9;
    const isMedium =
      !isMajor &&
      ((s.kind === "city" && s.rank <= 13) || (s.kind === "town" && s.rank <= 10));

    if (!isMajor && !isMedium) continue;

    const fameScore =
      (s.kind === "city" ? 64 : 42) + Math.max(0, (12 - s.rank) * 3.5);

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

  // Mode-aware deduplication: keep neighboring iconic cities (e.g. Mainz & Wiesbaden 9km apart, Leverkusen & Köln 12km apart, Mannheim & Heidelberg 18km apart)!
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

  const majorMinSep = mode === "direct" ? 26 : mode === "detailed" ? 9 : 6;
  const mediumMinSep = mode === "direct" ? 22 : mode === "detailed" ? 9 : 6;

  const cleanMajor = dedupNodes(majorCities, majorMinSep);
  const cleanMedium = dedupNodes(
    mediumCities.filter(
      (m) =>
        !cleanMajor.some(
          (maj) => fastDistKm(maj.latitude, maj.longitude, m.latitude, m.longitude) < mediumMinSep
        )
    ),
    mediumMinSep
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

    const wikiBatches = await runWithConcurrency(searchAnchors.slice(0, 5), 6, async (anc) => {
      const [enP, trP] = await Promise.all([
        fetchWikipediaRichNear({
          latitude: anc.latitude,
          longitude: anc.longitude,
          radiusKm: anc.radiusKm,
          lang: "en",
          includeTrLangLinks: locale === "tr",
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

    const minFameForStandalone = mode === "detailed" ? 44 : 40;
    const maxRoadDistForStandalone =
      mode === "detailed"
        ? Math.min(35, Math.max(18, straightKm * 0.12))
        : Math.min(55, Math.max(24, straightKm * 0.16));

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
        rank: 5,
        fameScore: Math.min(54, (wp.notabilityScore ?? 30) + 2),
        alongT: rm.distanceKm < 900 ? rm.progress : chordT,
        distToPrimaryKm,
        signedLateralKm,
        seedPlace: wp,
      });
    }
  }

  const cleanGems = dedupNodes(standaloneGems, 24).slice(0, 6);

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
  mode: CorridorStyle;
  penalizeIds: Set<string>;
  from: GeocodedLocation;
  to: GeocodedLocation;
}): CandidateStageNode[] {
  const { pool, targetCount, flankBias, mode, penalizeIds, from, to } = params;
  if (pool.length === 0 || targetCount <= 0) return [];

  const isWander = mode === "wander";
  const minGapKm = isWander ? 7 : 12;
  const straightKm = Math.max(
    1,
    fastDistKm(from.latitude, from.longitude, to.latitude, to.longitude)
  );

  // Filter pool by flank bias for dedicated West/North or East/South alternatives
  const eligible = pool.filter((cand) => {
    if (flankBias === "left") return cand.signedLateralKm <= 16;
    if (flankBias === "right") return cand.signedLateralKm >= -16;
    return true;
  });
  const activePool = eligible.length >= Math.min(3, targetCount) ? eligible : pool;

  const chosen: CandidateStageNode[] = [];
  const chosenIds = new Set<string>();

  const canAdd = (cand: CandidateStageNode): boolean => {
    if (chosenIds.has(cand.id)) return false;
    return !chosen.some(
      (c) => fastDistKm(c.latitude, c.longitude, cand.latitude, cand.longitude) < minGapKm
    );
  };

  // PASS 1: In Wander (`s_curve`) & Detailed (`center`), capture high-prominence cities
  // the route passes right over/beside so we NEVER skip Düsseldorf, Leverkusen, Köln, Bonn, Mainz, Wiesbaden, Heidelberg!
  if (flankBias === "s_curve" || flankBias === "center") {
    const onCorridorKm = isWander ? 20 : 20;
    const onCorridorCap = Math.min(
      targetCount,
      Math.max(2, Math.ceil(targetCount * (isWander ? 0.72 : 0.6)))
    );
    const onCorridorCities = activePool
      .filter(
        (c) =>
          (c.role === "major_city" || (isWander && c.role === "medium_city")) &&
          c.distToPrimaryKm <= onCorridorKm
      )
      .sort((a, b) => {
        // Strongly reward cities literally right on the corridor (<= 14km) like Düsseldorf, Leverkusen, Köln, Wiesbaden, Mainz!
        const sA = a.fameScore - a.distToPrimaryKm * 0.95 + (a.distToPrimaryKm <= 12 ? 12 : 0);
        const sB = b.fameScore - b.distToPrimaryKm * 0.95 + (b.distToPrimaryKm <= 12 ? 12 : 0);
        return sB - sA;
      });

    for (const c of onCorridorCities) {
      if (chosen.length >= onCorridorCap) break;
      if (!canAdd(c)) continue;
      chosen.push(c);
      chosenIds.add(c.id);
    }
  }

  // PASS 2: Fill remaining slots up to targetCount with balanced corridor coverage + scenic flank sweep
  while (chosen.length < targetCount) {
    let bestCand: CandidateStageNode | null = null;
    let bestScore = -Infinity;

    for (const cand of activePool) {
      if (!canAdd(cand)) continue;

      let s = cand.fameScore;
      // Strongly prefer real cities over minor standalone entries
      if (cand.role === "major_city") s += 14;
      else if (cand.role === "medium_city") s += 6;

      if (penalizeIds.has(cand.id)) {
        // Stronger penalty on left/right alternatives so each alternative takes a genuinely distinct corridor!
        s -= flankBias === "left" || flankBias === "right" ? 34 : 18;
      }

      if (flankBias === "center") {
        s -= cand.distToPrimaryKm * 0.36;
      } else if (flankBias === "left") {
        // Reward cities meaningfully on the left/west/north flank (10..70 km off center)
        const flankDepth = Math.max(0, -cand.signedLateralKm);
        s += Math.min(28, flankDepth * 0.65) - Math.max(0, flankDepth - 70) * 0.4;
      } else if (flankBias === "right") {
        const flankDepth = Math.max(0, cand.signedLateralKm);
        s += Math.min(28, flankDepth * 0.65) - Math.max(0, flankDepth - 70) * 0.4;
      } else {
        // Grand Wander `s_curve`: actively reward scenic detours (12..65 km off highway) like Koblenz, Wiesbaden, Mainz, Heidelberg!
        s +=
          Math.min(20, cand.distToPrimaryKm * 0.38) -
          Math.max(0, cand.distToPrimaryKm - 68) * 0.55;
      }

      // Gentle spacing bonus across the length of the leg so all thirds of the journey have rich stops
      const nearbyAlong = chosen.filter(
        (c) => Math.abs(c.alongT - cand.alongT) < (isWander ? 0.08 : 0.14)
      ).length;
      s -= nearbyAlong * (isWander ? 6 : 12);

      if (s > bestScore) {
        bestScore = s;
        bestCand = cand;
      }
    }

    if (!bestCand) break;
    chosen.push(bestCand);
    chosenIds.add(bestCand.id);
  }

  if (chosen.length <= 1) return chosen;

  // PASS 3: Order with 2-Opt TSP fixed from `from` -> `to` for a smooth, zero-backtracking scenic curve!
  type TspNode = { latitude: number; longitude: number; ref?: CandidateStageNode };
  const orderWithTsp = (nodes: CandidateStageNode[]): CandidateStageNode[] => {
    const seq: TspNode[] = [
      { latitude: from.latitude, longitude: from.longitude },
      ...nodes.map((ref) => ({ latitude: ref.latitude, longitude: ref.longitude, ref })),
      { latitude: to.latitude, longitude: to.longitude },
    ];
    const opt = optimizeOrderTsp(seq, { fixStart: true, fixEnd: true });
    return opt
      .slice(1, -1)
      .map((x) => x.ref)
      .filter((x): x is CandidateStageNode => Boolean(x));
  };

  let ordered = orderWithTsp(chosen);

  // Enforce reasonable detour ratio so scenic curves stay enjoyable and never zig-zag excessively
  const maxChordRatio = isWander ? 1.68 : 1.42;
  let guard = 0;
  while (ordered.length > 2 && guard < 10) {
    guard++;
    const fullSeq = [from, ...ordered, to];
    const len = pathLengthKm(fullSeq);
    if (len <= straightKm * maxChordRatio) break;

    let dropIdx = -1;
    let bestSave = -1;
    for (let i = 0; i < ordered.length; i++) {
      const prev = i === 0 ? from : ordered[i - 1];
      const next = i === ordered.length - 1 ? to : ordered[i + 1];
      const save =
        fastDistKm(prev.latitude, prev.longitude, ordered[i].latitude, ordered[i].longitude) +
        fastDistKm(ordered[i].latitude, ordered[i].longitude, next.latitude, next.longitude) -
        fastDistKm(prev.latitude, prev.longitude, next.latitude, next.longitude);
      if (save > bestSave) {
        bestSave = save;
        dropIdx = i;
      }
    }
    if (dropIdx === -1) break;
    ordered.splice(dropIdx, 1);
    ordered = orderWithTsp(ordered);
  }

  return ordered;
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
      maxOnRouteKm = 12,
      excludeIds?: Set<string>
    ): CandidateStageNode[] => {
      const idx = createRouteSpatialIndex(coords);
      const maxPerLeg = Math.max(1, Math.min(2, Math.floor(leg.straightKm / 220) + 1));
      const hits = leg.majorCities
        .filter((c) => c.rank <= 5 && !excludeIds?.has(c.id))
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
      intermediateNodes: majorOnPolyline(leg, leg.primaryRoad.geometry.coordinates, 12),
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
            true,
            5500
          );
          if (
            viaRes[0] &&
            viaRes[0].distance <= leg.primaryRoad.distance * 1.32 &&
            !hasDeadEndBacktrack(viaRes[0], 2.5)
          ) {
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
              true,
              5500
            );
            if (
              viaRes[0] &&
              viaRes[0].distance <= leg.primaryRoad.distance * 1.34 &&
              !hasDeadEndBacktrack(viaRes[0], 2.5)
            ) {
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
  const maxTotalIntermediate = mode === "detailed" ? 8 : 11;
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
            ? 2
            : leg.straightKm < 210
            ? 4
            : leg.straightKm < 550
            ? 6
            : 7
          : leg.straightKm < 80
          ? 3
          : leg.straightKm < 210
          ? 5
          : leg.straightKm < 550
          ? 9
          : 10;

      const capForLeg = Math.max(
        1,
        Math.min(rawTarget, Math.ceil(maxTotalIntermediate * Math.max(0.3, legShare)))
      );

      const maxLateralKm =
        mode === "detailed"
          ? Math.min(68, Math.max(28, leg.straightKm * 0.24))
          : Math.min(115, Math.max(46, leg.straightKm * 0.34));
      // Allow major parallel-corridor cities (e.g. Trondheim on E6 when primary is E45!) up to 250 km laterally!
      const maxMajorLateralKm = Math.min(255, Math.max(maxLateralKm, leg.straightKm * 0.25));

      const pool = [
        ...leg.majorCities.filter((c) => c.distToPrimaryKm <= maxMajorLateralKm),
        ...leg.mediumCities.filter((c) => c.distToPrimaryKm <= maxLateralKm),
        ...leg.standaloneGems.filter((c) => c.distToPrimaryKm <= maxLateralKm),
      ];

      const picked = selectProgressiveBandNodes({
        pool,
        targetCount: capForLeg,
        flankBias: spec.flank,
        mode,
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
  exactEnd: [number, number],
  maxSnapKm = 0.45
): [number, number][] {
  if (coords.length === 0) return [exactStart, exactEnd];
  const out = [...coords];
  const startGapKm = fastDistKm(out[0][1], out[0][0], exactStart[1], exactStart[0]);
  if (!sameCoord(out[0], exactStart) && startGapKm <= maxSnapKm) {
    out.unshift(exactStart);
  } else if (sameCoord(out[0], exactStart)) {
    out[0] = exactStart;
  }
  const lastPt = out[out.length - 1];
  const endGapKm = fastDistKm(lastPt[1], lastPt[0], exactEnd[1], exactEnd[0]);
  if (!sameCoord(lastPt, exactEnd) && endGapKm <= maxSnapKm) {
    out.push(exactEnd);
  } else if (sameCoord(lastPt, exactEnd)) {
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
  stops: VerifiedPlace[],
  cacheOnly = false
): Promise<RawOsrmRoute | null> {
  if (stops.length < 2) return null;
  const sig = stops
    .map((s) => `${s.latitude.toFixed(4)},${s.longitude.toFixed(4)}`)
    .join(";");

  const cached = cityChainRouteCache.get(sig);
  if (cached && Date.now() < cached.expiresAt) return cached.route;
  if (cacheOnly) return null;

  const inflight = inflightCityChains.get(sig);
  if (inflight) return inflight;

  const task = (async () => {
    const pts = stops.map((s) => ({ latitude: s.latitude, longitude: s.longitude }));
    // Keep foot chunks at 10 stops so pedestrian routing (OSRM-foot / Valhalla pedestrian) succeeds
    // cleanly without falling back to one-way car motorways around parks!
    const chunkSize = 10;
    const chunks: Array<Array<{ latitude: number; longitude: number }>> = [];
    for (let i = 0; i < pts.length - 1; i += chunkSize - 1) {
      const slice = pts.slice(i, Math.min(pts.length, i + chunkSize));
      if (slice.length >= 2) chunks.push(slice);
    }

    const chunkRoutes = await Promise.all(
      chunks.map(async (chunk) => {
        const footRes = await queryOsrmProfile(chunk, "foot", false, true, 6500);
        if (footRes[0]) return footRes[0];
        const driveRes = await queryOsrmProfile(chunk, "driving", false, true, 6500);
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
  allowOffStreetPrune?: boolean;
  cacheOnlyRouting?: boolean;
}): Promise<{
  validStops: VerifiedPlace[];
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
  const {
    stageId,
    stageName,
    stops,
    transitHubs,
    allowOffStreetPrune = true,
    cacheOnlyRouting = false,
  } = params;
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
      validStops: stops,
      segments: [],
      distanceKm: 0,
      durationMinutes: 0,
      usedTransit: false,
      usedTransitHubs: [],
      arrivalTransitByStopIdx,
    };
  }

  const osrmRoute = await fetchCityChainOsrm(stops, cacheOnlyRouting);
  const osrmLegs = osrmRoute?.legs ?? [];

  // REAL STREET-SNAP & LAKE/SUBURB DETOUR VERIFICATION:
  // 1) If any in-city pin sits > 0.35 km off the nearest real street/footpath (in sea/water/wilderness), prune it!
  // 2) If a city's first or last stop forces a giant lake-wrap or suburb walk (> 1.8 km AND > 2.1x straight-line,
  //    like Sorø Stop 94 across the lake or Flensburg Stop 64 on a suburban hill!), prune that outlier stop!
  if (allowOffStreetPrune && osrmLegs.length === stops.length - 1) {
    const offStreetIndices = new Set<number>();
    const legEndpoint = (legIdx: number, atEnd: boolean): [number, number] | null => {
      const steps = osrmLegs[legIdx]?.steps;
      if (!steps || steps.length === 0) return null;
      const coords = atEnd
        ? steps[steps.length - 1]?.geometry?.coordinates
        : steps[0]?.geometry?.coordinates;
      if (!coords || coords.length === 0) return null;
      return atEnd ? coords[coords.length - 1] : coords[0];
    };

    for (let idx = 0; idx < stops.length; idx++) {
      const stop = stops[idx];
      const pt =
        idx < stops.length - 1
          ? legEndpoint(idx, false) ?? legEndpoint(idx - 1, true)
          : legEndpoint(idx - 1, true);
      if (!pt) continue;
      const snapDistKm = fastDistKm(stop.latitude, stop.longitude, pt[1], pt[0]);
      if (snapDistKm > 0.35) {
        offStreetIndices.add(idx);
      }
    }

    if (stops.length >= 4) {
      const checkEdgeDetour = (edgeIdx: number, neighborIdx: number, legIdx: number) => {
        const legKm = (osrmLegs[legIdx]?.distance ?? 0) / 1000;
        const straightKm = fastDistKm(
          stops[edgeIdx].latitude,
          stops[edgeIdx].longitude,
          stops[neighborIdx].latitude,
          stops[neighborIdx].longitude
        );
        if (legKm > 2.1 || (legKm > 1.55 && legKm > straightKm * 2.05)) {
          offStreetIndices.add(edgeIdx);
        }
      };
      checkEdgeDetour(0, 1, 0);
      checkEdgeDetour(stops.length - 1, stops.length - 2, stops.length - 2);
    }

    if (offStreetIndices.size > 0 && stops.length - offStreetIndices.size >= 1) {
      const cleanedStops = stops.filter((_, idx) => !offStreetIndices.has(idx));
      return buildCityStageSegments({
        stageId,
        stageName,
        stops: cleanedStops,
        transitHubs,
        allowOffStreetPrune: false,
        cacheOnlyRouting,
      });
    }
  }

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

    // Smart "When Needed" Public Transit (~1.1km+ hop across downtown with close stations)
    const shouldTryTransit = straightKm >= 1.05 || streetWalkKm >= 1.35;
    const nearA = shouldTryTransit ? findHubNear(a.latitude, a.longitude, 0.42) : null;
    const nearB = shouldTryTransit ? findHubNear(b.latitude, b.longitude, 0.42) : null;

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

      if (hubSpanKm >= 0.75 && nearA.distKm + nearB.distKm < straightKm * 0.62) {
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

    // Guard against car-fallback one-way/park detour loops (e.g. circling 2 km around Englischer Garten!):
    // Only replace if 2-point pedestrian routing actually returns a cleaner street route, OR for tiny <250m hops!
    let finalWalkCoords = rawStepCoords;
    let finalWalkKm = streetWalkKm;
    const isCrazyDetour =
      !cacheOnlyRouting &&
      finalWalkCoords.length >= 2 &&
      finalWalkKm > Math.max(0.55, straightKm * 1.95);
    if (isCrazyDetour) {
      const pairFoot = await queryOsrmProfile([a, b], "foot", false, false, 4500);
      const pairRoute = pairFoot[0];
      if (
        pairRoute &&
        pairRoute.distance / 1000 <= Math.max(0.75, straightKm * 2.0)
      ) {
        finalWalkCoords = pairRoute.geometry.coordinates;
        finalWalkKm = pairRoute.distance / 1000;
      } else if (straightKm < 0.28) {
        finalWalkCoords = [exactA, exactB];
        finalWalkKm = straightKm * 1.18;
      }
    }

    const simplifiedStreet =
      finalWalkCoords.length >= 2
        ? simplifyDouglasPeucker(finalWalkCoords, 0.00008, 220)
        : [exactA, exactB];

    const lockedCoords = lockSegmentEndpoints(simplifiedStreet, exactA, exactB, 0.35);
    const distKm = Math.max(0.08, Math.round(finalWalkKm * 100) / 100);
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
    validStops: stops,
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
        const res = await queryOsrmProfile(waypoints, "driving", false, true, 8500);
        // For unvisited shapingVia waypoints, reject ANY >= 2.5 km dead-end spur (e.g. shooting into Deventer and U-turning out!)
        if (res[0] && (!shapingVia || !hasDeadEndBacktrack(res[0], 2.5))) {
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
            8500
          );
          resolved = fallbackDirect[0] ?? null;
        }
        // Final retry if transient network blip returned empty — never draw a straight line over water/land!
        if (!resolved) {
          await new Promise((r) => setTimeout(r, 350));
          const retryDirect = await queryOsrmProfile(
            [
              { latitude: fromPlace.latitude, longitude: fromPlace.longitude },
              { latitude: toPlace.latitude, longitude: toPlace.longitude },
            ],
            "driving",
            false,
            true,
            9500
          );
          resolved = retryDirect[0] ?? null;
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
  corridorCities?: CandidateStageNode[];
  skipUncachedCityRouting?: boolean;
}): Promise<{
  option: RouteOption;
  allTransitHubs: TransitHub[];
} | null> {
  const {
    blueprint,
    optionIndex,
    mode,
    locale,
    corridorCities = [],
    skipUncachedCityRouting = false,
  } = params;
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
  const stagePools = await runWithConcurrency(stageSpecs, 8, (st) =>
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
  // 2A Speed Architecture: Intercity highways & ferries ALWAYS route on 100% real roads,
  // while multi-city in-city pedestrian sidewalks (when >= 4 stages) hydrate lazily in ~280ms
  // on the client as the user zooms into or clicks any city — eliminating 20-30s upfront foot-router stalls!
  const deferCitySidewalks = skipUncachedCityRouting || stageSpecs.length >= 4;
  const cityBuildsPromise = runWithConcurrency(stageSpecs, 3, (st, k) =>
    buildCityStageSegments({
      stageId: st.id,
      stageName: st.name,
      stops: stageOrderedStops[k],
      transitHubs: stagePools[k].transitHubs,
      cacheOnlyRouting: deferCitySidewalks,
    })
  );

  const intercityIndices = Array.from({ length: stageSpecs.length - 1 }, (_, k) => k);
  const canBatchIntercity =
    intercityIndices.length >= 2 &&
    intercityIndices.length <= 24 &&
    intercityIndices.every((k) => !stageSpecs[k].shapingViaAfter);

  const intercityBuildsPromise = (async (): Promise<RouteSegment[][]> => {
    const fetchIndividualLeg = async (k: number): Promise<RouteSegment[]> => {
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
    };

    if (canBatchIntercity) {
      // Batch 5 legs (10 waypoints) sequentially per blueprint -> 1 single fast OSRM request per 5 legs, zero 429 burst!
      const BATCH_MAX_LEGS = 5;
      const batchGroups: number[][] = [];
      for (let i = 0; i < intercityIndices.length; i += BATCH_MAX_LEGS) {
        batchGroups.push(intercityIndices.slice(i, i + BATCH_MAX_LEGS));
      }

      const groupResults = await runWithConcurrency(batchGroups, 2, async (group) => {
        const batchPts: { latitude: number; longitude: number }[] = [];
        for (const k of group) {
          const exitPlace = stageOrderedStops[k][stageOrderedStops[k].length - 1];
          const entryPlace = stageOrderedStops[k + 1][0];
          batchPts.push(
            { latitude: exitPlace.latitude, longitude: exitPlace.longitude },
            { latitude: entryPlace.latitude, longitude: entryPlace.longitude }
          );
        }
        const batchRes = await queryOsrmProfile(batchPts, "driving", false, true, 8500);
        const batchRoute = batchRes[0];
        if (!batchRoute?.legs || batchRoute.legs.length < group.length * 2 - 1) {
          // Only fall back to individual legs for THIS failed group — never drop succeeded groups!
          return runWithConcurrency(group, 3, fetchIndividualLeg);
        }
        return group.map((k, localIdx) => {
          const exitPlace = stageOrderedStops[k][stageOrderedStops[k].length - 1];
          const entryPlace = stageOrderedStops[k + 1][0];
          const legData = batchRoute.legs![localIdx * 2];
          const exactStart: [number, number] = [exitPlace.longitude, exitPlace.latitude];
          const exactEnd: [number, number] = [entryPlace.longitude, entryPlace.latitude];
          const fromLabel = `${stageSpecs[k].name} (${exitPlace.name})`;
          const toLabel = `${stageSpecs[k + 1].name} (${entryPlace.name})`;

          const legStepCoords: [number, number][] = [];
          for (const st of legData.steps ?? []) {
            const c = st.geometry?.coordinates;
            if (!c || c.length === 0) continue;
            if (legStepCoords.length === 0) legStepCoords.push(...c);
            else legStepCoords.push(...c.slice(1));
          }
          const synthRoute: RawOsrmRoute = {
            distance: legData.distance,
            duration: legData.duration,
            legs: [legData],
            geometry: {
              type: "LineString",
              coordinates: legStepCoords.length >= 2 ? legStepCoords : [exactStart, exactEnd],
            },
          };
          const rawSegments = extractRealMultimodalSegments(
            synthRoute,
            fromLabel,
            toLabel,
            locale,
            `${blueprint.id}-ic-${k}`
          ).map((s) => ({ ...s, context: "intercity" as const }));

          if (rawSegments.length === 0) {
            return [
              {
                id: `${blueprint.id}-ic-${k}-drive`,
                mode: "drive" as const,
                context: "intercity" as const,
                fromLabel,
                toLabel,
                distanceKm: Math.max(0.5, Math.round((legData.distance / 1000) * 10) / 10),
                durationMinutes: Math.max(2, Math.round(legData.duration / 60)),
                speedKmh: 82,
                geometry: {
                  type: "LineString" as const,
                  coordinates: lockSegmentEndpoints(synthRoute.geometry.coordinates, exactStart, exactEnd),
                },
              },
            ];
          }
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
        });
      });

      return groupResults.flat();
    }

    return runWithConcurrency(intercityIndices, 4, fetchIndividualLeg);
  })();

  const [cityBuildsRaw, intercityBuildsRaw] = await Promise.all([
    cityBuildsPromise,
    intercityBuildsPromise,
  ]);

  // Apply any in-city off-street/in-water stop pruning returned by buildCityStageSegments!
  const activeStageSpecs = [...stageSpecs];
  const activeStageOrderedStops = stageOrderedStops.map(
    (stops, k) => cityBuildsRaw[k]?.validStops ?? stops
  );
  const activeCityBuilds = [...cityBuildsRaw];
  const activeIntercityBuilds = [...intercityBuildsRaw];

  // REAL ROAD-SNAP & DEAD-END OUT-AND-BACK SPUR VERIFICATION:
  // 1) If a standalone POI sits > 1.5 km from any drivable road (wilderness / mountain / water), drop it!
  // 2) If a standalone or minor town stage forces a >= 6 km dead-end out-and-back backtrack spur
  //    (driving down a dead-end road and turning 180° back out on the exact same road, e.g. Stora Blåsjön!), drop it!
  const sampleAlongLine = (
    coords: [number, number][],
    targetKm: number,
    fromEnd: boolean
  ): [number, number] | null => {
    if (coords.length < 2) return null;
    let acc = 0;
    if (!fromEnd) {
      for (let i = 0; i < coords.length - 1; i++) {
        const d = fastDistKm(coords[i][1], coords[i][0], coords[i + 1][1], coords[i + 1][0]);
        if (acc + d >= targetKm) return coords[i + 1];
        acc += d;
      }
      return null;
    }
    for (let i = coords.length - 1; i > 0; i--) {
      const d = fastDistKm(coords[i][1], coords[i][0], coords[i - 1][1], coords[i - 1][0]);
      if (acc + d >= targetKm) return coords[i - 1];
      acc += d;
    }
    return null;
  };

  const isDeadEndSpur = (
    inSegs?: RouteSegment[],
    outSegs?: RouteSegment[],
    minBacktrackKm = 6
  ): boolean => {
    if (!inSegs || !outSegs) return false;
    const inCoords = inSegs.flatMap((s, idx) =>
      idx === 0 ? s.geometry.coordinates : s.geometry.coordinates.slice(1)
    );
    const outCoords = outSegs.flatMap((s, idx) =>
      idx === 0 ? s.geometry.coordinates : s.geometry.coordinates.slice(1)
    );
    if (minBacktrackKm <= 6) {
      const in6 = sampleAlongLine(inCoords, 6, true);
      const out6 = sampleAlongLine(outCoords, 6, false);
      if (in6 && out6 && fastDistKm(in6[1], in6[0], out6[1], out6[0]) < 2.2) {
        return true;
      }
    }
    const in12 = sampleAlongLine(inCoords, 12, true);
    const out12 = sampleAlongLine(outCoords, 12, false);
    if (in12 && out12 && fastDistKm(in12[1], in12[0], out12[1], out12[0]) < 2.8) {
      return true;
    }
    return false;
  };

  const droppedStageIndices = new Set<number>();
  for (let k = 1; k < activeStageSpecs.length - 1; k++) {
    const role = activeStageSpecs[k].role;
    if (role === "origin" || role === "destination" || role === "mandatory_stop") continue;
    const stop = activeStageOrderedStops[k]?.[0];
    if (!stop) continue;
    const inSegs = activeIntercityBuilds[k - 1];
    const outSegs = activeIntercityBuilds[k];

    if (role === "standalone") {
      const inCoords = inSegs?.[inSegs.length - 1]?.geometry.coordinates;
      const outCoords = outSegs?.[0]?.geometry.coordinates;
      const inPt = inCoords?.[inCoords.length - 1];
      const outPt = outCoords?.[0];
      const inGap = inPt ? fastDistKm(stop.latitude, stop.longitude, inPt[1], inPt[0]) : 99;
      const outGap = outPt ? fastDistKm(stop.latitude, stop.longitude, outPt[1], outPt[0]) : 99;
      if (inGap > 1.5 || outGap > 1.5 || isDeadEndSpur(inSegs, outSegs, 6)) {
        droppedStageIndices.add(k);
      }
    } else if (role === "medium_city" && isDeadEndSpur(inSegs, outSegs, 6)) {
      droppedStageIndices.add(k);
    } else if (
      role === "major_city" &&
      isDeadEndSpur(inSegs, outSegs, mode === "direct" ? 6 : 12)
    ) {
      // Prevent 12+ km dead-end bridge/lake U-turns (e.g. Eskilstuna -> Västerås -> back over Kvicksund bridge -> Södertälje!)
      droppedStageIndices.add(k);
    }
  }

  // Also detect any stage whose entry/exit stop changed after in-city off-street pruning
  const changedEdgeStages = new Set<number>();
  for (let k = 0; k < activeStageSpecs.length; k++) {
    const oldStops = stageOrderedStops[k];
    const newStops = activeStageOrderedStops[k];
    if (
      oldStops?.[0]?.id !== newStops?.[0]?.id ||
      oldStops?.[oldStops.length - 1]?.id !== newStops?.[newStops.length - 1]?.id
    ) {
      changedEdgeStages.add(k);
    }
  }

  let finalStageSpecs = activeStageSpecs;
  let finalStageOrderedStops = activeStageOrderedStops;
  let finalCityBuilds = activeCityBuilds;
  let finalIntercityBuilds = activeIntercityBuilds;

  if (droppedStageIndices.size > 0 || changedEdgeStages.size > 0) {
    const keptIndices = activeStageSpecs
      .map((_, idx) => idx)
      .filter((idx) => !droppedStageIndices.has(idx));
    finalStageSpecs = keptIndices.map((idx) => activeStageSpecs[idx]);
    finalStageOrderedStops = keptIndices.map((idx) => activeStageOrderedStops[idx]);
    finalCityBuilds = keptIndices.map((idx) => activeCityBuilds[idx]);
    finalIntercityBuilds = await Promise.all(
      keptIndices.slice(0, -1).map(async (origFrom, pos) => {
        const origTo = keptIndices[pos + 1];
        if (
          origTo === origFrom + 1 &&
          !changedEdgeStages.has(origFrom) &&
          !changedEdgeStages.has(origTo)
        ) {
          return activeIntercityBuilds[origFrom];
        }
        const fromStops = finalStageOrderedStops[pos];
        const toStops = finalStageOrderedStops[pos + 1];
        return fetchIntercityConnectorSegments({
          fromPlace: fromStops[fromStops.length - 1],
          fromStageName: finalStageSpecs[pos].name,
          toPlace: toStops[0],
          toStageName: finalStageSpecs[pos + 1].name,
          locale,
          legPrefix: `${blueprint.id}-ic-rebridge-${pos}`,
        });
      })
    );
  }

  // POST-ROUTE ON-HIGHWAY MAJOR CITY CAPTURE (Detailed & Wander modes):
  // Scan the exact z8 tiles touching the ACTUAL routed highway polyline (0 skipped tiles!) so if
  // the highway drives right through/past ANY major city (<= 14 km, e.g. Trondheim on E6!),
  // we AUTOMATICALLY insert it as a full stage with downtown stops!
  if (mode !== "direct" && finalStageSpecs.length < 15) {
    const allLegCoords = finalIntercityBuilds.flatMap((segs) =>
      segs.flatMap((s) => s.geometry.coordinates)
    );
    const highwayTileMap = new Map<string, { z: number; x: number; y: number }>();
    if (allLegCoords.length >= 2) {
      const sampled = sampleRouteCoordinates(allLegCoords, 45);
      for (const pt of sampled) {
        const t = latLonToTile(pt.latitude, pt.longitude, 8);
        highwayTileMap.set(`${t.x}:${t.y}`, t);
      }
    }
    const highwayTemplate = highwayTileMap.size > 0 ? await getOpenFreeMapTemplate() : null;
    const highwaySettlements =
      highwayTemplate && highwayTileMap.size > 0
        ? await discoverSettlementsFromZ9Tiles(
            highwayTemplate,
            Array.from(highwayTileMap.values()),
            locale
          )
        : [];

    const combinedCities: CandidateStageNode[] = [...corridorCities];
    const seenCityKey = new Set(combinedCities.map((c) => c.name.toLowerCase()));
    for (const s of highwaySettlements) {
      if (s.kind !== "city" || s.rank > 9) continue;
      const key = s.name.toLowerCase();
      if (seenCityKey.has(key)) continue;
      seenCityKey.add(key);
      combinedCities.push({
        id: `hw-city-${key.replace(/[^a-z0-9]+/g, "-")}-${Math.round(s.latitude * 10)}`,
        name: s.name,
        role: "major_city",
        latitude: s.latitude,
        longitude: s.longitude,
        rank: s.rank,
        fameScore: 64 + Math.max(0, (12 - s.rank) * 3.5),
        alongT: 0.5,
        distToPrimaryKm: 0,
        signedLateralKm: 0,
      });
    }

    const existingNames = new Set(finalStageSpecs.map((s) => s.name.toLowerCase()));
    const insertions: Array<{
      afterPos: number;
      progress: number;
      city: CandidateStageNode;
    }> = [];

    for (let pos = 0; pos < finalIntercityBuilds.length; pos++) {
      const legCoords = finalIntercityBuilds[pos].flatMap((s, idx) =>
        idx === 0 ? s.geometry.coordinates : s.geometry.coordinates.slice(1)
      );
      if (legCoords.length < 2) continue;
      const legIdx = createRouteSpatialIndex(legCoords);

      const hits = combinedCities
        .filter(
          (c) =>
            c.role === "major_city" &&
            !existingNames.has(c.name.toLowerCase()) &&
            !finalStageSpecs.some(
              (s) => fastDistKm(s.latitude, s.longitude, c.latitude, c.longitude) < 22
            ) &&
            !insertions.some(
              (ins) =>
                ins.city.name.toLowerCase() === c.name.toLowerCase() ||
                fastDistKm(ins.city.latitude, ins.city.longitude, c.latitude, c.longitude) < 22
            )
        )
        .map((c) => ({ city: c, m: legIdx.query(c.latitude, c.longitude) }))
        .filter(({ m }) => m.distanceKm <= 14 && m.progress >= 0.08 && m.progress <= 0.92)
        .sort((a, b) => b.city.fameScore - a.city.fameScore)
        .slice(0, 2)
        .sort((a, b) => a.m.progress - b.m.progress);

      for (const h of hits) {
        if (finalStageSpecs.length + insertions.length >= 15) break;
        existingNames.add(h.city.name.toLowerCase());
        insertions.push({ afterPos: pos, progress: h.m.progress, city: h.city });
      }
    }

    if (insertions.length > 0) {
      // Harvest pools & build city loops for all newly captured on-highway major cities in parallel
      const capturedBuilds = await Promise.all(
        insertions.map(async (ins, idx) => {
          const stId = `${blueprint.id}-captured-${idx}`;
          const pool = await harvestStageGuidePool({
            name: ins.city.name,
            latitude: ins.city.latitude,
            longitude: ins.city.longitude,
            role: ins.city.role,
            mode,
            locale,
          });
          const ordered = selectAndOrderDirectionalStops({
            pool: pool.places,
            stageCenter: { latitude: ins.city.latitude, longitude: ins.city.longitude },
            prevAnchor: {
              latitude: finalStageSpecs[ins.afterPos].latitude,
              longitude: finalStageSpecs[ins.afterPos].longitude,
            },
            nextAnchor: {
              latitude: finalStageSpecs[ins.afterPos + 1].latitude,
              longitude: finalStageSpecs[ins.afterPos + 1].longitude,
            },
            mode,
            role: ins.city.role,
            variantShift: optionIndex,
          });
          const cityBuild = await buildCityStageSegments({
            stageId: stId,
            stageName: ins.city.name,
            stops: ordered,
            transitHubs: pool.transitHubs,
            cacheOnlyRouting: skipUncachedCityRouting,
          });
          return {
            afterPos: ins.afterPos,
            progress: ins.progress,
            spec: {
              id: stId,
              name: ins.city.name,
              role: ins.city.role,
              latitude: ins.city.latitude,
              longitude: ins.city.longitude,
            } as RawStageDescriptor,
            stops: cityBuild.validStops,
            cityBuild,
          };
        })
      );

      // Rebuild stage arrays with inserted cities and split only the touched intercity legs!
      const newSpecs: RawStageDescriptor[] = [];
      const newStops: VerifiedPlace[][] = [];
      const newCityBuilds: typeof finalCityBuilds = [];
      const newIntercityPromises: Array<Promise<RouteSegment[]>> = [];

      for (let pos = 0; pos < finalStageSpecs.length; pos++) {
        newSpecs.push(finalStageSpecs[pos]);
        newStops.push(finalStageOrderedStops[pos]);
        newCityBuilds.push(finalCityBuilds[pos]);

        if (pos < finalStageSpecs.length - 1) {
          const hereIns = capturedBuilds
            .filter((b) => b.afterPos === pos)
            .sort((a, b) => a.progress - b.progress);
          if (hereIns.length === 0) {
            newIntercityPromises.push(Promise.resolve(finalIntercityBuilds[pos]));
          } else {
            const chainSpecs = [
              finalStageSpecs[pos],
              ...hereIns.map((h) => h.spec),
              finalStageSpecs[pos + 1],
            ];
            const chainStops = [
              finalStageOrderedStops[pos],
              ...hereIns.map((h) => h.stops),
              finalStageOrderedStops[pos + 1],
            ];
            for (const h of hereIns) {
              newSpecs.push(h.spec);
              newStops.push(h.stops);
              newCityBuilds.push(h.cityBuild);
            }
            for (let c = 0; c < chainSpecs.length - 1; c++) {
              const fromS = chainStops[c];
              const toS = chainStops[c + 1];
              newIntercityPromises.push(
                fetchIntercityConnectorSegments({
                  fromPlace: fromS[fromS.length - 1],
                  fromStageName: chainSpecs[c].name,
                  toPlace: toS[0],
                  toStageName: chainSpecs[c + 1].name,
                  locale,
                  legPrefix: `${blueprint.id}-ic-cap-${pos}-${c}`,
                })
              );
            }
          }
        }
      }

      finalStageSpecs = newSpecs;
      finalStageOrderedStops = newStops;
      finalCityBuilds = newCityBuilds;
      finalIntercityBuilds = await Promise.all(newIntercityPromises);
    }
  }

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
    finalStageOrderedStops.reduce((acc, arr) => acc + arr.length, 0)
  );

  for (let k = 0; k < finalStageSpecs.length; k++) {
    const st = finalStageSpecs[k];
    const cityRes = finalCityBuilds[k];
    const rawStops = finalStageOrderedStops[k];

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
    if (k < finalStageSpecs.length - 1) {
      const icSegs = finalIntercityBuilds[k];
      rawAllSegments.push(...icSegs);
      const icKm = Math.round(icSegs.reduce((a, s) => a + s.distanceKm, 0) * 10) / 10;
      const icMin = icSegs.reduce((a, s) => a + s.durationMinutes, 0);
      totalIntercityKm += icKm;

      const modes: SegmentMode[] = [];
      for (const s of icSegs) {
        if (!modes.includes(s.mode)) modes.push(s.mode);
      }

      const exitStop = enrichedStagePlaces[enrichedStagePlaces.length - 1];
      const nextEntryStop = finalStageOrderedStops[k + 1][0];

      nextIntercityLeg = {
        fromStopName: exitStop.name,
        toStopName: nextEntryStop.name,
        toStageName: finalStageSpecs[k + 1].name,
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

  // 4) Materialize ALL corridor blueprints in parallel!
  // Shared stage pools, Wikipedia lookups, and intercity OSRM legs deduplicate automatically via inflight maps,
  // cutting multi-alternative latency by ~2x without dropping any real highway geometry or stop accuracy!
  const allCorridorCities: CandidateStageNode[] = legWorlds.flatMap((w) => [
    ...w.majorCities,
    ...w.mediumCities,
  ]);
  const materialized = await Promise.all(
    blueprints.map((bp, bpIdx) =>
      materializeBlueprintOption({
        blueprint: bp,
        optionIndex: 0,
        mode,
        locale,
        corridorCities: allCorridorCities,
        skipUncachedCityRouting: bpIdx > 0 || mode !== "direct",
      })
    )
  );

  // Filter valid & enforce reasonable detour cap in Geze Tozma ("ÇOK OLMAMASI ŞARTIYLA")
  const maxAllowedRatio =
    mode === "direct" ? 1.42 : mode === "detailed" ? 1.65 : 1.95;

  const validOptions: RouteOption[] = [];
  const mergedTransitHubs: TransitHub[] = [];
  const seenHubKeys = new Set<string>();

  for (const item of materialized) {
    if (!item) continue;
    const { option, allTransitHubs } = item;

    // NEVER keep a broken alternative that fell back to a fake 2-point straight intercity line!
    const hasStraightIntercityFallback = option.segments.some(
      (s) =>
        s.context !== "city" &&
        s.distanceKm > 8 &&
        s.geometry.coordinates.length <= 2
    );
    if (hasStraightIntercityFallback && validOptions.length >= 1) {
      continue;
    }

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
      corridorCities: allCorridorCities,
    });
    if (secondPass) {
      const hasFakeStraight = secondPass.option.segments.some(
        (s) =>
          s.context !== "city" &&
          s.distanceKm > 8 &&
          s.geometry.coordinates.length <= 2
      );
      if (!hasFakeStraight) {
        validOptions.push(secondPass.option);
      }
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
