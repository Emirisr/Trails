import type { CategoryId, Locale, VerifiedPlace } from "@/types/travel";
import { fastDistKm } from "./geo";

const USER_AGENT = "TrailsTravelGuide/2.0 (https://github.com/Emirisr/trails)";
const WIKIVOYAGE_CACHE_TTL_MS = 60 * 60_000;
const WIKIVOYAGE_CACHE_MAX = 180;

const wikivoyageCache = new Map<
  string,
  { expiresAt: number; places: VerifiedPlace[] }
>();
const inflightWikivoyage = new Map<string, Promise<VerifiedPlace[]>>();

const WIKIVOYAGE_BANNED_PATTERN =
  /(airport|havalimanı|tour\b|tours\b|walking tour|bus tour|boat tour|bike rental|car rental|luggage|storage|laundry|hospital|clinic|pharmacy|police|embassy|consulate|university|college|school|station\b|bahnhof|hotel\b|hostel\b|motel\b|apart\b|guesthouse|camping|supermarket|grocery|mall\b|shopping center|shopping centre|ikea\b|government|ministry|building complex|office building|regjeringskvartalet|skatteetaten|tax office|courthouse|administrative|municipality|convention|congress|conference|exhibition|fuar\b|kongre\b|finlandia\s*(?:hall|talo|salonu)|mcdonald|burger king|\bkfc\b|subway\b|starbucks|domino|pizza hut|dunkin|five guys|vapiano|hard rock|tgi friday|egon\b|100 montaditos|unicafe|bastard burgers|classic pizza|peppes pizza|shoku burger|kebab\b|kebap haus|döner|fast food|takeaway|nightclub|strip club|casino|gambling|betting|escape room|cinema|movie theater|bowling|gym\b|fitness|sauna|spa\b|karaoke|discotheque|bar de copas|by night\b|caf[eé]\s+opera|\bel sol\b|\bxaloc\b|teatteri|on the rocks)/i;

const CONCERT_OR_THEATER_VENUE_PATTERN =
  /(theater|theatre|teater|teatret|teatteri|concert hall|konser|music venue|live music|scene\b|stage\b|jazzkeller|jazz club|nightclub|club\b|disco\b|discotheque|karaoke|lounge bar|sportsbar|sports bar|bar de copas|by night\b)/i;

const SKIP_SECTION_PATTERN =
  /(nightlife|nightclubs?|\bclubs?\b|discos?|discotheque|dance|karaoke|late\s*night|bars?\s*(?:&|and)\s*clubs?|\bbudget\b|\bcheap\b|fast\s*food|chains?|\bsleep\b|\bstay\b|\bconnect\b|\bcope\b|get\s*(?:in|around)|\brespect\b|stay\s*safe|go\s*next)/i;

const PRIORITY_DISTRICT_PATTERN =
  /(gamla\s*stan|södermalm|sodermalm|djurgården|djurgarden|norrmalm|östermalm|ostermalm|kungsholmen|centro|sol\b|austrias|letras|chueca|malasaña|malasana|retiro|la latina|salamanca|kamppi|kluuvi|punavuori|ull[ae]nlinna|eira|töölö|toolo|kallio|sentrum|grünerløkka|grunerlokka|aker\s*brygge|frogner|innenstadt|altstadt|sachsenhausen|sultanahmet|fatih|beyoğlu|beyoglu|galata|karaköy|karakoy|kadıköy|kadikoy|historic|old\s*town|old\s*city|central|city\s*cent(?:re|er)|downtown|inner\s*city|trastevere|monti|colosseo|vatican|marais|latin\s*quarter|montmartre|soho|westminster|shibuya|shinjuku|asakusa)/i;

const SKIP_SUBPAGE_PATTERN =
  /\/(talk|archive|sandbox|old|map|banner|districts?|get\s*in|get\s*around|understand|sleep|connect|cope|airport|suburbs|outer)/i;

const MUSEUM_KEYWORDS =
  /(?<![\p{L}\p{N}])(museum|müze|müzesi|gallery|galeri|galerie|kunsthalle|pinakothek|cabinet|kabinett|collection|sammlung|st[äa]del|liebieghaus|schirn|palais|louvre|prado|uffizi|rijksmuseum|tate|moma|guggenheim|pompidou|albertina|belvedere|hermitage|filmmuseum|architekturmuseum|weltkulturen|senckenberg)(?![\p{L}\p{N}])/iu;

const VIEWPOINT_KEYWORDS =
  /(?<![\p{L}\p{N}])(viewpoint|lookout|observatory|observation deck|skydeck|panoramapunkt|main tower|tv tower|television tower|fernsehturm|henninger turm|terrazza|belvedere|aussichtspunkt|vyhl[íi]dka|pet[řr][íi]n hill|palatine hill)(?![\p{L}\p{N}])/iu;

const PARK_KEYWORDS =
  /(?<![\p{L}\p{N}])(park|parkı|garten|garden|gardens|botanik|botanical|palmengarten|arboretum|meadow|wiesen)(?![\p{L}\p{N}])/iu;

const CAFE_DRINK_NAME_KEYWORDS =
  /(?<![\p{L}\p{N}])(kafe|caf[eé]|coffee|coffeehouse|kaffee|espresso|roaster|bar|pub|tavern|brewery|brauhaus|biergarten|tea room)(?![\p{L}\p{N}])/iu;

const SHOPPING_WORTHY_KEYWORDS =
  /(market|markthalle|bazaar|çarşı|pazar|arcade|passage|galerie|bookshop|bookstore|antique|vintage|vinyl|craft|artisan|chocolate|baklava|spice|souvenir|concept store|department store|zeil|kleinmarkthalle)/i;

interface RawWvListing {
  type: "see" | "buy" | "eat" | "drink";
  name: string;
  alt: string;
  address: string;
  lat: number;
  lon: number;
  url: string;
  content: string;
  wikidata: string;
  wikipedia: string;
  image: string;
  hours: string;
  pageTitle: string;
  sectionTier: "default" | "mid" | "splurge" | "cafe_trad";
}

function stripWikiMarkup(raw: string): string {
  return raw
    .replace(/\[\[(?:[^|\]]*\|)?([^\]]+)\]\]/g, "$1")
    .replace(/\[https?:\/\/[^\s\]]+\s+([^\]]+)\]/g, "$1")
    .replace(/\[https?:\/\/[^\s\]]+\]/g, "")
    .replace(/'''?/g, "")
    .replace(/\{\{[^}]*\}\}/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function extractListingField(body: string, field: string): string {
  // Strip nested templates (e.g. {{station|Skansen|city=Stockholm}}, {{SEK|250}}) and replace
  // piped wikilinks [[Target|Label]] -> Label first so inner pipe characters `|` NEVER truncate fields!
  let flat = body;
  for (let depth = 0; depth < 3; depth++) {
    const next = flat.replace(/\{\{[^{}]*\}\}/g, " ");
    if (next === flat) break;
    flat = next;
  }
  flat = flat.replace(/\[\[(?:[^|\]]*\|)?([^\]]+)\]\]/g, "$1");
  const re = new RegExp(`(?:^|\\|)\\s*${field}\\s*=\\s*([^|}]*)`, "i");
  const match = flat.match(re);
  return match ? stripWikiMarkup(match[1]) : "";
}

function cleanListingAddress(raw: string): string {
  return raw
    .replace(/\([^)]*(?:\bT\b|T\+|U-Bahn|S-Bahn|Metro|Tram|Bus|Station|Exit|near\b|next to)[^)]*\)/gi, "")
    .replace(/\s*\([^)]*\)\s*$/g, "")
    .replace(/,\s*,+/g, ",")
    .replace(/\s+/g, " ")
    .replace(/^,\s*|,\s*$/g, "")
    .trim();
}

function findBalancedTemplateEnd(text: string, openBraceIdx: number): number {
  let depth = 0;
  let i = openBraceIdx;
  while (i < text.length - 1) {
    if (text[i] === "{" && text[i + 1] === "{") {
      depth++;
      i += 2;
      continue;
    }
    if (text[i] === "}" && text[i + 1] === "}") {
      depth--;
      i += 2;
      if (depth === 0) return i;
      continue;
    }
    i++;
  }
  return -1;
}

function parseWikivoyageListings(
  wikitext: string,
  pageTitle: string
): RawWvListing[] {
  // Linear brace-balanced scan tracking wiki headings (==Section==, ===Subsection===) alongside listings.
  // Brace balancing handles nested templates like {{station|...}} or {{SEK|...}} without truncating content
  // (previously caused Skansen, ABBA The Museum & Fotografiska to lose their descriptions and scores!).
  const startRegex =
    /^(={2,4})\s*([^=\n]+?)\s*\1\s*$|\{\{(see|buy|eat|drink)\s*\|/gim;
  const out: RawWvListing[] = [];
  let currentH2 = "";
  let currentH3 = "";
  let match: RegExpExecArray | null;

  while ((match = startRegex.exec(wikitext)) !== null) {
    if (match[1]) {
      const level = match[1].length;
      const heading = stripWikiMarkup(match[2]).trim();
      if (level === 2) {
        currentH2 = heading;
        currentH3 = "";
      } else {
        currentH3 = heading;
      }
      continue;
    }

    const type = match[3].toLowerCase() as RawWvListing["type"];
    const endIdx = findBalancedTemplateEnd(wikitext, match.index);
    if (endIdx === -1) continue;
    const body = wikitext.slice(match.index + match[0].length, endIdx - 2);
    startRegex.lastIndex = endIdx;

    // Drop listings living inside Nightlife / Clubs / Discos / Karaoke / Budget / Fast food / Sleep sections!
    const sectionContext = `${currentH2} ${currentH3}`;
    if ((type === "eat" || type === "drink") && SKIP_SECTION_PATTERN.test(sectionContext)) {
      continue;
    }
    if (/\b(sleep|connect|cope|get in|get around)\b/i.test(currentH2)) {
      continue;
    }

    const rawName = extractListingField(body, "name");
    if (!rawName || rawName.length < 2 || rawName.length > 68) continue;
    // Split messy dual-venue Wikivoyage titles (e.g. "Café Opera and Operakällaren" -> "Operakällaren")
    // so Google Maps queries a single real venue even when live OSM is unavailable!
    let name = rawName;
    if ((type === "eat" || type === "drink") && /\s+and\s+[A-ZÇĞİÖŞÜ]/.test(rawName)) {
      const halves = rawName.split(/\s+and\s+/);
      if (halves.length === 2 && halves[0].length >= 4 && halves[1].length >= 4) {
        name = /nightclub|club|opera\b/i.test(halves[0]) ? halves[1].trim() : halves[0].trim();
      }
    }

    const latStr = extractListingField(body, "lat");
    const lonStr = extractListingField(body, "long");
    const lat = Number.parseFloat(latStr);
    const lon = Number.parseFloat(lonStr);
    if (
      !Number.isFinite(lat) ||
      !Number.isFinite(lon) ||
      Math.abs(lat) > 90 ||
      Math.abs(lon) > 180
    ) {
      continue;
    }

    let sectionTier: RawWvListing["sectionTier"] = "default";
    if (/splurge|fine dining|upscale/i.test(currentH3)) {
      sectionTier = "splurge";
    } else if (/mid[\s-]?range/i.test(currentH3)) {
      sectionTier = "mid";
    } else if (/caf[eé]|coffee|tea|bakery|pastry|traditional|tapas|historic|markets?/i.test(currentH3)) {
      sectionTier = "cafe_trad";
    }

    out.push({
      type,
      name,
      alt: extractListingField(body, "alt"),
      address: cleanListingAddress(extractListingField(body, "address")),
      lat,
      lon,
      url: extractListingField(body, "url"),
      content: extractListingField(body, "content"),
      wikidata: extractListingField(body, "wikidata"),
      wikipedia: extractListingField(body, "wikipedia"),
      image: extractListingField(body, "image"),
      hours: extractListingField(body, "hours"),
      pageTitle,
      sectionTier,
    });
  }

  return out;
}

function extractDistrictSubpageTitles(
  mainWikitext: string,
  canonicalTitle: string
): string[] {
  const escaped = canonicalTitle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`\\[\\[(${escaped}\\/[^\\]|#]+)`, "gi");
  const found = new Map<string, string>();
  let m: RegExpExecArray | null;

  while ((m = re.exec(mainWikitext)) !== null) {
    const subTitle = m[1].replace(/_/g, " ").trim();
    if (!subTitle || SKIP_SUBPAGE_PATTERN.test(subTitle)) continue;
    // Skip deeply nested sub-subpages (>1 slash)
    if ((subTitle.match(/\//g) ?? []).length > 1) continue;
    const key = subTitle.toLowerCase();
    if (!found.has(key)) found.set(key, subTitle);
  }

  // Prioritize central & iconic tourist districts (Södermalm, Djurgården, Gamla Stan, Centro, Sol, Kamppi...)
  // so alphabetical truncation NEVER drops Fotografiska, Skansen, or Madrid's historic heart!
  return [...found.values()]
    .sort((a, b) => {
      const aPri = PRIORITY_DISTRICT_PATTERN.test(a) ? 1 : 0;
      const bPri = PRIORITY_DISTRICT_PATTERN.test(b) ? 1 : 0;
      return bPri - aPri;
    })
    .slice(0, 14);
}

function classifyWikivoyageListing(item: RawWvListing): CategoryId | null {
  const combined = `${item.name} ${item.alt} ${item.content}`;
  if (WIKIVOYAGE_BANNED_PATTERN.test(item.name)) return null;
  if (
    /\b(government|ministry|office building|administrative complex|tax office|convention center|convention centre|congress center|congress hall|exhibition center|exhibition hall|concert and congress)\b/i.test(
      item.content
    ) &&
    !/\b(museum|palace|cathedral|castle|monument)\b/i.test(item.name)
  ) {
    return null;
  }

  if (item.type === "eat") {
    if (CONCERT_OR_THEATER_VENUE_PATTERN.test(item.name)) return null;
    if (
      /\b(fast[\s-]?food chain|student cafeteria|lunch chain|university cafeteria|nightclub|disco\b|karaoke)\b/i.test(
        item.content
      )
    ) {
      return null;
    }
    if (
      CAFE_DRINK_NAME_KEYWORDS.test(item.name) &&
      !/\b(restaurant|trattoria|osteria|bistro|grill|steak|kitchen|lokanta|mutfak|pizzeria|sushi|brasserie)\b/i.test(
        item.name
      )
    ) {
      return "drink";
    }
    return "eat";
  }

  if (item.type === "drink") {
    if (CONCERT_OR_THEATER_VENUE_PATTERN.test(item.name)) return null;
    if (
      /\b(concert venue|concert hall|live music venue|music club|nightclub|night\s*club|dance floor|disco\b|discotheque|karaoke|clubbing|\bdj\b|strip club)\b/i.test(
        item.content
      )
    ) {
      return null;
    }
    return "drink";
  }

  if (item.type === "buy") {
    if (!SHOPPING_WORTHY_KEYWORDS.test(combined)) return null;
    return "shopping";
  }

  // type === "see" — ALWAYS check museums BEFORE viewpoints (including `item.alt` such as
  // Fotografiska -> "The Swedish Museum of Photography" and open-air museums like Skansen!)
  if (
    MUSEUM_KEYWORDS.test(`${item.name} ${item.alt}`) ||
    /\b(art museum|open[\s-]?air museum|private museum|photography museum|history museum|science museum|national museum|museum of|müzesi|exhibition|exhibits|collection of)\b/i.test(
      item.content
    )
  ) {
    return "museum";
  }
  if (VIEWPOINT_KEYWORDS.test(item.name) || PARK_KEYWORDS.test(item.name)) {
    return "viewpoint";
  }
  return "must_see";
}

function buildWikivoyageCopy(
  item: RawWvListing,
  category: CategoryId,
  cityName: string,
  locale: Locale
): { editorialNote: string; tip: string } {
  if (locale === "en" && item.content.length >= 18) {
    const clipped =
      item.content.length <= 210
        ? item.content
        : `${item.content.slice(0, 200).replace(/\s+\S*$/, "")}…`;
    const note = /[.!?…]$/.test(clipped) ? clipped : `${clipped}.`;
    return {
      editorialNote: note,
      tip:
        category === "eat"
          ? "Traveler-recommended local dining institution worth reserving or visiting off-peak."
          : category === "drink"
          ? "Well-loved local café or tavern recommended by travelers."
          : "Curated traveler highlight in the city core.",
    };
  }

  if (locale === "tr") {
    switch (category) {
      case "eat":
        return {
          editorialNote: `${cityName} gezgin rehberlerinde öne çıkan, yerel mutfak ve atmosferiyle bilinen seçkin restoran durağı.`,
          tip: "Yoğun akşam saatlerinde yer bulmak için erken gitmek veya yerel imza tabaklarını sormak iyi fikir.",
        };
      case "drink":
        return {
          editorialNote: `${cityName} merkezinde yerel müdavimlerin ve gezginlerin önerdiği karakteristik kafe veya içecek durağı.`,
          tip: "Gezi temposu arasında kahve veya yerel içecek molası için ideal merkez durağı.",
        };
      case "museum":
        return {
          editorialNote: `${cityName} kültür ve sanat sahnesinin önde gelen, gezginlerce önerilen müze ve galeri durağı.`,
          tip: "Kalıcı koleksiyon salonlarını rahat gezmek için en az 60 dakika ayır.",
        };
      case "viewpoint":
        return {
          editorialNote: `${cityName} silüetini ve şehir dokusunu öne çıkaran doğrulanmış seyir veya kent bahçesi durağı.`,
          tip: "Gün ışığında veya gün batımından 30 dakika önce ziyaret etmek en net manzarayı verir.",
        };
      case "shopping":
        return {
          editorialNote: `${cityName} yerel tatlarını, zanaat ürünlerini ve çarşı kültürünü yansıtan seçkin pazar durağı.`,
          tip: "Tezgahların en canlı olduğu sabah ve öğle saatlerinde uğramak en keyifli deneyimi sunar.",
        };
      default:
        return {
          editorialNote: `${cityName} gezisinde mutlaka görülmesi önerilen, gezgin rehberleriyle doğrulanmış ikonik nokta.`,
          tip: "Çevresindeki tarihi sokak dokusuyla birlikte gündüz yürüyüşüne bağla.",
        };
    }
  }

  return {
    editorialNote: `Traveler-curated ${category.replace("_", " ")} highlight in ${cityName}.`,
    tip: "Worth including in a central walking itinerary.",
  };
}

function normalizeCityTitleForWikivoyage(cityName: string): string {
  const clean = cityName.split(",")[0].trim();
  const aliasMap: Record<string, string> = {
    "frankfurt am main": "Frankfurt",
    "münchen": "Munich",
    "münih": "Munich",
    "köln": "Cologne",
    "wien": "Vienna",
    "viyana": "Vienna",
    "praha": "Prague",
    "prag": "Prague",
    "roma": "Rome",
    "firenze": "Florence",
    "floransa": "Florence",
    "venezia": "Venice",
    "venedik": "Venice",
    "milano": "Milan",
    "napoli": "Naples",
    "lisboa": "Lisbon",
    "lizbon": "Lisbon",
    "athina": "Athens",
    "atina": "Athens",
    "istanbul": "Istanbul",
    "i̇stanbul": "Istanbul",
    "bruxelles": "Brussels",
    "brüksel": "Brussels",
    "københavn": "Copenhagen",
    "kopenhag": "Copenhagen",
    "göteborg": "Gothenburg",
    "budapeşte": "Budapest",
    "varşova": "Warsaw",
    "bükreş": "Bucharest",
    "londra": "London",
    "moskova": "Moscow",
    "zürih": "Zurich",
    "cenevre": "Geneva",
  };
  const lower = clean.toLowerCase();
  return aliasMap[lower] ?? clean;
}

/**
 * Fetches 100% free, zero-key Wikivoyage traveler-curated listings (See / Eat / Drink / Buy)
 * for a city and its central districts in at most 2 fast parallel Wikimedia API calls (~500-900ms).
 * Distance-gated strictly around `center` so namesake districts (e.g. Frankfurt/Oder) NEVER leak in!
 */
export async function fetchWikivoyageCityPlaces(params: {
  cityName: string;
  center: { latitude: number; longitude: number };
  locale: Locale;
  maxRadiusKm?: number;
}): Promise<VerifiedPlace[]> {
  const { cityName, center, locale, maxRadiusKm = 5.5 } = params;
  const wvTitle = normalizeCityTitleForWikivoyage(cityName);
  const cacheKey = `${wvTitle.toLowerCase()}::${center.latitude.toFixed(2)}:${center.longitude.toFixed(2)}::${locale}`;

  const cached = wikivoyageCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.places;
  }

  const existing = inflightWikivoyage.get(cacheKey);
  if (existing) return existing;

  const task = (async (): Promise<VerifiedPlace[]> => {
    try {
      // Step 1: Fetch main city page first to extract its true district links ([[City/District]]),
      // avoiding alphabetical prefixsearch truncation that previously dropped Stockholm/Södermalm & Djurgården!
      const mainUrl = new URL("https://en.wikivoyage.org/w/api.php");
      mainUrl.searchParams.set("action", "query");
      mainUrl.searchParams.set("titles", wvTitle);
      mainUrl.searchParams.set("prop", "revisions");
      mainUrl.searchParams.set("rvprop", "content");
      mainUrl.searchParams.set("rvslots", "main");
      mainUrl.searchParams.set("redirects", "1");
      mainUrl.searchParams.set("format", "json");

      const fetchOne = async (url: string) => {
        const res = await fetch(url, {
          signal: AbortSignal.timeout(3500),
          headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
          cache: "no-store",
        });
        if (!res.ok) return [];
        const json = (await res.json()) as {
          query?: {
            pages?: Record<
              string,
              {
                title?: string;
                revisions?: Array<{ slots?: { main?: { "*"?: string } } }>;
              }
            >;
          };
        };
        return Object.values(json.query?.pages ?? []);
      };

      const mainPages = await fetchOne(mainUrl.toString()).catch(() => []);
      const mainPage = mainPages[0];
      const mainCanonicalTitle = mainPage?.title?.trim() || wvTitle;
      const mainText = mainPage?.revisions?.[0]?.slots?.main?.["*"] ?? "";

      const linkedDistricts = mainText
        ? extractDistrictSubpageTitles(mainText, mainCanonicalTitle)
        : [];

      let subPages: Awaited<ReturnType<typeof fetchOne>> = [];
      if (linkedDistricts.length > 0) {
        // Batch-fetch all prioritized central districts in 1 single Wikimedia API request!
        const batchUrl = new URL("https://en.wikivoyage.org/w/api.php");
        batchUrl.searchParams.set("action", "query");
        batchUrl.searchParams.set("titles", linkedDistricts.join("|"));
        batchUrl.searchParams.set("prop", "revisions");
        batchUrl.searchParams.set("rvprop", "content");
        batchUrl.searchParams.set("rvslots", "main");
        batchUrl.searchParams.set("redirects", "1");
        batchUrl.searchParams.set("format", "json");
        subPages = await fetchOne(batchUrl.toString()).catch(() => []);
      } else {
        // Fallback for smaller cities without explicit [[City/District]] wikilinks
        const subUrl = new URL("https://en.wikivoyage.org/w/api.php");
        subUrl.searchParams.set("action", "query");
        subUrl.searchParams.set("generator", "prefixsearch");
        subUrl.searchParams.set("gpssearch", `${mainCanonicalTitle}/`);
        subUrl.searchParams.set("gpslimit", "10");
        subUrl.searchParams.set("prop", "revisions");
        subUrl.searchParams.set("rvprop", "content");
        subUrl.searchParams.set("rvslots", "main");
        subUrl.searchParams.set("redirects", "1");
        subUrl.searchParams.set("format", "json");
        subPages = await fetchOne(subUrl.toString()).catch(() => []);
      }

      const allPages = [...mainPages, ...subPages];
      const rawListings: RawWvListing[] = [];
      const seenPageTitles = new Set<string>();

      for (const page of allPages) {
        const title = page.title ?? "";
        if (!title || seenPageTitles.has(title)) continue;
        seenPageTitles.add(title);
        const text = page.revisions?.[0]?.slots?.main?.["*"];
        if (!text) continue;
        rawListings.push(...parseWikivoyageListings(text, title));
      }

      const places: VerifiedPlace[] = [];
      const seenNames = new Set<string>();

      for (const item of rawListings) {
        // Strict geographic check prevents namesake leakage (e.g., Frankfurt/Oder vs Frankfurt am Main!)
        const distKm = fastDistKm(
          center.latitude,
          center.longitude,
          item.lat,
          item.lon
        );
        if (distKm > maxRadiusKm) continue;

        const category = classifyWikivoyageListing(item);
        if (!category) continue;

        const normKey = item.name
          .toLowerCase()
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .replace(/\s+/g, " ")
          .trim();
        if (seenNames.has(normKey)) continue;
        seenNames.add(normKey);

        // Traveler-curated differentiated score: rewards Wikivoyage's built-in encyclopedic authority tags
        // (`wikipedia=`, `wikidata=`, `image=`) + historic/acclaimed copy so blockbuster icons like
        // Fotografiska, Skansen, and ABBA The Museum cleanly outrank niche 20-review museums!
        const hasRichCopy =
          item.content.length >= 130 ? 4 : item.content.length >= 60 ? 2 : item.content.length >= 20 ? 1 : 0;
        const hasUrl = item.url ? 2 : 0;
        const wikidataBonus = /^Q\d+$/i.test(item.wikidata) ? 6 : 0;
        const wikipediaBonus = item.wikipedia.length >= 2 ? 8 : 0;
        const featuredImageBonus = item.image.length >= 4 ? 3 : 0;
        const hoursBonus = item.hours.length >= 6 ? 1 : 0;
        const coreProximityBonus = distKm <= 1.4 ? 3 : distKm <= 2.6 ? 1 : 0;
        const tierBonus =
          item.sectionTier === "splurge" || item.sectionTier === "cafe_trad"
            ? 3
            : item.sectionTier === "mid"
            ? 2
            : 0;
        const heritageInstitutionBonus =
          /\b(historic|oldest|since 1[6-9]\d\d|founded in 1[6-9]\d\d|michelin|traditional|institution|classic|famous|iconic|renowned|legendary|landmark|must[\s-]?see|world'?s (?:first|oldest|largest)|major museum|popular attraction|open[\s-]?air museum|photography museum|contemporary photography)\b/i.test(
            `${item.alt} ${item.content}`
          )
            ? 5
            : 0;
        const isPark = PARK_KEYWORDS.test(item.name);
        const baseScore =
          category === "eat" || category === "drink"
            ? 27
            : category === "museum"
            ? 28
            : category === "viewpoint"
            ? isPark
              ? 18
              : 27
            : category === "shopping"
            ? 26
            : 26;

        const copy = buildWikivoyageCopy(item, category, cityName, locale);

        places.push({
          id: `wv-${normKey.replace(/[^a-z0-9]+/g, "-").slice(0, 40)}-${Math.round(item.lat * 1000)}`,
          name: item.name,
          category,
          editorialNote: copy.editorialNote,
          tip: copy.tip,
          address: item.address || cityName,
          city: cityName,
          latitude: item.lat,
          longitude: item.lon,
          notabilityScore:
            baseScore +
            hasRichCopy +
            hasUrl +
            wikidataBonus +
            wikipediaBonus +
            featuredImageBonus +
            hoursBonus +
            coreProximityBonus +
            tierBonus +
            heritageInstitutionBonus,
          verifiedBy: "wikivoyage",
        });
      }

      places.sort((a, b) => (b.notabilityScore ?? 0) - (a.notabilityScore ?? 0));

      if (wikivoyageCache.size >= WIKIVOYAGE_CACHE_MAX) {
        const oldest = wikivoyageCache.keys().next().value;
        if (oldest !== undefined) wikivoyageCache.delete(oldest);
      }
      wikivoyageCache.set(cacheKey, {
        expiresAt: Date.now() + WIKIVOYAGE_CACHE_TTL_MS,
        places,
      });

      return places;
    } catch {
      return [];
    }
  })();

  inflightWikivoyage.set(cacheKey, task);
  try {
    return await task;
  } finally {
    inflightWikivoyage.delete(cacheKey);
  }
}
