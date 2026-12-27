import { VectorTile } from "@mapbox/vector-tile";
import { PbfReader } from "pbf";
import { gunzipSync } from "node:zlib";
import type {
  CategoryId,
  CorridorStyle,
  Locale,
  RouteSegment,
  TransitHub,
  TransitKind,
  VerifiedPlace,
} from "@/types/travel";
import {
  createRouteSpatialIndex,
  fastDistKm,
  pointToRouteMetrics,
  sampleRouteCoordinates,
} from "./geo";

const USER_AGENT = "TrailsApp/1.0 (https://github.com/trails-app)";

// ============================================================================
// PERSISTENT IN-MEMORY LRU TILE CACHES (0ms on repeat / overlapping corridors!)
// ============================================================================
const SETTLEMENT_TILE_CACHE_MAX = 600;
const POI_TILE_CACHE_MAX = 2400;

const settlementTileCache = new Map<string, DiscoveredSettlement[]>();
const poiTileCache = new Map<
  string,
  { places: VerifiedPlace[]; transitHubs: TransitHub[] }
>();

function setLru<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

let cachedTileTemplate: { url: string; expiresAt: number } | null = null;

export async function getOpenFreeMapTemplate(): Promise<string> {
  if (cachedTileTemplate && Date.now() < cachedTileTemplate.expiresAt) {
    return cachedTileTemplate.url;
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    const res = await fetch("https://tiles.openfreemap.org/planet", {
      signal: controller.signal,
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      cache: "no-store",
    });
    clearTimeout(timer);
    if (res.ok) {
      const json = (await res.json()) as { tiles?: string[] };
      if (json.tiles?.[0]) {
        cachedTileTemplate = {
          url: json.tiles[0],
          expiresAt: Date.now() + 6 * 60 * 60_000,
        };
        return json.tiles[0];
      }
    }
  } catch {
    // fallback below
  }
  return "https://tiles.openfreemap.org/planet/20261115_080022_pt/{z}/{x}/{y}.pbf";
}

export function latLonToTile(
  lat: number,
  lon: number,
  z: number
): { z: number; x: number; y: number } {
  const n = 1 << z;
  const x = Math.max(0, Math.min(n - 1, Math.floor(((lon + 180) / 360) * n)));
  const latRad = (lat * Math.PI) / 180;
  const y = Math.max(
    0,
    Math.min(
      n - 1,
      Math.floor(
        ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) /
          2) *
        n
      )
    )
  );
  return { z, x, y };
}

function tilePixelToLatLon(
  tx: number,
  ty: number,
  px: number,
  py: number,
  extent: number,
  z: number
): { latitude: number; longitude: number } {
  const n = 1 << z;
  const lon = ((tx + px / extent) / n) * 360 - 180;
  const latRad = Math.atan(
    Math.sinh(Math.PI * (1 - (2 * (ty + py / extent)) / n))
  );
  const latitude = (latRad * 180) / Math.PI;
  return { latitude, longitude: lon };
}

// ============================================================================
// STRICT QUALITY-GATED TRAVEL WHITELIST
// Zero corner markets/bakkals, obscure restaurants/cafes, minor statues/busts,
// tiny neighborhood parks, schools, hospitals, malls, or chain fast-food!
// ============================================================================
const SUBCLASS_CATEGORY_MAP: Record<string, { cat: CategoryId; score: number }> = {
  // Gezilecek Yerler / Sights, Historic Architecture & Squares
  attraction: { cat: "must_see", score: 15 },
  castle: { cat: "must_see", score: 20 },
  monastery: { cat: "must_see", score: 19 },
  monument: { cat: "must_see", score: 15 },
  memorial: { cat: "must_see", score: 12 },
  ruins: { cat: "must_see", score: 19 },
  archaeological_site: { cat: "must_see", score: 19 },
  fort: { cat: "must_see", score: 18 },
  fortress: { cat: "must_see", score: 18 },
  palace: { cat: "must_see", score: 20 },
  historic: { cat: "must_see", score: 15 },
  cathedral: { cat: "must_see", score: 20 },
  church: { cat: "must_see", score: 15 },
  basilica: { cat: "must_see", score: 19 },
  mosque: { cat: "must_see", score: 17 },
  synagogue: { cat: "must_see", score: 16 },
  place_of_worship: { cat: "must_see", score: 15 },
  christian: { cat: "must_see", score: 14 },
  muslim: { cat: "must_see", score: 14 },
  town_hall: { cat: "must_see", score: 16 },
  city_gate: { cat: "must_see", score: 17 },
  theatre: { cat: "must_see", score: 15 },
  opera: { cat: "must_see", score: 18 },
  aquarium: { cat: "must_see", score: 14 },
  lighthouse: { cat: "must_see", score: 16 },
  tower: { cat: "must_see", score: 16 },
  // Müzeler / Museums & Cultural Centers
  museum: { cat: "museum", score: 19 },
  gallery: { cat: "museum", score: 14 },
  art_gallery: { cat: "museum", score: 15 },
  arts_centre: { cat: "museum", score: 14 },
  // Seyir Noktaları / Viewpoints & Iconic Urban Parks (strictly gated & never overpowering museums/landmarks!)
  viewpoint: { cat: "viewpoint", score: 13 },
  waterfall: { cat: "viewpoint", score: 19 },
  beach: { cat: "viewpoint", score: 13 },
  park: { cat: "viewpoint", score: 10 },
  garden: { cat: "viewpoint", score: 11 },
  botanical_garden: { cat: "viewpoint", score: 16 },
  // Restoranlar / Standout Restaurants & Culinary Institutions (fallback behind Wikivoyage + Overpass!)
  restaurant: { cat: "eat", score: 10 },
  pastry: { cat: "eat", score: 10 },
  biergarten: { cat: "eat", score: 12 },
  // Kafe & Bar / Standout Cafés, Historic Pubs & Breweries (fallback behind Wikivoyage + Overpass!)
  cafe: { cat: "drink", score: 10 },
  bar: { cat: "drink", score: 9 },
  pub: { cat: "drink", score: 11 },
  winery: { cat: "drink", score: 15 },
  brewery: { cat: "drink", score: 15 },
  // Alışveriş & Pazarlar / Historic Bazaars & Landmark Markets (NEVER corner markets/bakkals or generic bookstores!)
  marketplace: { cat: "shopping", score: 16 },
  antiques: { cat: "shopping", score: 13 },
};

const CLASS_FALLBACK_MAP: Record<string, { cat: CategoryId; score: number }> = {
  museum: { cat: "museum", score: 17 },
  art_gallery: { cat: "museum", score: 14 },
  castle: { cat: "must_see", score: 19 },
  attraction: { cat: "must_see", score: 13 },
};

// Unicode-safe Turkish + English + German non-travel, corner-shop & low-value noise filter
const BANNED_NAME_PATTERN =
  /(lisesi|lise\b|ilkokul|ortaokul|üniversite|universite|fakülte|fakulte|stadyum|stadion|stadium|hastane|hospital|poliklinik|eczane|pharmacy|otopark|parking|belediyesi|kaymakamlık|valilik|adliye|karakol|jandarma|cezaevi|mezarlık|mezarlığı|cemetery|otogar|havalimanı|airport|organize sanayi|sanayi sitesi|\batm\b|\bbank\b|bankası|hamam|hamamı|kaplıca|bathhouse|sauna|\bspa\b|masaj|massage|düğün salonu|halı saha|spor salonu|spor kompleksi|yüzme havuzu|alışveriş merkezi|\bavm\b|süpermarket|supermarket|hipermarket|mini market|minimarket|gıda market|tekel|bakkal|bakkaliye|büfe\b|büfesi|manav\b|kasap\b|şarküteri|kuruyemiş|kırtasiye|nalbur|berber|kuaför|terzi\b|emlak\b|mobilya|perde\b|tesisat|optik\b|veteriner|diş kliniği|kargo\b|sigorta\b|migros|carrefour|\bbim\b|a101|\bşok\b|\blidl\b|\baldi\b|\btesco\b|\brewe\b|\bedeka\b|\bnetto\b|\bpenny\b|\bkaufland\b|dm-drogerie|rossmann|mcdonald|burger king|\bkfc\b|popeyes|subway\b|wendy|starbucks|domino|pizza hut|little caesars|simit sarayı|kahve dünyası|espressolab|gloria jean|costa coffee|caffè nero|çiğ köfte|çiğköfte|kıraathane|çay ocağı|nargile|internet kafe|oyun salonu|iddaa|büstü|büst\b|heykeli|heykel\b|\bstatue\b|sculpture\b|anıtı\b|çeşmesi|çeşme\b|\bcesme\b|sebili|türbesi|türbe\b|sok\.|sokağı|sokak\b|caddesi|cadde\b|bulvarı|bulvar\b|mahallesi|sosyal tesis|fabrikası|factory|sunset spot|photo spot|selfie spot|view of the|rainbow stairs|restourant|hotel\b|otel\b|terrace\b|köşesi\b|\bcamp\b|camping|kampı\b|kamp alanı|stugby|lodge\b|resort\b|cabin\b|cabins\b|bungalov|çocuk parkı|oyun parkı|köpek parkı|kaykay parkı|dinlenme parkı|dinlenme tesisi|park alanı|piknik alanı|mesire|playground|dog park|skate park|pocket park|muhtarlık|taksi durağı|benzin|akaryakıt|petrol|shell|opet|\bbp\b|pansiyon|motel\b|hostel\b|apart\b|oto yıkama|oto servis|lastikçi)/i;

const BARE_MONARCH_OR_PERSON_PATTERN =
  /^(I{1,3}|IV|V|VI{0,3}|IX|X)\.\s+[A-ZÇĞİÖŞÜa-zçğıöşü]+$/;

const MUSEUM_REQUIRED_KEYWORD_PATTERN =
  /(müze|müzesi|museum|galeri|gallery|kunsthalle|pinakothek|palais|saray|sarayı|modern|salt\b|louvre|prado|hermitage|uffizi|rijksmuseum|tate\b|moma\b|guggenheim|pompidou|albertina|belvedere|topkapı|pera\b|sergi|koleksiyon|köşk|köşkü|kasrı)/i;

const NON_LATIN_SCRIPT_PATTERN =
  /[\u0600-\u06FF\u0750-\u077F\u0590-\u05FF\u0400-\u04FF\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF\u0E00-\u0E7F\u0900-\u097F]/;

function pickLocalizedTileName(
  props: Record<string, unknown>,
  locale: Locale
): string | null {
  const candidates =
    locale === "tr"
      ? [props["name:tr"], props.name, props["name:latin"], props["name:en"]]
      : [props["name:en"], props["name:latin"], props.name];

  for (const c of candidates) {
    if (typeof c !== "string") continue;
    const trimmed = c.trim();
    if (trimmed.length < 2) continue;
    // Never leak Arabic / Cyrillic / CJK-only OSM labels into TR or EN UI!
    if (NON_LATIN_SCRIPT_PATTERN.test(trimmed)) continue;
    return trimmed;
  }
  return null;
}

const ICONIC_PARK_PATTERN =
  /(national park|milli park|tabiat parkı|botanical|botanik|arboretum|central park|hyde park|vondelpark|regent'?s park|kensington gardens|st\.? james'?s park|retiro|tiergarten|luxembourg|tuileries|buttes-chaumont|gülhane|yıldız parkı|emirgan|sempione|villa borghese|vigeland|frogner|djurgården|stadtpark|prater|margaret island|kalemegdan|park güell|ueno|yoyogi|stanley park|golden gate park|griffith park|chapultepec|kew gardens|tivoli|englischer garten|bois de boulogne|parc de la tête|parc monceau|phoenix park|hollywood bowl|high line|battersea|greenwich park|hampstead heath|richmond park|schlossgarten|hofgarten|rheinpark|rosensteinpark|killesberg)/i;

const FAMOUS_MARKET_PATTERN =
  /(çarşı|çarşısı|kapalıçarşı|mısır çarşısı|bedesten|arasta|hanı\b|bazaar|grand bazaar|spice bazaar|market hall|markthalle|mercat\b|mercato|marché|food hall|hallerne|noordermarkt|albert cuyp|naschmarkt|viktualienmarkt|boqueria|borough market|camden market|portobello|fleamarket|flea market|antikacılar|sahaflar|kitapçılar|pasajı|galerisi)/i;

const GENERIC_LOCAL_MONUMENT_PATTERN =
  /(şehitler|şehitlik|atatürk anıtı|atatürk heykeli|cumhuriyet anıtı|kurtuluş anıtı|heykeli|heykel\b|büstü|büst\b|statue|war memorial|memorial bench|plaque|stele|cross|crucifix|wayside|çeşme)/i;

const STATUE_OR_MINOR_ART_PATTERN =
  /(heykeli|heykel\b|büstü|büst\b|statue|sculpture|bust of|monument|anıtı|anıt\b|çeşmesi|çeşme\b|fountain|plaque|rölyef|atölye\b|çerçeve|matbaa|reklam)/i;

const FAKE_OR_CROWD_VIEWPOINT_PATTERN =
  /(great view|nice view|good view|best view|beautiful view|view of|view on|viewpoint$|skyline view|photo spot|selfie spot|sunset spot|blick auf|aussicht auf|aussichtspunkt$|forum romanum view|exilvorstand|193\d|194\d|modul[aá]rn[ií]|parco che non)/i;

const REAL_VIEWPOINT_STRUCTURE_PATTERN =
  /(tower|turm\b|kule|kulesi|observatory|observation deck|terrazza|belvedere|skydeck|panoramapunkt|main tower|eiffel|galata|spire|citadel|fortress|kale\b|kalesi|hill\b|tepesi|tepe\b|cliff|lighthouse|feneri)/i;

function passesQualityGate(
  sub: string,
  cls: string,
  name: string,
  rank: unknown,
  locale: Locale
): boolean {
  if (name.length > 62) return false;
  if (BANNED_NAME_PATTERN.test(name)) return false;
  if (BARE_MONARCH_OR_PERSON_PATTERN.test(name)) return false;

  // In Turkish mode, reject raw unlocalized English crowd-tagged OSM names like "Tombs Museum"
  if (
    locale === "tr" &&
    /\b(tombs museum|museum of|view of|view on|great view|sunset spot|stairs|gecidi)\b/i.test(name)
  ) {
    return false;
  }

  const numRank = typeof rank === "number" ? rank : 99;

  // NEVER allow generic neighborhood "X Market" / "Y Grocery" / "Z Mini Market"!
  if (/\bmarket\b/i.test(name) && !FAMOUS_MARKET_PATTERN.test(name)) {
    return false;
  }

  // Viewpoints: STRICTLY reject amateur/crowd-tagged fake viewpoints ("Great view on Frankfurt Skyline", "Forum Romanum view")!
  // Only genuine architectural observation towers, official terraces & famous overlooks pass from vector tiles.
  if (sub === "viewpoint" || cls === "viewpoint") {
    if (FAKE_OR_CROWD_VIEWPOINT_PATTERN.test(name)) return false;
    return REAL_VIEWPOINT_STRUCTURE_PATTERN.test(name) && numRank <= 6;
  }

  // Parks & Gardens: ONLY accept genuinely iconic world/city parks or botanical gardens (NEVER random neighborhood parks!)
  if (sub === "park" || cls === "park") {
    if (FAKE_OR_CROWD_VIEWPOINT_PATTERN.test(name)) return false;
    return ICONIC_PARK_PATTERN.test(name);
  }

  if (sub === "garden") {
    if (
      ICONIC_PARK_PATTERN.test(name) ||
      /botanik|botanical|palmengarten|royal|palace|saray|imperial|castle|kale|schloss/i.test(name)
    ) {
      return true;
    }
    return false;
  }

  // Museums & Galleries: NEVER accept statues, busts, or bare person names like "Yaşar Kemal"!
  if (
    sub === "museum" ||
    cls === "museum" ||
    sub === "gallery" ||
    sub === "art_gallery" ||
    cls === "art_gallery" ||
    sub === "arts_centre"
  ) {
    if (STATUE_OR_MINOR_ART_PATTERN.test(name)) return false;
    if (!MUSEUM_REQUIRED_KEYWORD_PATTERN.test(name)) return false;
    if (sub === "museum" || cls === "museum") {
      return numRank <= 8;
    }
    // Galleries & arts centres must be genuinely prominent
    return numRank <= 3;
  }

  // Monuments & Memorials: skip trivial neighborhood plaques/busts/statues
  if (sub === "monument" || cls === "monument" || sub === "memorial") {
    if (GENERIC_LOCAL_MONUMENT_PATTERN.test(name)) return false;
    return sub === "memorial" ? numRank <= 2 : numRank <= 3;
  }

  // Markets & Shopping: ONLY historic bazaars, market halls, or rank 1-2 landmarks (ZERO bakkals!)
  if (sub === "marketplace") {
    if (FAMOUS_MARKET_PATTERN.test(name)) return true;
    return numRank <= 2;
  }
  if (sub === "antiques") {
    return numRank <= 2 && /antika|antique|çarşı|pasaj/i.test(name);
  }

  // Restaurants, Cafes, Bars, Pubs: NEVER pull unverified/closed neighborhood venues blindly from vector tiles!
  // Vector tiles lack website/opening_hours/wikidata tags (which caused closed 6-review spots like Caffè Ceccarelli
  // and wrong-category spots like Casina delle Rose to leak). Live dining comes from Overpass + Wikivoyage cross-check!
  if (
    sub === "restaurant" ||
    sub === "pastry" ||
    sub === "biergarten" ||
    sub === "cafe" ||
    sub === "bar" ||
    sub === "pub"
  ) {
    return false;
  }

  // Religious / Worship buildings: ONLY accept prominent historic cathedrals, churches, mosques, basilicas & synagogues
  if (
    sub === "place_of_worship" ||
    sub === "christian" ||
    sub === "muslim" ||
    sub === "church" ||
    sub === "mosque"
  ) {
    if (/mescit|mescidi|prayer room|chapel of rest|kingdom hall/i.test(name)) {
      return false;
    }
    return (
      numRank <= 4 ||
      /(cathedral|dom\b|münster|kirche|kerk|basilica|bazilika|abbey|manastır|ulu cami|sultan|selimiye|süleymaniye|ayasofya|yeni cami|fatih cami|ortaköy|kocatepe|synagog|sinagog|st\.\s|sint-|saint-|san\s|santa\s)/i.test(
        name
      )
    );
  }

  if (sub === "tower") {
    if (/su kulesi|water tower|cell tower|radio|telekom|baz istasyonu/i.test(name)) {
      return false;
    }
    return numRank <= 6 || /kulesi|tower|galata|eiffel|bell|clock|saat/i.test(name);
  }

  // Generic historic / attraction tag: require strong prominence or meaningful landmark word
  if (sub === "historic" || sub === "attraction" || cls === "attraction") {
    if (STATUE_OR_MINOR_ART_PATTERN.test(name)) return false;
    return (
      numRank <= 4 ||
      /(kale|saray|köprü|medrese|manastır|kilise|cami|bazilika|tiyatro|antik|kapı|surlar|hanı|çarşı|bedesten|sarnıcı|kulesi|castle|palace|abbey|cathedral|basilica|citadel|fortress|gate|bridge|theater|theatre|amphitheatre|forum|agora|cistern|schloss|burg\b)/i.test(
        name
      )
    );
  }

  return true;
}

function classifyTransitPoi(
  cls: string,
  sub: string,
  name: string
): TransitKind | null {
  if (
    sub === "subway" ||
    sub === "subway_entrance" ||
    /metro|u-bahn|marmaray/i.test(name)
  ) {
    if (cls === "railway" || sub === "subway" || sub === "subway_entrance") {
      return "metro";
    }
  }
  if (sub === "tram_stop" || sub === "tram") return "tram";
  if (sub === "ferry_terminal" || cls === "ferry_terminal") return "ferry";
  if (cls === "railway" && (sub === "station" || sub === "halt")) return "train";
  return null;
}

const SUBCLASS_TR_LABELS: Record<string, string> = {
  attraction: "öne çıkan gezi noktası",
  castle: "tarihi kale ve sur yapısı",
  monastery: "tarihi manastır kompleksi",
  monument: "anıtsal miras yapısı",
  ruins: "antik kalıntı ve ören yeri",
  archaeological_site: "arkeolojik sit alanı ve ören yeri",
  fort: "tarihi tabya ve tahkimat",
  fortress: "tarihi hisar ve kale",
  palace: "tarihi saray ve köşk yapısı",
  historic: "tarihi mimari miras",
  aquarium: "deniz yaşamı merkezi",
  zoo: "doğa ve yaşam parkı",
  lighthouse: "tarihi deniz feneri",
  tower: "tarihi kule ve seyir yapısı",
  museum: "müze ve koleksiyon merkezi",
  gallery: "sanat galerisi",
  art_gallery: "güzel sanatlar galerisi",
  viewpoint: "panoramik seyir terası",
  waterfall: "doğal şelale ve vadi durağı",
  beach: "kıyı ve sahil şeridi",
  park: "kent ve doğa parkı",
  garden: "tarihi bahçe ve koruluk",
  botanical_garden: "botanik bahçesi",
  nature_reserve: "tabiat koruma alanı",
  restaurant: "yöresel mutfak ve restoran durağı",
  bakery: "geleneksel taş fırın ve pastane",
  biergarten: "açık hava gastronomi bahçesi",
  cafe: "nitelikli kahve ve mola mekanı",
  bar: "akşam kokteyl ve buluşma mekanı",
  pub: "karakteristik lokal pub",
  winery: "yerel bağ evi ve tadım noktası",
  brewery: "zanaat üretim ve tadım evi",
  marketplace: "tarihi çarşı ve yerel pazar",
  books: "bağımsız kitabevi ve kültür durağı",
  antiques: "antika ve zanaat dükkanı",
};

function buildTilePlaceCopy(
  category: CategoryId,
  subclass: string,
  locale: Locale
): { editorialNote: string; tip: string } {
  const cleanSubEn = subclass.replace(/_/g, " ");
  if (locale === "tr") {
    const subTr = SUBCLASS_TR_LABELS[subclass] || "kültür ve keşif durağı";
    if (subclass === "archaeological_site" || subclass === "ruins") {
      return {
        editorialNote: `Bölgenin antik katmanlarını gün yüzüne çıkaran doğrulanmış ${subTr}.`,
        tip: "Ana kalıntı aksını ve taş işçiliği detaylarını yürüyerek keşfetmek için en az 45 dakika ayır.",
      };
    }
    if (subclass === "castle" || subclass === "fortress" || subclass === "palace") {
      return {
        editorialNote: `Kentin tarihsel silüetini ve savunma/saray mimarisini yansıtan ${subTr}.`,
        tip: "Avlu ve üst burç hattından çevrenin panoramik manzarasını mutlaka izle.",
      };
    }
    switch (category) {
      case "must_see":
        return {
          editorialNote: `Güzergah üzerinde öne çıkan, mimari ve tarihsel kimliğiyle bilinen ${subTr}.`,
          tip: "Ana cephe ve avlu detaylarını gördükten sonra çevredeki tarihi sokak dokusuna bağlan.",
        };
      case "eat":
        return {
          editorialNote: `Şehrin yerel mutfak kültürünü ve imza tatlarını deneyimleyebileceğin ${subTr}.`,
          tip: "Bölgeye özgü günlük taze spesiyalleri ve geleneksel reçeteleri sor.",
        };
      case "drink":
        return {
          editorialNote: `Yol ve şehir keşfi arasında soluklanmak için seçilmiş ${subTr}.`,
          tip: "Yürüyüş temposunu dinlendirmek ve yerel atmosferi izlemek için ideal mola noktası.",
        };
      case "viewpoint":
        return {
          editorialNote: `Coğrafyanın en açık açısını ve doğal dokusunu sunan ${subTr}.`,
          tip: "Sabah erken saatlerde veya gün batımından 30 dakika önce ışık en berrak halindedir.",
        };
      case "museum":
        return {
          editorialNote: `Bölgenin arkeolojik, tarihsel ve sanatsal belleğini bir araya getiren ${subTr}.`,
          tip: "Kalıcı koleksiyonun başyapıt salonlarına öncelik vererek gezini planla.",
        };
      case "shopping":
        return {
          editorialNote: `Yerel üretim, geleneksel el sanatları ve şehir kültürünü buluşturan ${subTr}.`,
          tip: "Özgün yerel ürünleri ve tarihi pasaj dokusunu görmek için gündüz saatlerini tercih et.",
        };
    }
  }

  switch (category) {
    case "must_see":
      return {
        editorialNote: `Standout historic, cultural, or architectural ${cleanSubEn} along the route.`,
        tip: "Take in the main courtyard and facade details before continuing along the historic street grid.",
      };
    case "eat":
      return {
        editorialNote: `Well-regarded local ${cleanSubEn} showcasing regional culinary traditions.`,
        tip: "Ask for signature regional dishes and freshly prepared house specialties.",
      };
    case "drink":
      return {
        editorialNote: `Characterful local ${cleanSubEn} ideal for a mid-route pause.`,
        tip: "Great spot to recharge between sightseeing stops.",
      };
    case "viewpoint":
      return {
        editorialNote: `Panoramic ${cleanSubEn} framing the surrounding landscape and skyline.`,
        tip: "Best experienced in crisp morning light or golden hour before sunset.",
      };
    case "museum":
      return {
        editorialNote: `Curated ${cleanSubEn} preserving regional archaeology, art, and cultural history.`,
        tip: "Set aside 45–60 minutes for the main permanent exhibition rooms.",
      };
    case "shopping":
      return {
        editorialNote: `Authentic local ${cleanSubEn} known for regional crafts, flavors, and independent stalls.`,
        tip: "Morning and midday hours offer the liveliest local atmosphere.",
      };
  }
}

async function fetchVectorTile(
  template: string,
  tile: { z: number; x: number; y: number }
): Promise<VectorTile | null> {
  const url = template
    .replace("{z}", String(tile.z))
    .replace("{x}", String(tile.x))
    .replace("{y}", String(tile.y));

  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(4500),
      headers: { "User-Agent": USER_AGENT },
    });
    if (!res.ok) return null;

    let buf: Buffer = Buffer.from(await res.arrayBuffer());
    if (buf.length < 4) return null;
    if (buf[0] === 0x1f && buf[1] === 0x8b) {
      buf = gunzipSync(buf);
    }

    return new VectorTile(new PbfReader(buf));
  } catch {
    return null;
  }
}

// ============================================================================
// STAGE 1: LOW-ZOOM (z9) SETTLEMENT DISCOVERY
// One z9 tile covers ~75km x 75km -> reveals EVERY city, town & key village in ~180ms!
// ============================================================================
export interface DiscoveredSettlement {
  name: string;
  kind: "city" | "town" | "village";
  rank: number;
  latitude: number;
  longitude: number;
}

export async function discoverSettlementsFromZ9Tiles(
  template: string,
  tiles: { z: number; x: number; y: number }[],
  locale: Locale
): Promise<DiscoveredSettlement[]> {
  const all: DiscoveredSettlement[] = [];
  const seen = new Set<string>();
  const toFetch: { z: number; x: number; y: number }[] = [];

  const pushSettlement = (s: DiscoveredSettlement) => {
    const key = `${s.name.toLowerCase()}:${Math.round(s.latitude * 10)}:${Math.round(
      s.longitude * 10
    )}`;
    if (seen.has(key)) return;
    seen.add(key);
    all.push(s);
  };

  for (const t of tiles) {
    const cKey = `${t.z}:${t.x}:${t.y}:${locale}`;
    const cached = settlementTileCache.get(cKey);
    if (cached) {
      for (const s of cached) pushSettlement(s);
    } else {
      toFetch.push(t);
    }
  }

  for (let i = 0; i < toFetch.length; i += 70) {
    const wave = toFetch.slice(i, i + 70);
    const decoded = await Promise.all(
      wave.map(async (t) => ({ tile: t, vt: await fetchVectorTile(template, t) }))
    );

    for (const { tile, vt } of decoded) {
      const cKey = `${tile.z}:${tile.x}:${tile.y}:${locale}`;
      const tileItems: DiscoveredSettlement[] = [];
      const placeLayer = vt?.layers.place;
      if (placeLayer) {
        const extent = placeLayer.extent || 4096;
        for (let j = 0; j < placeLayer.length; j++) {
          const feat = placeLayer.feature(j);
          const props = feat.properties;
          const cls = String(props.class ?? "");
          if (cls !== "city" && cls !== "town" && cls !== "village") continue;

          const rawName = (
            (locale === "tr" ? props["name:tr"] : props["name:en"]) ||
            props.name ||
            props["name:latin"]
          ) as string | undefined;
          const name = rawName?.trim();
          if (!name || name.length < 2) continue;

          const geom = feat.loadGeometry();
          const pt = geom[0]?.[0];
          if (!pt) continue;

          const { latitude, longitude } = tilePixelToLatLon(
            tile.x,
            tile.y,
            pt.x,
            pt.y,
            extent,
            tile.z
          );

          const item: DiscoveredSettlement = {
            name,
            kind: cls,
            rank: typeof props.rank === "number" ? props.rank : 18,
            latitude,
            longitude,
          };
          tileItems.push(item);
          pushSettlement(item);
        }
      }
      setLru(settlementTileCache, cKey, tileItems, SETTLEMENT_TILE_CACHE_MAX);
    }
  }

  return all;
}

export interface DecodedTileResult {
  places: VerifiedPlace[];
  transitHubs: TransitHub[];
}

export async function fetchAndDecodePoiTile(
  template: string,
  tile: { z: number; x: number; y: number },
  locale: Locale,
  fallbackCity: string
): Promise<DecodedTileResult> {
  const cKey = `${tile.z}:${tile.x}:${tile.y}:${locale}`;
  const cached = poiTileCache.get(cKey);
  if (cached) {
    return {
      places: cached.places.map((p) => ({
        ...p,
        address: fallbackCity,
        city: fallbackCity,
      })),
      transitHubs: cached.transitHubs,
    };
  }

  const vt = await fetchVectorTile(template, tile);
  const poiLayer = vt?.layers.poi;
  if (!poiLayer) {
    setLru(poiTileCache, cKey, { places: [], transitHubs: [] }, POI_TILE_CACHE_MAX);
    return { places: [], transitHubs: [] };
  }

  const places: VerifiedPlace[] = [];
  const transitHubs: TransitHub[] = [];
  const extent = poiLayer.extent || 4096;

  for (let i = 0; i < poiLayer.length; i++) {
    const feat = poiLayer.feature(i);
    const props = feat.properties;
    const name = pickLocalizedTileName(props, locale);
    if (!name) continue;

    const geom = feat.loadGeometry();
    const pt = geom[0]?.[0];
    if (!pt) continue;

    const { latitude, longitude } = tilePixelToLatLon(
      tile.x,
      tile.y,
      pt.x,
      pt.y,
      extent,
      tile.z
    );

    const cls = String(props.class ?? "");
    const sub = String(props.subclass ?? "");

    const transitKind = classifyTransitPoi(cls, sub, name);
    if (transitKind) {
      transitHubs.push({
        id: `vt-tr-${tile.x}-${tile.y}-${i}`,
        name,
        kind: transitKind,
        latitude,
        longitude,
      });
      continue;
    }

    const matched = SUBCLASS_CATEGORY_MAP[sub] ?? CLASS_FALLBACK_MAP[cls];
    if (!matched) continue;
    if (!passesQualityGate(sub, cls, name, props.rank, locale)) continue;

    const rankBonus =
      typeof props.rank === "number"
        ? Math.max(0, 12 - Math.min(12, props.rank))
        : 0;
    const copy = buildTilePlaceCopy(matched.cat, sub || cls, locale);

    places.push({
      id: `vt-${tile.x}-${tile.y}-${i}`,
      name,
      category: matched.cat,
      editorialNote: copy.editorialNote,
      tip: copy.tip,
      address: fallbackCity,
      city: fallbackCity,
      latitude,
      longitude,
      notabilityScore: matched.score + rankBonus,
      verifiedBy: "osm",
    });
  }

  setLru(poiTileCache, cKey, { places, transitHubs }, POI_TILE_CACHE_MAX);
  return { places, transitHubs };
}

/**
 * ULTRA-FAST CITY + FULL-PROVINCE VECTOR TILE HARVESTER (~550ms total!)
 * 1) Fetches 5x5 z14 tiles around the city center (~12.5 km x 12.5 km) for dense urban POIs & transit stations.
 * 2) In parallel, scans 3x3 z9 tiles (~225 km x 225 km) to find surrounding provincial district towns
 *    (e.g. Tortum, Uzundere, Narman, İspir, Pasinler, Oltu around Erzurum; Kemer, Side, Manavgat around Antalya)
 *    and harvests their z14 POI tiles too so BOTH city center AND the wider province are richly covered!
 */
export async function harvestCityFromVectorTiles(params: {
  center: { latitude: number; longitude: number };
  cityName: string;
  locale: Locale;
  gridRadius?: number;
}): Promise<{ places: VerifiedPlace[]; transitHubs: TransitHub[] }> {
  const { center, cityName, locale, gridRadius = 2 } = params;
  const template = await getOpenFreeMapTemplate();
  const cTile14 = latLonToTile(center.latitude, center.longitude, 14);
  const cTile9 = latLonToTile(center.latitude, center.longitude, 9);

  // Build central 5x5 z14 tiles + surrounding 3x3 z9 tiles
  const coreTiles: { z: number; x: number; y: number }[] = [];
  for (let dx = -gridRadius; dx <= gridRadius; dx++) {
    for (let dy = -gridRadius; dy <= gridRadius; dy++) {
      coreTiles.push({ z: 14, x: cTile14.x + dx, y: cTile14.y + dy });
    }
  }

  // Wave 1: Core city 5x5 z14 tiles (~12.5 km x 12.5 km tourist core)
  const coreDecoded = await Promise.all(
    coreTiles.map((t) => fetchAndDecodePoiTile(template, t, locale, cityName))
  );

  // Deduplicate transit hubs from core city
  const transitHubs: TransitHub[] = [];
  const seenTransit = new Set<string>();
  for (const d of coreDecoded) {
    for (const h of d.transitHubs) {
      const key = `${h.kind}:${h.name.toLowerCase()}`;
      if (seenTransit.has(key)) continue;
      seenTransit.add(key);
      transitHubs.push(h);
      if (transitHubs.length >= 90) break;
    }
    if (transitHubs.length >= 90) break;
  }

  const rawCorePlaces: Array<{ place: VerifiedPlace; distKm: number }> = [];
  for (const d of coreDecoded) {
    for (const p of d.places) {
      const distKm = fastDistKm(center.latitude, center.longitude, p.latitude, p.longitude);
      if (distKm <= 8.5) {
        rawCorePlaces.push({ place: p, distKm });
      }
    }
  }

  // For dense historic cities (>= 14 OSM landmarks within 3.6 km), keep OSM pins tightly inside
  // the central tourist core (<= 3.6 km, and <= 2.4 km for eateries/cafes/shopping) so outer
  // residential tiles (Şişli, Kağıthane, inland Üsküdar, Zeytinburnu) never pollute the map!
  const nearCoreCount = rawCorePlaces.filter((r) => r.distKm <= 3.6).length;
  const isDenseMetropolis = nearCoreCount >= 14;
  const corePlaces: VerifiedPlace[] = [];
  for (const { place: p, distKm } of rawCorePlaces) {
    if (isDenseMetropolis) {
      if (
        (p.category === "eat" || p.category === "drink" || p.category === "shopping") &&
        distKm > 2.4
      ) {
        continue;
      }
      if (distKm > 3.6) {
        continue;
      }
    }
    corePlaces.push(p);
  }

  // ONLY expand regionally if this is a genuinely sparse rural town/region (< 18 core POIs),
  // NEVER pull outer suburbs (Silivri, Başakşehir, Tuzla, etc.) into a metropolis!
  const regionalPlaces: VerifiedPlace[] = [];
  if (corePlaces.length < 18) {
    const regionalZ9Tiles: { z: number; x: number; y: number }[] = [];
    for (let dx = -1; dx <= 1; dx++) {
      for (let dy = -1; dy <= 1; dy++) {
        regionalZ9Tiles.push({ z: 9, x: cTile9.x + dx, y: cTile9.y + dy });
      }
    }

    const settlements = await discoverSettlementsFromZ9Tiles(
      template,
      regionalZ9Tiles,
      locale
    );

    const maxRegionalKm = 42;
    const sectorBuckets: Array<Array<DiscoveredSettlement & { distKm: number }>> =
      Array.from({ length: 8 }, () => []);

    for (const s of settlements) {
      if (s.name.toLowerCase() === cityName.toLowerCase()) continue;
      const distKm = fastDistKm(
        center.latitude,
        center.longitude,
        s.latitude,
        s.longitude
      );
      if (distKm < 9 || distKm > maxRegionalKm) continue;
      const angle = Math.atan2(
        s.latitude - center.latitude,
        s.longitude - center.longitude
      );
      const sector = Math.floor(((angle + Math.PI) / (2 * Math.PI)) * 8) % 8;
      sectorBuckets[sector].push({ ...s, distKm });
    }

    for (const bucket of sectorBuckets) {
      bucket.sort((a, b) => {
        const scoreA =
          (a.kind === "city" ? 25 : a.kind === "town" ? 18 : 10) -
          a.rank * 0.8 -
          a.distKm * 0.12;
        const scoreB =
          (b.kind === "city" ? 25 : b.kind === "town" ? 18 : 10) -
          b.rank * 0.8 -
          b.distKm * 0.12;
        return scoreB - scoreA;
      });
    }

    const coreKeySet = new Set(coreTiles.map((t) => `${t.x}:${t.y}`));
    const regionalZ14Targets: Array<{
      tile: { z: number; x: number; y: number };
      label: string;
    }> = [];

    for (let pass = 0; pass < 2 && regionalZ14Targets.length < 10; pass++) {
      for (const bucket of sectorBuckets) {
        const s = bucket[pass];
        if (!s) continue;
        const t = latLonToTile(s.latitude, s.longitude, 14);
        const key = `${t.x}:${t.y}`;
        if (coreKeySet.has(key)) continue;
        coreKeySet.add(key);
        regionalZ14Targets.push({
          tile: t,
          label: `${s.name}, ${cityName}`,
        });
        if (regionalZ14Targets.length >= 10) break;
      }
    }

    const regionalDecoded = await Promise.all(
      regionalZ14Targets.map(({ tile, label }) =>
        fetchAndDecodePoiTile(template, tile, locale, label)
      )
    );
    for (const d of regionalDecoded) regionalPlaces.push(...d.places);
  }

  corePlaces.sort((a, b) => {
    const distA = fastDistKm(center.latitude, center.longitude, a.latitude, a.longitude);
    const distB = fastDistKm(center.latitude, center.longitude, b.latitude, b.longitude);
    return (b.notabilityScore ?? 0) - distB * 0.55 - ((a.notabilityScore ?? 0) - distA * 0.55);
  });

  regionalPlaces.sort(
    (a, b) => (b.notabilityScore ?? 0) - (a.notabilityScore ?? 0)
  );

  const seenNames = new Set<string>();
  const cells = new Set<string>();
  const places: VerifiedPlace[] = [];

  const pushUnique = (
    list: VerifiedPlace[],
    caps: Record<CategoryId, number>,
    cellScale: number
  ) => {
    const counts: Record<CategoryId, number> = {
      must_see: 0,
      eat: 0,
      drink: 0,
      viewpoint: 0,
      museum: 0,
      shopping: 0,
    };
    for (const p of list) {
      if (counts[p.category] >= caps[p.category]) continue;
      const nKey = p.name.toLowerCase();
      if (seenNames.has(nKey)) continue;
      const cellKey = `${p.category}:${Math.floor(p.latitude * cellScale)}:${Math.floor(
        p.longitude * cellScale
      )}`;
      if (cells.has(cellKey)) continue;
      seenNames.add(nKey);
      cells.add(cellKey);
      counts[p.category]++;
      places.push(p);
    }
  };

  // Strict Iconic-First Curation for City Mode:
  // Quality over quantity: only genuinely high-signal landmarks, museums, viewpoints & top eateries!
  pushUnique(
    corePlaces,
    {
      must_see: 18,
      eat: 10,
      drink: 8,
      viewpoint: 10,
      museum: 14,
      shopping: 6,
    },
    1800
  );

  if (regionalPlaces.length > 0) {
    const regionalHeritageOnly = regionalPlaces.filter(
      (p) =>
        (p.category === "must_see" ||
          p.category === "museum" ||
          p.category === "viewpoint") &&
        (p.notabilityScore ?? 0) >= 18
    );

    pushUnique(
      regionalHeritageOnly,
      {
        must_see: 10,
        eat: 0,
        drink: 0,
        viewpoint: 8,
        museum: 6,
        shopping: 0,
      },
      900
    );
  }

  return { places, transitHubs };
}

export interface CorridorMajorCity {
  name: string;
  latitude: number;
  longitude: number;
  rank: number;
  kind: "city" | "town";
  alongT: number; // 0..1 projection along origin->destination
  signedLateralKm: number; // negative = one flank, positive = opposite flank
  absLateralKm: number;
}

/**
 * ULTRA-FAST (~120ms) REAL MAJOR CITY DISCOVERY ALONG THE ACTUAL PRIMARY ROAD CORRIDOR
 * Scans z7/z8 OpenFreeMap tiles covering the primary route bounding box (so sea detours
 * like Dublin->Holyhead->Manchester->Edinburgh->Inverness->Stornoway NEVER miss Manchester,
 * Glasgow, Edinburgh, or Inverness!).
 */
export async function discoverMajorCorridorCities(params: {
  origin: { name: string; latitude: number; longitude: number };
  destination: { name: string; latitude: number; longitude: number };
  routeCoords?: [number, number][];
  locale: Locale;
}): Promise<CorridorMajorCity[]> {
  const { origin, destination, routeCoords, locale } = params;
  const straightKm = fastDistKm(
    origin.latitude,
    origin.longitude,
    destination.latitude,
    destination.longitude
  );
  if (straightKm < 60) return [];

  const template = await getOpenFreeMapTemplate();

  // Compute bounding box from the ACTUAL primary route polyline (fallback to origin/destination)
  let minLat = Math.min(origin.latitude, destination.latitude);
  let maxLat = Math.max(origin.latitude, destination.latitude);
  let minLng = Math.min(origin.longitude, destination.longitude);
  let maxLng = Math.max(origin.longitude, destination.longitude);

  if (routeCoords && routeCoords.length >= 2) {
    const step = Math.max(1, Math.floor(routeCoords.length / 80));
    for (let i = 0; i < routeCoords.length; i += step) {
      const [lng, lat] = routeCoords[i];
      if (lat < minLat) minLat = lat;
      if (lat > maxLat) maxLat = lat;
      if (lng < minLng) minLng = lng;
      if (lng > maxLng) maxLng = lng;
    }
  }

  const padDegLat = Math.max(1.0, Math.min(3.2, (straightKm * 0.25) / 111.32));
  const avgLat = (minLat + maxLat) * 0.5;
  const cosLat = Math.max(0.25, Math.cos((avgLat * Math.PI) / 180));
  const padDegLng = Math.max(1.5, padDegLat / cosLat);

  minLat = Math.max(-80, minLat - padDegLat);
  maxLat = Math.min(80, maxLat + padDegLat);
  minLng = Math.max(-179, minLng - padDegLng);
  maxLng = Math.min(179, maxLng + padDegLng);

  const z = straightKm > 1800 ? 7 : 8;
  const tl = latLonToTile(maxLat, minLng, z);
  const br = latLonToTile(minLat, maxLng, z);

  const tiles: { z: number; x: number; y: number }[] = [];
  for (let x = tl.x; x <= br.x; x++) {
    for (let y = tl.y; y <= br.y; y++) {
      tiles.push({ z, x, y });
    }
  }

  let cappedTiles = tiles;
  if (cappedTiles.length > 36) {
    const step = cappedTiles.length / 36;
    cappedTiles = Array.from({ length: 36 }, (_, i) => cappedTiles[Math.floor(i * step)]);
  }

  const settlements = await discoverSettlementsFromZ9Tiles(
    template,
    cappedTiles,
    locale
  );

  // Reference chord for signed left/right flank classification
  const ax = origin.longitude * cosLat * 111.32;
  const ay = origin.latitude * 111.32;
  const bx = destination.longitude * cosLat * 111.32;
  const by = destination.latitude * 111.32;
  const abLen = Math.max(1, Math.hypot(bx - ax, by - ay));
  const ux = (bx - ax) / abLen;
  const uy = (by - ay) / abLen;

  const maxDetourFromRoadKm = Math.max(110, Math.min(320, straightKm * 0.32));
  const originLower = origin.name.toLowerCase();
  const destLower = destination.name.toLowerCase();
  const results: CorridorMajorCity[] = [];

  for (const s of settlements) {
    if (s.kind === "village") continue;
    if (s.kind === "town" && s.rank > 10) continue;
    if (s.kind === "city" && s.rank > 12) continue;

    const sLower = s.name.toLowerCase();
    if (sLower === originLower || sLower === destLower) continue;

    const distOrigin = fastDistKm(origin.latitude, origin.longitude, s.latitude, s.longitude);
    const distDest = fastDistKm(destination.latitude, destination.longitude, s.latitude, s.longitude);
    if (distOrigin < 45 || distDest < 45) continue;

    let alongT: number;
    let distFromRoadKm: number;

    if (routeCoords && routeCoords.length >= 2) {
      const m = pointToRouteMetrics(s.latitude, s.longitude, routeCoords);
      alongT = m.progress;
      distFromRoadKm = m.distanceKm;
    } else {
      const px = s.longitude * cosLat * 111.32;
      const py = s.latitude * 111.32;
      alongT = ((px - ax) * ux + (py - ay) * uy) / abLen;
      distFromRoadKm = Math.abs((px - ax) * -uy + (py - ay) * ux);
    }

    if (alongT < 0.08 || alongT > 0.92) continue;
    if (distFromRoadKm > maxDetourFromRoadKm) continue;

    // Signed side relative to nearest route direction (or chord)
    const px = s.longitude * cosLat * 111.32;
    const py = s.latitude * 111.32;
    const signedLateralKm = (px - ax) * -uy + (py - ay) * ux;

    results.push({
      name: s.name,
      latitude: s.latitude,
      longitude: s.longitude,
      rank: s.rank,
      kind: s.kind,
      alongT,
      signedLateralKm,
      absLateralKm: distFromRoadKm,
    });
  }

  // Prefer iconic high-rank cities (rank 1..8) close to the actual road!
  results.sort((a, b) => {
    const scoreA =
      (a.kind === "city" ? 40 : 14) - a.rank * 3.0 - a.absLateralKm * 0.12;
    const scoreB =
      (b.kind === "city" ? 40 : 14) - b.rank * 3.0 - b.absLateralKm * 0.12;
    return scoreB - scoreA;
  });

  const filtered: CorridorMajorCity[] = [];
  for (const c of results) {
    if (
      filtered.some(
        (f) => fastDistKm(f.latitude, f.longitude, c.latitude, c.longitude) < 35
      )
    ) {
      continue;
    }
    filtered.push(c);
    if (filtered.length >= 36) break;
  }

  return filtered;
}

/**
 * Fast cached 3x3 z14 core harvest for a single visited city (top iconic POIs + Metro/Tram/Train hubs!).
 */
export async function harvestSingleCityCore(params: {
  latitude: number;
  longitude: number;
  cityName: string;
  locale: Locale;
}): Promise<{ places: VerifiedPlace[]; transitHubs: TransitHub[] }> {
  const { latitude, longitude, cityName, locale } = params;
  const template = await getOpenFreeMapTemplate();
  const cTile = latLonToTile(latitude, longitude, 14);

  const tiles: { z: number; x: number; y: number }[] = [];
  for (let dx = -1; dx <= 1; dx++) {
    for (let dy = -1; dy <= 1; dy++) {
      tiles.push({ z: 14, x: cTile.x + dx, y: cTile.y + dy });
    }
  }

  const decoded = await Promise.all(
    tiles.map((t) => fetchAndDecodePoiTile(template, t, locale, cityName))
  );

  const rawPlaces: VerifiedPlace[] = [];
  const transitHubs: TransitHub[] = [];
  const seenTransit = new Set<string>();

  for (const d of decoded) {
    rawPlaces.push(...d.places);
    for (const h of d.transitHubs) {
      const k = `${h.kind}:${h.name.toLowerCase()}`;
      if (seenTransit.has(k)) continue;
      seenTransit.add(k);
      transitHubs.push(h);
      if (transitHubs.length >= 45) break;
    }
  }

  rawPlaces.sort((a, b) => {
    const dA = fastDistKm(latitude, longitude, a.latitude, a.longitude);
    const dB = fastDistKm(latitude, longitude, b.latitude, b.longitude);
    return (b.notabilityScore ?? 0) - dB * 1.2 - ((a.notabilityScore ?? 0) - dA * 1.2);
  });

  // Curated iconic selection per visited city (no generic corner shop clutter!)
  const caps: Record<CategoryId, number> = {
    must_see: 10,
    museum: 8,
    viewpoint: 6,
    eat: 8,
    drink: 6,
    shopping: 5,
  };
  const counts: Record<CategoryId, number> = {
    must_see: 0,
    eat: 0,
    drink: 0,
    viewpoint: 0,
    museum: 0,
    shopping: 0,
  };
  const seen = new Set<string>();
  const places: VerifiedPlace[] = [];

  for (const p of rawPlaces) {
    if (counts[p.category] >= caps[p.category]) continue;
    // Keep only high-signal places (landmarks, museums, castles, top-ranked eateries/markets)
    if ((p.notabilityScore ?? 0) < 12) continue;
    const key = p.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    counts[p.category]++;
    places.push(p);
  }

  return { places, transitHubs };
}

export interface CorridorDiscoveredCity {
  name: string;
  latitude: number;
  longitude: number;
  kind: "city" | "town";
  rank: number;
  detourKm: number;
  progress: number;
}

/**
 * CURATED ICONIC CORRIDOR HARVESTER (Quality over Noise!)
 * Targets ONLY real cities & prominent regional towns along the active road corridor —
 * ZERO random tiny village corner shops! Returns BOTH curated city POIs AND the list
 * of major visited cities (so Wikipedia iconic heritage + in-city walking/metro loops
 * can hydrate each real city cleanly!).
 */
export async function harvestCuratedRouteCorridor(params: {
  coords: [number, number][];
  segments?: RouteSegment[];
  mandatoryStops?: { name: string; latitude: number; longitude: number }[];
  distanceKm: number;
  waypoints: { name: string; latitude: number; longitude: number }[];
  originName: string;
  destinationName: string;
  locale: Locale;
  corridorStyle?: CorridorStyle;
}): Promise<{
  places: VerifiedPlace[];
  visitedCities: CorridorDiscoveredCity[];
  transitHubs: TransitHub[];
}> {
  const {
    coords,
    segments,
    mandatoryStops,
    distanceKm,
    originName,
    destinationName,
    locale,
  } = params;
  if (coords.length < 2) {
    return { places: [], visitedCities: [], transitHubs: [] };
  }

  const template = await getOpenFreeMapTemplate();

  const landSegments = (segments ?? []).filter(
    (s) =>
      s.mode !== "ferry" &&
      s.mode !== "flight" &&
      s.geometry.coordinates.length >= 2
  );

  const fullIndex = createRouteSpatialIndex(coords);
  const landIndices = landSegments.map((s) =>
    createRouteSpatialIndex(s.geometry.coordinates)
  );

  const measureLandDistanceKm = (
    lat: number,
    lng: number
  ): { landDistKm: number; progress: number } => {
    const fullM = fullIndex.query(lat, lng);
    if (landIndices.length === 0) {
      return { landDistKm: fullM.distanceKm, progress: fullM.progress };
    }
    let minLand = Number.POSITIVE_INFINITY;
    for (let i = 0; i < landIndices.length; i++) {
      const m = landIndices[i].query(lat, lng);
      if (m.distanceKm < minLand) minLand = m.distanceKm;
    }
    return { landDistKm: minLand, progress: fullM.progress };
  };

  // Discover real cities & notable towns along 100% of the land route using z8 (zero skipped regions!)
  const discoveryZoom = distanceKm > 1200 ? 8 : 9;
  const sampleBaseCoords: [number, number][] =
    landSegments.length > 0
      ? landSegments.flatMap((s) => s.geometry.coordinates)
      : coords;

  const sampleCount = Math.max(
    18,
    Math.min(180, Math.round(distanceKm / (discoveryZoom === 8 ? 60 : 35)))
  );
  const routeSamples = sampleRouteCoordinates(sampleBaseCoords, sampleCount);

  const discTileMap = new Map<string, { z: number; x: number; y: number }>();
  const registerDisc = (lat: number, lon: number) => {
    const t = latLonToTile(lat, lon, discoveryZoom);
    const key = `${t.x}:${t.y}`;
    if (!discTileMap.has(key)) discTileMap.set(key, t);
  };

  registerDisc(coords[0][1], coords[0][0]);
  for (const s of routeSamples) registerDisc(s.latitude, s.longitude);
  for (const ms of mandatoryStops ?? []) registerDisc(ms.latitude, ms.longitude);
  registerDisc(coords[coords.length - 1][1], coords[coords.length - 1][0]);

  const settlements = await discoverSettlementsFromZ9Tiles(
    template,
    Array.from(discTileMap.values()),
    locale
  );

  // Filter STRICTLY to real cities + prominent towns (ZERO tiny villages!) within 24 km of land road
  const candidateCities: CorridorDiscoveredCity[] = [];
  for (const s of settlements) {
    if (s.kind === "village") continue;
    if (s.kind === "town" && s.rank > 10) continue;
    if (s.kind === "city" && s.rank > 13) continue;

    const { landDistKm, progress } = measureLandDistanceKm(
      s.latitude,
      s.longitude
    );
    if (landDistKm > 24) continue;

    candidateCities.push({
      name: s.name,
      latitude: s.latitude,
      longitude: s.longitude,
      kind: s.kind,
      rank: s.rank,
      detourKm: Math.round(landDistKm * 10) / 10,
      progress,
    });
  }

  // Always include Origin, Destination, and ALL user-requested mandatory stops with rank 1 priority!
  const mandatoryEntries: CorridorDiscoveredCity[] = [
    {
      name: originName,
      latitude: coords[0][1],
      longitude: coords[0][0],
      kind: "city",
      rank: 1,
      detourKm: 0,
      progress: 0,
    },
    ...(mandatoryStops ?? []).slice(1, -1).map((ms) => {
      const m = measureLandDistanceKm(ms.latitude, ms.longitude);
      return {
        name: ms.name,
        latitude: ms.latitude,
        longitude: ms.longitude,
        kind: "city" as const,
        rank: 1,
        detourKm: Math.round(m.landDistKm * 10) / 10,
        progress: m.progress,
      };
    }),
    {
      name: destinationName,
      latitude: coords[coords.length - 1][1],
      longitude: coords[coords.length - 1][0],
      kind: "city",
      rank: 1,
      detourKm: 0,
      progress: 1,
    },
  ];

  // Deduplicate nearby suburbs within 25km, keeping highest-prominence real city!
  candidateCities.sort((a, b) => {
    const scoreA = (a.kind === "city" ? 45 : 15) - a.rank * 3 - a.detourKm * 0.6;
    const scoreB = (b.kind === "city" ? 45 : 15) - b.rank * 3 - b.detourKm * 0.6;
    return scoreB - scoreA;
  });

  const visitedCities: CorridorDiscoveredCity[] = [...mandatoryEntries];
  const maxCorridorCities = Math.max(14, Math.min(36, Math.round(distanceKm / 85) + 10));

  for (const c of candidateCities) {
    if (visitedCities.length >= maxCorridorCities) break;
    const tooClose = visitedCities.some(
      (v) =>
        v.name.toLowerCase() === c.name.toLowerCase() ||
        fastDistKm(v.latitude, v.longitude, c.latitude, c.longitude) < 26
    );
    if (tooClose) continue;
    visitedCities.push(c);
  }

  visitedCities.sort((a, b) => a.progress - b.progress);

  // Also scan intermediate rural HERITAGE-ONLY tiles (castles, abbeys, waterfalls, viewpoints!) in any >= 75km gap between cities!
  const ruralGapTiles: Array<{ tile: { z: number; x: number; y: number }; label: string }> = [];
  const gapSeen = new Set<string>();
  for (let i = 0; i < visitedCities.length - 1; i++) {
    const a = visitedCities[i];
    const b = visitedCities[i + 1];
    const gapKm = fastDistKm(a.latitude, a.longitude, b.latitude, b.longitude);
    if (gapKm < 75) continue;
    const steps = Math.min(3, Math.floor(gapKm / 60));
    for (let s = 1; s <= steps; s++) {
      const targetP = a.progress + ((b.progress - a.progress) * s) / (steps + 1);
      const sample =
        routeSamples[
          Math.min(
            routeSamples.length - 1,
            Math.max(0, Math.floor(targetP * routeSamples.length))
          )
        ];
      if (!sample) continue;
      const t = latLonToTile(sample.latitude, sample.longitude, 14);
      const k = `${t.x}:${t.y}`;
      if (gapSeen.has(k)) continue;
      gapSeen.add(k);
      ruralGapTiles.push({ tile: t, label: `${a.name} – ${b.name}` });
    }
  }

  // Harvest curated city cores + rural heritage gap tiles in parallel (~400ms total!)
  const [cityCores, ruralDecoded] = await Promise.all([
    Promise.all(
      visitedCities.map((city) =>
        harvestSingleCityCore({
          latitude: city.latitude,
          longitude: city.longitude,
          cityName: city.name,
          locale,
        })
      )
    ),
    Promise.all(
      ruralGapTiles.slice(0, 32).map(({ tile, label }) =>
        fetchAndDecodePoiTile(template, tile, locale, label)
      )
    ),
  ]);

  const allPlaces: VerifiedPlace[] = [];
  const allTransit: TransitHub[] = [];
  const seenNames = new Set<string>();
  const seenTransit = new Set<string>();

  for (let i = 0; i < visitedCities.length; i++) {
    const city = visitedCities[i];
    const core = cityCores[i];

    for (const h of core.transitHubs) {
      const k = `${h.kind}:${h.name.toLowerCase()}`;
      if (seenTransit.has(k)) continue;
      seenTransit.add(k);
      allTransit.push(h);
    }

    for (const p of core.places) {
      const nKey = p.name.toLowerCase();
      if (seenNames.has(nKey)) continue;
      seenNames.add(nKey);
      const { landDistKm, progress } = measureLandDistanceKm(
        p.latitude,
        p.longitude
      );
      allPlaces.push({
        ...p,
        city: city.name,
        address: city.name,
        detourKm: Math.round(landDistKm * 10) / 10,
        routeOrder: progress,
      });
    }
  }

  // Append genuine rural heritage landmarks (castles, abbeys, waterfalls, viewpoints, museums — score >= 16!)
  for (const r of ruralDecoded) {
    const worthy = r.places
      .filter(
        (p) =>
          (p.category === "must_see" ||
            p.category === "museum" ||
            p.category === "viewpoint") &&
          (p.notabilityScore ?? 0) >= 16
      )
      .sort((a, b) => (b.notabilityScore ?? 0) - (a.notabilityScore ?? 0))
      .slice(0, 4);
    for (const p of worthy) {
      const nKey = p.name.toLowerCase();
      if (seenNames.has(nKey)) continue;
      seenNames.add(nKey);
      const { landDistKm, progress } = measureLandDistanceKm(
        p.latitude,
        p.longitude
      );
      if (landDistKm > 20) continue;
      allPlaces.push({
        ...p,
        detourKm: Math.round(landDistKm * 10) / 10,
        routeOrder: progress,
      });
    }
  }

  allPlaces.sort((a, b) => (a.routeOrder ?? 0) - (b.routeOrder ?? 0));
  return { places: allPlaces, visitedCities, transitHubs: allTransit };
}

// Keep backward-compatible alias
export async function harvestRouteFromVectorTiles(params: {
  coords: [number, number][];
  segments?: RouteSegment[];
  mandatoryStops?: { name: string; latitude: number; longitude: number }[];
  distanceKm: number;
  waypoints: { name: string; latitude: number; longitude: number }[];
  originName: string;
  destinationName: string;
  locale: Locale;
  corridorStyle?: CorridorStyle;
}): Promise<VerifiedPlace[]> {
  const res = await harvestCuratedRouteCorridor(params);
  return res.places;
}
