import type {
  CategoryId,
  CorridorStyle,
  LlmPlaceCandidate,
  Locale,
  RouteSummary,
  TransitHub,
  TransitKind,
  VerifiedPlace,
} from "@/types/travel";
import { haversineKm, pointToRouteMetrics } from "./geo";
import { fetchOverpassCityData, type LiveOsmVenue } from "./overpass";
import {
  harvestCityFromVectorTiles,
  harvestCuratedRouteCorridor,
} from "./tile-poi";
import { fetchWikivoyageCityPlaces } from "./wikivoyage";

const USER_AGENT = "TrailsTravelGuide/2.0 (https://github.com/Emirisr/trails)";

async function fetchJsonWithTimeout<T>(
  url: string,
  options: RequestInit = {},
  timeoutMs = 5500
): Promise<T | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        ...options,
        signal: controller.signal,
        headers: {
          "User-Agent": USER_AGENT,
          "Api-User-Agent": USER_AGENT,
          Accept: "application/json",
          ...(options.headers ?? {}),
        },
        cache: "no-store",
      });
      if ((res.status === 429 || res.status === 503) && attempt === 0) {
        clearTimeout(timer);
        await new Promise((r) => setTimeout(r, 450));
        continue;
      }
      if (!res.ok) return null;
      return (await res.json()) as T;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
  return null;
}

// ============================================================================
// CANDIDATE VERIFICATION (for optional LLM mode)
// ============================================================================

interface RawVerifiedPoint {
  name: string;
  address: string;
  city?: string;
  country?: string;
  latitude: number;
  longitude: number;
  verifiedBy: VerifiedPlace["verifiedBy"];
}

async function verifyWithGooglePlaces(
  query: string,
  biasLat: number,
  biasLng: number,
  apiKey: string
): Promise<RawVerifiedPoint | null> {
  const data = await fetchJsonWithTimeout<{
    places?: Array<{
      displayName?: { text?: string };
      formattedAddress?: string;
      location?: { latitude?: number; longitude?: number };
    }>;
  }>(
    "https://places.googleapis.com/v1/places:searchText",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Goog-Api-Key": apiKey,
        "X-Goog-FieldMask":
          "places.displayName,places.formattedAddress,places.location",
      },
      body: JSON.stringify({
        textQuery: query,
        maxResultCount: 1,
        locationBias: {
          circle: {
            center: { latitude: biasLat, longitude: biasLng },
            radius: 35000,
          },
        },
      }),
    },
    5500
  );

  const place = data?.places?.[0];
  if (
    !place?.location?.latitude ||
    !place?.location?.longitude ||
    !place.formattedAddress
  ) {
    return null;
  }

  return {
    name: place.displayName?.text || query,
    address: place.formattedAddress,
    latitude: place.location.latitude,
    longitude: place.location.longitude,
    verifiedBy: "google_places",
  };
}

async function verifyWithGeoapify(
  query: string,
  biasLat: number,
  biasLng: number,
  apiKey: string
): Promise<RawVerifiedPoint | null> {
  const url = new URL("https://api.geoapify.com/v1/geocode/search");
  url.searchParams.set("text", query);
  url.searchParams.set("limit", "1");
  url.searchParams.set("bias", `proximity:${biasLng},${biasLat}`);
  url.searchParams.set("apiKey", apiKey);

  const data = await fetchJsonWithTimeout<{
    features?: Array<{
      geometry?: { coordinates?: [number, number] };
      properties?: {
        name?: string;
        formatted?: string;
        city?: string;
        country?: string;
      };
    }>;
  }>(url.toString(), {}, 5500);

  const feat = data?.features?.[0];
  if (!feat?.geometry?.coordinates) return null;

  return {
    name: feat.properties?.name || query,
    address: feat.properties?.formatted || query,
    city: feat.properties?.city,
    country: feat.properties?.country,
    longitude: feat.geometry.coordinates[0],
    latitude: feat.geometry.coordinates[1],
    verifiedBy: "geoapify",
  };
}

async function verifyWithWikipedia(query: string): Promise<RawVerifiedPoint | null> {
  const url = new URL("https://en.wikipedia.org/w/api.php");
  url.searchParams.set("action", "query");
  url.searchParams.set("generator", "search");
  url.searchParams.set("gsrsearch", query);
  url.searchParams.set("gsrlimit", "3");
  url.searchParams.set("prop", "coordinates|description");
  url.searchParams.set("format", "json");

  const data = await fetchJsonWithTimeout<{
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
  }>(url.toString(), {}, 4500);

  const pages = Object.values(data?.query?.pages ?? [])
    .filter((p) => p.coordinates?.[0])
    .sort((a, b) => (a.index ?? 99) - (b.index ?? 99));
  const best = pages[0];
  if (!best?.coordinates?.[0] || !best.title) return null;

  return {
    name: best.title,
    address: query,
    latitude: best.coordinates[0].lat,
    longitude: best.coordinates[0].lon,
    verifiedBy: "wikipedia",
  };
}

export async function verifyCandidates(params: {
  candidates: LlmPlaceCandidate[];
  mode: "destination" | "route";
  anchor: { latitude: number; longitude: number };
  route?: RouteSummary;
}): Promise<VerifiedPlace[]> {
  const googleKey = process.env.PLACES_API_KEY?.trim();
  const geoapifyKey = process.env.GEOAPIFY_API_KEY?.trim();

  const verified: VerifiedPlace[] = [];
  const batchSize = 4;

  for (let i = 0; i < params.candidates.length; i += batchSize) {
    const slice = params.candidates.slice(i, i + batchSize);
    const results = await Promise.all(
      slice.map(async (candidate, idx) => {
        const searchQuery = `${candidate.name}, ${candidate.city}`;
        let point: RawVerifiedPoint | null = null;

        if (googleKey) {
          point = await verifyWithGooglePlaces(
            searchQuery,
            params.anchor.latitude,
            params.anchor.longitude,
            googleKey
          );
        } else if (geoapifyKey) {
          point = await verifyWithGeoapify(
            searchQuery,
            params.anchor.latitude,
            params.anchor.longitude,
            geoapifyKey
          );
        }

        if (!point) {
          point = await verifyWithWikipedia(searchQuery);
        }
        if (!point) return null;

        let detourKm: number | undefined;
        let routeOrder: number | undefined;

        if (params.mode === "route" && params.route) {
          const metrics = pointToRouteMetrics(
            point.latitude,
            point.longitude,
            params.route.geometry.coordinates
          );
          if (metrics.distanceKm > 80) return null;
          detourKm = metrics.distanceKm;
          routeOrder = metrics.progress;
        } else {
          const distFromCity = haversineKm(
            params.anchor.latitude,
            params.anchor.longitude,
            point.latitude,
            point.longitude
          );
          if (distFromCity > 85) return null;
        }

        const place: VerifiedPlace = {
          id: `v-${i + idx}-${candidate.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`,
          name: candidate.name,
          category: candidate.category,
          editorialNote: candidate.editorialNote,
          tip: candidate.tip,
          address: point.address,
          city: point.city || candidate.city,
          country: point.country,
          latitude: point.latitude,
          longitude: point.longitude,
          detourKm,
          routeOrder,
          notabilityScore: 18,
          verifiedBy: point.verifiedBy,
        };
        return place;
      })
    );

    for (const r of results) {
      if (r) verified.push(r);
    }
  }

  return deduplicatePlaces(verified, params.mode === "route");
}

export function deduplicatePlaces(
  places: VerifiedPlace[],
  sortByRoute: boolean
): VerifiedPlace[] {
  const unique: VerifiedPlace[] = [];
  const seenNames = new Set<string>();

  for (const item of places) {
    const key = item.name
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/ı/g, "i")
      .replace(/\s+/g, " ")
      .trim();
    if (seenNames.has(key)) continue;

    // Spatial dedup: catch bilingual/duplicate pins for the exact same landmark within 75m (same category),
    // within 45m (cross-category), OR overlapping large-park/landmark names within 450m (e.g. "Palmengarten" vs "Palmengarten Frankfurt")!
    const isNearDup = unique.some((u) => {
      const dist = haversineKm(u.latitude, u.longitude, item.latitude, item.longitude);
      if (dist < 0.045) return true;
      if (u.category === item.category && dist < 0.075) return true;
      if (u.category === item.category && dist < 0.45) {
        const uKey = u.name
          .toLowerCase()
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .replace(/ı/g, "i")
          .replace(/\s+/g, " ")
          .trim();
        if (
          (uKey.length >= 6 && key.includes(uKey)) ||
          (key.length >= 6 && uKey.includes(key))
        ) {
          return true;
        }
      }
      return false;
    });
    if (isNearDup) continue;

    seenNames.add(key);
    unique.push(item);
  }

  if (sortByRoute) {
    unique.sort((a, b) => (a.routeOrder ?? 0) - (b.routeOrder ?? 0));
  }

  return unique;
}

// ============================================================================
// STRICT TURKISH + ENGLISH WIKIPEDIA REGIONAL HERITAGE COMPLEMENT
// Strictly respects active UI locale (via Wikipedia langlinks + language-pure copy),
// enforces real pageview fame floor, and blocks obscure statues/schools/hospitals!
// ============================================================================

interface WikiRichPage {
  pageid: number;
  title: string;
  length?: number;
  description?: string;
  pageviews?: Record<string, number | null>;
  coordinates?: Array<{ lat: number; lon: number }>;
  langlinks?: Array<{ lang: string; "*": string }>;
  sourceLang?: "en" | "tr";
}

const NOISE_WIKI_PATTERN =
  /(station|railway|metro|tram|airport|aerodrome|havalimanı|havaalanı|otogar|school|high school|academy|university|college|lisesi|lise\b|ilkokul|ortaokul|üniversite|universite|fakülte|fakulte|okul|kolej|enstitü|hospital|clinic|medical|hastane|tıp merkezi|football|soccer|basketball|volleyball|stadium|arena|stadyum|stadion|spor salonu|spor kulübü|belediyespor|election|seçim|municipality|borough|province|prefecture|district|city district|district of\b|subdivision of|urban district|residential district|inner-city district|canton|county|department|commune|neighbourhood|neighborhood|quarter of|suburb of|village in|town in|city in|locality in|settlement in|hamlet in|small locality|tätort|småort|unincorporated|census-designated|yerleşim yeri|köyü\b|\bköy\b|\bcamp\b|camping|kamp alanı|stugby|caravan|belediyesi|belediye\b|kaymakamlık|valilik|ilçesi|mahallesi|beldesi|\bsemt\b|\bsemti\b|eyalet|vilayet|sancak|metropolitan area|büyükşehir|geographical region|coğrafi bölge|macroregion|traditional region|historical region|tarihi bölge|\bbölgesi\b|\bfylke\b|\blandskap\b|\blandsdel\b|(?:kuzey|güney|doğu|batı|orta|northern|southern|eastern|western|central)\s+(?:norveç|norway|isveç|sweden|finlandiya|finland|almanya|germany|fransa|france|italya|italy|ispanya|spain|türkiye|turkey|anadolu|anatolia|avrupa|europe|iskandinav|scandinavia|britanya|britain|ingiltere|england|iskoçya|scotland|irlanda|yunanistan|greece|japonya|japan|rusya|russia|polonya|poland|avusturya|austria|isviçre|switzerland)|konstantinopolis|constantinople|byzantium|bizantion|imparatorlu|empire\b|başkenti|former capital|capital of|historical city|tarihi şehir|tarihi kent|sultanate|kingdom of|republic of|duchy of|krallığı|krallıgı|cumhuriyeti|dükalığı|prensliği|eski ülke|tarihi devlet|festival\b|festivali|confederation|konfederasyon|historical state|former country|patriarchate|archdiocese|diocese|prelature|bishopric|eparchy|parish\b|piskoposlu|convention center|convention centre|congress hall|congress center|exhibition center|exhibition hall|fuar merkezi|kongre merkezi|finlandia hall|finlandia salonu|finlandia-talo|kruununhaka|katajanokka|tromsøya|spacetec|road tunnel|subsea tunnel|tüneli|\btunnel\b|mountain range|mountains of|dağları\b|sıradağ|\balps\b|\balpler\b|national park|millî park|milli park|nature reserve|naturreservat|tabiat parkı|tabiat koruma|biosphere reserve|wilderness|archipelago|takımada|peninsula|yarımada|plateau\b|platosu\b|tundra\b|glacier\b|buzulu\b|\bfjord\b|fjärden|sundet\b|vannet\b|inlet\b|strait\b|waterbody|body of water|fiyordu|fiyort\b|gulf of|körfezi\b|\bhaliç\b|golden horn|\bbosphorus\b|boğazı\b|marmara denizi|sea of |denizi\b|strait of|prens adaları|princes' islands|former palace|demolished|yıkılmış|proposed|unbuilt|planned skyscraper|cancelled|under construction|inşa edilmemiş|company|corporation|stock exchange|defunct|former|murder|assassination|suikast|attack|bombing|massacre|bloodbath|katliam|katliamı|fire of|battle of|siege of|treaty of|crash|accident|prison|jail|cezaevi|cemetery|burial ground|mezarlık|mezarlığı|embassy|consulate|ministry|government building|regjeringskvartalet|tax office|adliye|karakol|kışla|hackerspace|squat|office building|residential|suburb|motorway|highway|autobahn|junction|interchange|power plant|santral|barajı|radio station|television|newspaper|alışveriş merkezi|hamam|hamamı|kaplıca|bathhouse|sauna|büstü|büst\b|heykeli|heykel\b|\bstatue\b|sculpture\b|anıtı\b|çeşmesi|çeşme\b|sebili|türbesi|mescidi|mescit\b|çocuk parkı|oyun parkı|painting by|oil on canvas|novel by|film\b|music venue|concert hall.*pop|iş hanı|iş merkezi|rezidans|plaza\b|iskelesi\b|fabrik|waggonfabrik|factory|manufacturer|manufacturing|industrial|industrie|gmbh\b|\bag\b|rolling stock|locomotive|train builder|railway works|shipyard|tersane|refinery|rafineri|warehouse|fabrika|fabrikası|sanayi|maschinenbau|werk\b|werke\b|business park|teknopark)/i;

const CITY_WATERBODY_PATTERN =
  /(?<![\p{L}\p{N}])(lake|lakes|pond|bay|gulf|lagoon|strait|channel|fjord|fjärden|sundet|vannet|inlet|sound|göl|gölü|körfez|körfezi|koy|koyu|boğaz|boğazı)(?![\p{L}\p{N}])/iu;

const BARE_DISTRICT_TITLE_PATTERN =
  /^(kaartinkaupunki|ullanlinna|punavuori|kruununhaka|katajanokka|tromsøya|kamppi|kluuvi|töölö)$/i;

const BUILT_LANDMARK_EXEMPT_PATTERN =
  /(?<![\p{L}\p{N}])(palace|castle|museum|cathedral|church|tower|bridge|garden|viewpoint|fortress|citadel|opera|hall|saray|sarayı|kale|kalesi|müze|müzesi|kule|kulesi|köprü|köprüsü|bahçe|bahçesi)(?![\p{L}\p{N}])/iu;

function isCoarseMacroCoordinate(lat: number, lon: number): boolean {
  const latHalf = Math.abs(lat * 2 - Math.round(lat * 2)) < 0.0005;
  const lonHalf = Math.abs(lon * 2 - Math.round(lon * 2)) < 0.0005;
  const latMinute = Math.abs(lat * 60 - Math.round(lat * 60)) < 0.003;
  const lonMinute = Math.abs(lon * 60 - Math.round(lon * 60)) < 0.003;
  return (latHalf && lonHalf) || (latMinute && lonMinute && (latHalf || lonHalf));
}

function classifyWikiPlace(title: string, description: string): CategoryId {
  const text = `${title} ${description}`.toLowerCase();
  const isStatueOrPark =
    /(heykel|büst|statue|sculpture|fountain|çeşme|park\b|parkı|square|meydan)/i.test(
      text
    );
  if (
    !isStatueOrPark &&
    /(?<![\p{L}\p{N}])(museum|gallery of art|art gallery|kunsthalle|pinakothek|st[äa]del|liebieghaus|schirn|senckenberg|louvre|prado|uffizi|rijksmuseum|hermitage|albertina|belvedere|guggenheim|pompidou|tate|moma|filmmuseum|architekturmuseum|weltkulturen|müze|müzesi|sanat galerisi)(?![\p{L}\p{N}])/iu.test(
      text
    )
  ) {
    return "museum";
  }
  if (
    /(?<![\p{L}\p{N}])(viewpoint|lookout|observatory|observation deck|main tower|fernsehturm|television tower|waterfall|canyon|gorge|cliff|botanical|şelale|şelalesi|kanyon|kanyonu|tepe|tepesi|peribaca)(?![\p{L}\p{N}])/iu.test(
      text
    )
  ) {
    return "viewpoint";
  }
  if (
    /(?<![\p{L}\p{N}])(restaurant|bistro|bakery|taverna|trattoria|osteria|brasserie|food hall|market hall|saluhall|kauppahalli|mercado de san miguel|lokanta|lokantası|restoran|restoranı)(?![\p{L}\p{N}])/iu.test(
      text
    )
  ) {
    return "eat";
  }
  if (
    /(?<![\p{L}\p{N}])(caf[eé]|coffee|coffeehouse|chocolater[ií]a|pastry|confectionery|pub|bar|brewery|winery|tavern|kahve|kahvehanesi|pastane|pastanesi)(?![\p{L}\p{N}])/iu.test(
      text
    )
  ) {
    return "drink";
  }
  if (
    /(?<![\p{L}\p{N}])(bazaar|grand bazaar|spice bazaar|market hall|marketplace|arcade|passage|bookshop|antique|çarşı|çarşısı|bedesten|arasta)(?![\p{L}\p{N}])/iu.test(
      text
    )
  ) {
    return "shopping";
  }
  return "must_see";
}

function buildWikiCopy(
  category: CategoryId,
  description: string | undefined,
  cityName: string,
  locale: Locale,
  descMatchesLocale: boolean
): { editorialNote: string; tip: string } {
  const cleanDesc = descMatchesLocale ? description?.trim() : undefined;
  if (cleanDesc && cleanDesc.length >= 10 && cleanDesc.length <= 220) {
    const sentence = cleanDesc.endsWith(".") ? cleanDesc : `${cleanDesc}.`;
    return {
      editorialNote: sentence,
      tip:
        locale === "tr"
          ? "Bölge gezisinde öne çıkan doğrulanmış kültür ve keşif durağı."
          : "Standout verified cultural and regional highlight.",
    };
  }
  if (locale === "tr") {
    switch (category) {
      case "museum":
        return {
          editorialNote: `${cityName} tarihini, sanatını ve kültürel mirasını yansıtan öne çıkan müze.`,
          tip: "Kalıcı koleksiyon salonlarını rahat gezmek için en az 45–60 dakika ayır.",
        };
      case "viewpoint":
        return {
          editorialNote: `${cityName} silüetini ve çevresini en iyi açıdan izleyebileceğin popüler seyir noktası.`,
          tip: "Gün ışığında veya gün batımından 30 dakika önce ziyaret etmek en net manzarayı sunar.",
        };
      case "shopping":
        return {
          editorialNote: `${cityName} yerel kültürünü ve geleneksel zanaatını yansıtan tarihi çarşı ve pazar durağı.`,
          tip: "Gündüz saatlerinde tarihi koridorları ve yerel tezgahları yürüyerek keşfet.",
        };
      case "eat":
        return {
          editorialNote: `${cityName} yerel mutfak kültüründe öne çıkan doğrulanmış gastronomi durağı.`,
          tip: "Bölgenin imza lezzetlerini ve günün öne çıkan tabaklarını dene.",
        };
      case "drink":
        return {
          editorialNote: `${cityName} şehir gezisi sırasında mola vermek için öne çıkan kafe veya lokal durak.`,
          tip: "Yürüyüş temposunu dinlendirmek için ideal mola noktası.",
        };
      default:
        return {
          editorialNote: `${cityName} merkezinde tarihsel ve mimari önemiyle öne çıkan ikonik gezi noktası.`,
          tip: "Gün ışığında ziyaret etmek mimari detayları görmek için en keyifli deneyimi sunar.",
        };
    }
  }
  return {
    editorialNote: `Notable historic or cultural landmark in ${cityName}.`,
    tip: "Best visited in clear daylight.",
  };
}

const wikiNearCache = new Map<string, { expiresAt: number; pages: WikiRichPage[] }>();

async function fetchWikipediaNearFamous(params: {
  latitude: number;
  longitude: number;
  radiusKm: number;
  lang: "en" | "tr";
  includeTrLangLinks?: boolean;
  focusedKeywords?: string;
}): Promise<WikiRichPage[]> {
  const {
    latitude,
    longitude,
    radiusKm,
    lang,
    includeTrLangLinks = false,
    focusedKeywords,
  } = params;
  const cacheKey = `${lang}:${focusedKeywords ? `f:${focusedKeywords.slice(0, 12)}:` : ""}${includeTrLangLinks ? "lltr:" : ""}${latitude.toFixed(2)}:${longitude.toFixed(2)}:${radiusKm}`;
  const cached = wikiNearCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) return cached.pages;

  const keywords =
    focusedKeywords ??
    (lang === "tr"
      ? "(müze OR kale OR saray OR camii OR kilise OR medrese OR şelale OR kanyon OR manastır OR köprü OR meydanı OR çarşı OR kulesi OR antik OR sarnıcı)"
      : "(museum OR palace OR castle OR cathedral OR church OR mosque OR square OR bridge OR bazaar OR market OR tower OR gallery OR abbey OR fortress OR opera OR cistern)");

  const query = `nearcoord:${radiusKm}km,${latitude.toFixed(4)},${longitude.toFixed(4)} ${keywords}`;

  const url = new URL(`https://${lang}.wikipedia.org/w/api.php`);
  url.searchParams.set("action", "query");
  url.searchParams.set("generator", "search");
  url.searchParams.set("gsrsearch", query);
  url.searchParams.set("gsrlimit", "50");
  // Always request all langlinks on EN Wikipedia so we get BOTH TR localized title AND true global fame (language count)!
  const fetchLangLinks = includeTrLangLinks || lang === "en";
  url.searchParams.set(
    "prop",
    fetchLangLinks
      ? "coordinates|description|info|pageviews|langlinks"
      : "coordinates|description|info|pageviews"
  );
  url.searchParams.set("colimit", "max");
  url.searchParams.set("pvipdays", "3");
  if (fetchLangLinks) {
    url.searchParams.set("lllimit", "max");
  }
  url.searchParams.set("format", "json");

  const data = await fetchJsonWithTimeout<{
    query?: { pages?: Record<string, WikiRichPage> };
  }>(
    url.toString(),
    {
      headers: {
        "User-Agent": USER_AGENT,
        "Api-User-Agent": USER_AGENT,
      },
    },
    4500
  );

  const pages = (data?.query?.pages ? Object.values(data.query.pages) : []).map((p) => ({
    ...p,
    sourceLang: lang,
  }));
  if (wikiNearCache.size >= 250) {
    const oldest = wikiNearCache.keys().next().value;
    if (oldest) wikiNearCache.delete(oldest);
  }
  wikiNearCache.set(cacheKey, { expiresAt: Date.now() + 60 * 60_000, pages });
  return pages;
}

function getWikiViews(page: WikiRichPage): number {
  return Object.values(page.pageviews ?? {}).reduce<number>(
    (acc, v) => acc + (typeof v === "number" ? v : 0),
    0
  );
}

function scoreWikiPopularity(page: WikiRichPage): number {
  const views = getWikiViews(page);
  const len = page.length ?? 0;
  const langCount = page.langlinks?.length ?? 0;
  // Combine global language reach (sitelinks proxy), real human pageviews, and article depth!
  return langCount * 45 + views * 4 + Math.round(len / 90);
}

function computeWikiNotabilityScore(page: WikiRichPage): number {
  const views = getWikiViews(page);
  const len = page.length ?? 0;
  const langCount = page.langlinks?.length ?? 0;
  // True international fame separates Colosseum (142 langs -> 72+) from Baths of Nero (18 langs -> 45) & minor stubs!
  const langScore = Math.min(34, Math.round(Math.sqrt(langCount) * 3.1));
  const viewScore = Math.min(
    24,
    Math.max(4, Math.floor(Math.log2(Math.max(8, views * 3 + len / 120)) * 2.0))
  );
  return 18 + langScore + viewScore;
}

function convertWikiPages(params: {
  pages: WikiRichPage[];
  fallbackCity: string;
  locale: Locale;
  centerAnchor: { latitude: number; longitude: number; maxKm: number };
  routeCoords?: [number, number][];
}): VerifiedPlace[] {
  const out: VerifiedPlace[] = [];
  // Prefer native locale pages first so TR articles win over EN equivalents in TR mode,
  // while ranking within each group by real human popularity!
  const sorted = [...params.pages].sort((a, b) => {
    const aNative = a.sourceLang === params.locale ? 1 : 0;
    const bNative = b.sourceLang === params.locale ? 1 : 0;
    if (aNative !== bNative) return bNative - aNative;
    return scoreWikiPopularity(b) - scoreWikiPopularity(a);
  });
  const cityLower = params.fallbackCity.toLowerCase();
  const cityBaseLower = cityLower
    .split(/\s+am\s+|\s+an\s+der\s+|\s+on\s+|,/)[0]
    .trim();

  // Cross-language noise propagation: if EN Wikipedia explicitly classifies a coordinate as a
  // district/neighbourhood/former state/waterbody (e.g. Kaartinkaupunki, Ullanlinna), record it so
  // description-less TR Wikipedia stubs at the exact same spot are also rejected!
  const crossLangNoiseSpots: Array<{ lat: number; lon: number }> = [];
  for (const page of params.pages) {
    const coord = page.coordinates?.[0];
    if (!coord) continue;
    const desc = page.description?.trim() ?? "";
    if (!desc) continue;
    const isNoise =
      NOISE_WIKI_PATTERN.test(`${page.title} ${desc}`) ||
      (!params.routeCoords &&
        CITY_WATERBODY_PATTERN.test(`${page.title} ${desc}`) &&
        !BUILT_LANDMARK_EXEMPT_PATTERN.test(`${page.title} ${desc}`));
    if (isNoise) {
      crossLangNoiseSpots.push({ lat: coord.lat, lon: coord.lon });
    }
  }

  for (const page of sorted) {
    const coord = page.coordinates?.[0];
    if (!coord) continue;
    if (isCoarseMacroCoordinate(coord.lat, coord.lon)) continue;
    const views = getWikiViews(page);
    const len = page.length ?? 0;
    // Strict real-fame floor: reject obscure 9-review stubs!
    if (len < 2200 && views < 15) continue;
    if (views < 6 && len < 6000) continue;

    const desc = page.description?.trim() ?? "";
    if (
      !desc &&
      crossLangNoiseSpots.some(
        (n) => haversineKm(n.lat, n.lon, coord.lat, coord.lon) < 0.16
      )
    ) {
      continue;
    }
    const trLinkedTitle =
      params.locale === "tr" && page.sourceLang === "en"
        ? page.langlinks?.find((l) => l.lang === "tr")?.["*"]?.trim()
        : undefined;
    const displayTitle = (trLinkedTitle || page.title.trim())
      .replace(/\s*\([^)]*\)\s*$/, "")
      .trim();
    const titleLower = displayTitle.toLowerCase();
    const rawTitleLower = page.title.toLowerCase();

    if (
      displayTitle.length < 3 ||
      /^\d{4}\b/.test(displayTitle) ||
      /^(list of|timeline of|history of|geography of|economy of|demographics of|culture of|politics of|crown of|imperial crown)/i.test(
        page.title
      ) ||
      titleLower === cityLower ||
      rawTitleLower === cityLower ||
      titleLower === cityBaseLower ||
      rawTitleLower === cityBaseLower ||
      titleLower.startsWith(`${cityLower},`) ||
      titleLower.startsWith(`${cityBaseLower},`) ||
      BARE_DISTRICT_TITLE_PATTERN.test(displayTitle) ||
      NOISE_WIKI_PATTERN.test(`${page.title} ${displayTitle} ${desc}`)
    ) {
      continue;
    }

    // In city walking discovery, NEVER accept bare waterbodies (bays, lakes, straits — e.g. Riddarfjärden,
    // Prestvannet) whose coordinates sit in the middle of water and cause dead-end piers or uphill lake detours!
    if (
      !params.routeCoords &&
      CITY_WATERBODY_PATTERN.test(`${page.title} ${displayTitle} ${desc}`) &&
      !BUILT_LANDMARK_EXEMPT_PATTERN.test(`${page.title} ${displayTitle} ${desc}`)
    ) {
      continue;
    }

    const dist = haversineKm(
      params.centerAnchor.latitude,
      params.centerAnchor.longitude,
      coord.lat,
      coord.lon
    );
    if (dist > params.centerAnchor.maxKm) continue;

    // If an already-added native-locale entry sits within 150m, boost its fame score and skip the foreign duplicate!
    const existingNearby = out.find(
      (u) => haversineKm(u.latitude, u.longitude, coord.lat, coord.lon) < 0.15
    );
    const computedScore = computeWikiNotabilityScore(page);

    // In city mode, outer-ring (>3.6 km) Wikipedia articles must be genuinely blockbuster landmarks!
    if (!params.routeCoords && dist > 3.6 && computedScore < 48) {
      continue;
    }

    if (existingNearby) {
      if ((existingNearby.notabilityScore ?? 0) < computedScore) {
        existingNearby.notabilityScore = computedScore;
      }
      continue;
    }

    const category = classifyWikiPlace(`${page.title} ${displayTitle}`, desc);
    const descMatchesLocale = !page.sourceLang || page.sourceLang === params.locale;
    const copy = buildWikiCopy(
      category,
      desc || undefined,
      params.fallbackCity,
      params.locale,
      descMatchesLocale
    );

    let detourKm: number | undefined;
    let routeOrder: number | undefined;
    if (params.routeCoords && params.routeCoords.length >= 2) {
      const m = pointToRouteMetrics(coord.lat, coord.lon, params.routeCoords);
      detourKm = m.distanceKm;
      routeOrder = m.progress;
    }

    out.push({
      id: `wiki-${page.sourceLang ?? params.locale}-${page.pageid}`,
      name: displayTitle,
      category,
      editorialNote: copy.editorialNote,
      tip: copy.tip,
      address: params.fallbackCity,
      city: params.fallbackCity,
      latitude: coord.lat,
      longitude: coord.lon,
      detourKm,
      routeOrder,
      notabilityScore: computedScore,
      verifiedBy: "wikipedia",
    });
  }
  return out.sort((a, b) => (b.notabilityScore ?? 0) - (a.notabilityScore ?? 0));
}

function normPlaceKey(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/ı/g, "i")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function matchLiveOsmFoodVenue(
  place: VerifiedPlace,
  liveVenues: LiveOsmVenue[]
): LiveOsmVenue | null {
  const pNorm = normPlaceKey(place.name);
  const pWords = pNorm.split(" ").filter((w) => w.length >= 3);
  if (pWords.length === 0) return null;

  for (const v of liveVenues) {
    const distKm = haversineKm(place.latitude, place.longitude, v.latitude, v.longitude);
    if (distKm > 0.16) continue;
    const vNorm = normPlaceKey(v.name);
    if (vNorm === pNorm || vNorm.includes(pNorm) || pNorm.includes(vNorm)) {
      return v;
    }
    const vWords = vNorm.split(" ").filter((w) => w.length >= 3);
    const sharedWord = pWords.some((w) => vWords.includes(w));
    if (sharedWord) return v;
  }
  return null;
}

/**
 * 3-TIER ZERO-KEY ICONICITY-FIRST CITY DISCOVERY (~1.1s parallel!)
 * 1) Wikivoyage traveler-curated city & district guides (See / Eat / Drink / Buy)
 * 2) Wikipedia `nearcoord` + global `langlinks` + human `pageviews` fame ranking (iconic landmarks & museums!)
 * 3) Live Overpass OSM verification (`wikidata` landmarks + live `website & opening_hours` dining cross-check!)
 * Closed/stale Wikivoyage restaurants & concert halls (Aku-Aku, Lille Saigon, Nodee, Parktheateret) are gated
 * against live Overpass OSM so only verified living venues survive!
 */
export async function discoverCityWithTransit(params: {
  cityName: string;
  center: { latitude: number; longitude: number };
  locale: Locale;
}): Promise<{ places: VerifiedPlace[]; transitHubs: TransitHub[] }> {
  const [tileRes, wikiTr, wikiEn, wikiEnCultureDining, wvPlaces, ovpData] = await Promise.all([
    harvestCityFromVectorTiles({
      center: params.center,
      cityName: params.cityName,
      locale: params.locale,
      gridRadius: 2,
    }),
    params.locale === "tr"
      ? fetchWikipediaNearFamous({
          latitude: params.center.latitude,
          longitude: params.center.longitude,
          radiusKm: 5,
          lang: "tr",
        })
      : Promise.resolve([]),
    fetchWikipediaNearFamous({
      latitude: params.center.latitude,
      longitude: params.center.longitude,
      radiusKm: 5,
      lang: "en",
      includeTrLangLinks: params.locale === "tr",
    }),
    // Single combined focused query for iconic museums + historic dining/cafés/food halls (~250ms, parallel!)
    // Keeps Wikimedia parallel call count low (avoiding 429 rate-limits) while surfacing Fotografiska,
    // Skansen, Sobrino de Botín, Chocolatería San Ginés, Mercado de San Miguel, and Den Gyldene Freden!
    fetchWikipediaNearFamous({
      latitude: params.center.latitude,
      longitude: params.center.longitude,
      radiusKm: 4,
      lang: "en",
      includeTrLangLinks: params.locale === "tr",
      focusedKeywords:
        'museum OR gallery OR photography OR skansen OR restaurant OR cafe OR bakery OR tavern OR chocolateria OR "market hall" OR brasserie OR saluhall',
    }),
    fetchWikivoyageCityPlaces({
      cityName: params.cityName,
      center: params.center,
      locale: params.locale,
      maxRadiusKm: 5.5,
    }),
    fetchOverpassCityData({
      cityName: params.cityName,
      center: params.center,
      locale: params.locale,
    }),
  ]);

  const ovpPlaces = ovpData.places;
  const liveFoodVenues = ovpData.liveFoodVenues;
  const hasLiveOsmFoodIndex = liveFoodVenues.length >= 8;

  const wikiPlaces = convertWikiPages({
    pages:
      params.locale === "tr"
        ? [...wikiTr, ...wikiEn, ...wikiEnCultureDining]
        : [...wikiEn, ...wikiEnCultureDining],
    fallbackCity: params.cityName,
    locale: params.locale,
    centerAnchor: {
      latitude: params.center.latitude,
      longitude: params.center.longitude,
      maxKm: 5.5,
    },
  }).slice(0, 64);

  // Cross-source verification boost: places confirmed by >=2 independent sources (Wikivoyage + Wikipedia/Overpass)
  // are almost guaranteed true city legends (Städel, Main Tower, Römer, Wacker's Kaffee, Vefa Bozacısı, etc.)!
  const wvKeys = new Set(wvPlaces.map((p) => normPlaceKey(p.name)));
  const ovpKeys = new Set(ovpPlaces.map((p) => normPlaceKey(p.name)));
  const wikiKeys = new Set(wikiPlaces.map((p) => normPlaceKey(p.name)));

  const boostedWiki = wikiPlaces.map((p) => {
    const k = normPlaceKey(p.name);
    const matchesWv =
      wvKeys.has(k) ||
      wvPlaces.some(
        (w) => haversineKm(w.latitude, w.longitude, p.latitude, p.longitude) < 0.085
      );
    const matchesOvp =
      ovpKeys.has(k) ||
      ovpPlaces.some(
        (o) => haversineKm(o.latitude, o.longitude, p.latitude, p.longitude) < 0.085
      );
    const boost = (matchesWv ? 6 : 0) + (matchesOvp ? 4 : 0);
    return boost > 0 ? { ...p, notabilityScore: (p.notabilityScore ?? 0) + boost } : p;
  });

  // Living-Venue Gate for Wikivoyage eat/drink:
  // When live OSM data is available, reject stale/permanently-closed Wikivoyage restaurants/bars
  // or misfiled concert halls (e.g. Lille Saigon, Nodee, Parktheateret) that are NOT alive in OSM!
  const verifiedWv: VerifiedPlace[] = [];
  for (const p of wvPlaces) {
    if (p.category === "eat" || p.category === "drink") {
      if (hasLiveOsmFoodIndex) {
        const liveMatch = matchLiveOsmFoodVenue(p, liveFoodVenues);
        if (!liveMatch || (!liveMatch.hasWebsite && !liveMatch.hasHours && !liveMatch.hasWikidata)) {
          continue;
        }
        const alignedCat: CategoryId =
          liveMatch.amenity === "restaurant" ? "eat" : "drink";
        // Replace messy combined Wikivoyage titles (e.g. "Café Opera and Operakällaren") with the clean live OSM venue name
        // and clean street address so Google Maps opens the exact single venue!
        const hasCombinedName = /\s+(?:and|&|\/)\s+[A-ZÇĞİÖŞÜ]/.test(p.name);
        const cleanName = hasCombinedName ? liveMatch.name : p.name;
        const cleanAddr =
          liveMatch.address ||
          (p.address && p.address !== params.cityName ? p.address : params.cityName);
        verifiedWv.push({
          ...p,
          name: cleanName,
          category: alignedCat,
          address: cleanAddr,
          notabilityScore:
            (p.notabilityScore ?? 28) +
            10 +
            (liveMatch.hasWikidata ? 8 : 0) +
            (liveMatch.hasWebsite && liveMatch.hasHours ? 3 : 0),
        });
      } else {
        verifiedWv.push(p);
      }
      continue;
    }

    const k = normPlaceKey(p.name);
    const matchesWikiOrOvp =
      wikiKeys.has(k) ||
      ovpKeys.has(k) ||
      ovpPlaces.some(
        (o) => haversineKm(o.latitude, o.longitude, p.latitude, p.longitude) < 0.085
      );
    verifiedWv.push(
      matchesWikiOrOvp
        ? { ...p, notabilityScore: (p.notabilityScore ?? 26) + 8 }
        : p
    );
  }

  // Priority order for dedup: Wikipedia (localized landmark copy) -> Live-verified Wikivoyage -> Overpass -> Vector Tiles
  const combined = [
    ...boostedWiki,
    ...verifiedWv,
    ...ovpPlaces,
    ...tileRes.places,
  ].sort((a, b) => (b.notabilityScore ?? 0) - (a.notabilityScore ?? 0));

  const deduped = deduplicatePlaces(combined, false);

  // Enforce clean balanced category caps so viewpoints/parks NEVER drown out sights, museums, dining & cafés!
  const categoryCaps: Record<CategoryId, number> = {
    must_see: 22,
    museum: 14,
    eat: 12,
    drink: 10,
    viewpoint: 6,
    shopping: 6,
  };
  const catCounts: Record<CategoryId, number> = {
    must_see: 0,
    museum: 0,
    eat: 0,
    drink: 0,
    viewpoint: 0,
    shopping: 0,
  };
  const balanced: VerifiedPlace[] = [];
  for (const p of deduped) {
    if (catCounts[p.category] >= categoryCaps[p.category]) continue;
    catCounts[p.category] += 1;
    balanced.push(p);
  }

  return {
    places: balanced,
    transitHubs: tileRes.transitHubs,
  };
}

/**
 * ICONICITY-FIRST ROUTE DISCOVERY + REAL HUMAN POPULARITY WIKIPEDIA ENRICHMENT!
 * - Picks up to 10 EVENLY SPACED major cities from 0% to 100% (ALWAYS including Origin & Destination!)
 * - Queries Wikipedia politely (2-at-a-time, cached!) so ZERO 429 throttling ever happens!
 */
export async function discoverRoutePlaces(params: {
  route: RouteSummary;
  locale: Locale;
  corridorStyle?: CorridorStyle;
}): Promise<{
  places: VerifiedPlace[];
  transitHubs: TransitHub[];
  visitedCities: Array<{ name: string; latitude: number; longitude: number }>;
}> {
  const tileRes = await harvestCuratedRouteCorridor({
    coords: params.route.geometry.coordinates,
    segments: params.route.segments,
    mandatoryStops: params.route.mandatoryStops,
    distanceKm: params.route.distanceKm,
    waypoints: params.route.waypoints,
    originName: params.route.origin.name,
    destinationName: params.route.destination.name,
    locale: params.locale,
    corridorStyle: params.corridorStyle ?? "detailed",
  });

  // Select up to 10 EVENLY SPACED major cities from 0% to 100% (NEVER just first 8 from origin!)
  const allVisited = tileRes.visitedCities;
  let wikiCities = allVisited;
  if (allVisited.length > 10) {
    const picked = [allVisited[0]];
    const middle = allVisited.slice(1, -1);
    const step = middle.length / 8;
    for (let k = 0; k < 8; k++) {
      const c = middle[Math.min(middle.length - 1, Math.floor((k + 0.5) * step))];
      if (c && !picked.some((x) => x.name === c.name)) picked.push(c);
    }
    picked.push(allVisited[allVisited.length - 1]);
    wikiCities = picked;
  }

  // Polite 2-at-a-time concurrency pool for Wikipedia `nearcoord` + `pageviews` (0 throttling, cached!)
  const wikiPlaces: VerifiedPlace[] = [];
  for (let i = 0; i < wikiCities.length; i += 2) {
    const wave = wikiCities.slice(i, i + 2);
    const results = await Promise.all(
      wave.map(async (c) => {
        const [trPages, enPages] = await Promise.all([
          params.locale === "tr"
            ? fetchWikipediaNearFamous({
                latitude: c.latitude,
                longitude: c.longitude,
                radiusKm: 10,
                lang: "tr",
              })
            : Promise.resolve([]),
          fetchWikipediaNearFamous({
            latitude: c.latitude,
            longitude: c.longitude,
            radiusKm: 10,
            lang: "en",
            includeTrLangLinks: params.locale === "tr",
          }),
        ]);
        return convertWikiPages({
          pages: params.locale === "tr" ? [...trPages, ...enPages] : enPages,
          fallbackCity: c.name,
          locale: params.locale,
          centerAnchor: { latitude: c.latitude, longitude: c.longitude, maxKm: 14 },
          routeCoords: params.route.geometry.coordinates,
        }).slice(0, 14);
      })
    );
    for (const r of results) wikiPlaces.push(...r);
  }

  const merged = deduplicatePlaces([...wikiPlaces, ...tileRes.places], true);

  return {
    places: merged,
    transitHubs: tileRes.transitHubs,
    visitedCities: tileRes.visitedCities.map(({ name, latitude, longitude }) => ({
      name,
      latitude,
      longitude,
    })),
  };
}

export function classifyTransitKind(name: string): TransitKind {
  if (/metro|subway|u-bahn|marmaray/i.test(name)) return "metro";
  if (/tram/i.test(name)) return "tram";
  if (/ferry|pier|iskele|vapur/i.test(name)) return "ferry";
  return "train";
}
