import {
  CATEGORIES,
  type CategoryId,
  type CityTransportMode,
  type CorridorStyle,
  type Locale,
  type RouteOption,
  type RouteStageRole,
  type SegmentMode,
  type TrailDays,
  type TrailPace,
  type TransitKind,
} from "@/types/travel";

export interface UiDictionary {
  appName: string;
  searchPlaceholder: string;
  searchAction: string;
  clearSearch: string;
  emptyStateTitle: string;
  emptyStateBody: string;
  allCategories: string;
  modeDestination: string;
  modeRoute: string;
  detourLabel: string;
  onRoute: string;
  detourValue: (km: number) => string;
  distanceLabel: string;
  durationLabel: string;
  corridorLabel: string;
  routesHeading: string;
  alternativesCountBadge: (count: number) => string;
  routeLabels: Record<RouteOption["labelKey"], string>;
  corridorStyleHeading: string;
  corridorStyleLabels: Record<CorridorStyle, string>;
  corridorStyleHints: Record<CorridorStyle, string>;
  corridorStyleDescriptions: Record<CorridorStyle, string>;
  stageRoleLabels: Record<RouteStageRole, string>;
  cityLoopsHeading: string;
  fullRouteLabel: string;
  focusStageMapLabel: string;
  intercityTransitionLabel: string;
  visitDurationBadge: (minutes: number) => string;
  cityTourStatsLabel: (stops: number, km: number, walkMin: number) => string;
  freeExploreLabel: string;
  routeBuilderLabel: string;
  daysLabel: Record<TrailDays, string>;
  paceLabel: Record<TrailPace, string>;
  topicsLabel: string;
  allTopicsLabel: string;
  dayPrefix: (day: number) => string;
  cityTransportLabels: Record<CityTransportMode, string>;
  segmentModeLabels: Record<SegmentMode, string>;
  transitKindLabels: Record<TransitKind, string>;
  transitToggleLabel: string;
  legsToggleOpen: string;
  legsToggleClose: string;
  boardLabel: string;
  alightLabel: string;
  walkAlternativeNote: (walkMin: number, passedCount: number) => string;
  openInMaps: string;
  recenterMap: string;
  toggleThemeLight: string;
  toggleThemeDark: string;
  emptyCategory: string;
  errorGeneric: string;
  errorTooShort: string;
  drawerExpand: string;
  drawerCollapse: string;
  hoursShort: string;
  minutesShort: string;
  stopsLabel: string;
  loadMore: (remaining: number) => string;
  resizeSidebarLabel: string;
}

export const DICTIONARY: Record<Locale, UiDictionary> = {
  tr: {
    appName: "Trails",
    searchPlaceholder: "Şehir, bölge veya rota ara...",
    searchAction: "Ara",
    clearSearch: "Temizle",
    emptyStateTitle: "Nereyi keşfetmek istersin?",
    emptyStateBody:
      "Tek bir şehir, bölge veya tireyle ayrılmış çoklu bir rota yaz. Harita üzerinde yürüyüş, toplu taşıma, araç ve tren seçeneklerini karşılaştırarak keşfet.",
    allCategories: "Tümü",
    modeDestination: "Şehir",
    modeRoute: "Rota",
    detourLabel: "Sapma",
    onRoute: "Rota üzerinde",
    detourValue: (km) => `+${km.toFixed(1)} km`,
    distanceLabel: "Mesafe",
    durationLabel: "Süre",
    corridorLabel: "Güzergah",
    routesHeading: "Alternatif Rotalar",
    alternativesCountBadge: (count) => `${count} alternatif`,
    routeLabels: {
      primary: "En Kısa Direkt Hat",
      west: "Batı / Kuzey Koridoru",
      east: "Doğu / Güney Koridoru",
      scenic: "Kıvrımlı Keşif Hattı",
      alternative: "Alternatif Güzergah",
      ordered: "Yazdığın Sıra ile Hat",
      optimized: "En Tasarruflu Sıra",
      train: "Tren Hattı",
      hybrid: "Araba + Tren",
      flight: "Direkt Uçuş",
    },
    corridorStyleHeading: "Rota & Rehber Modu",
    corridorStyleLabels: {
      direct: "1. Direkt",
      detailed: "2. Detaylı",
      wander: "3. Geze Tozma",
    },
    corridorStyleHints: {
      direct: "En kısa & hızlı özet",
      detailed: "Şehirler & ünlü yerler",
      wander: "Kıvrımlı tam keşif",
    },
    corridorStyleDescriptions: {
      direct:
        "En tasarruflu şehirlerarası hat + şehirlerde en kısa sürede maksimum verimli üstünkörü rota. Sadece yol üstündeki çok büyük şehirlere girer.",
      detailed:
        "Şehir içlerinde kapsamlı gezi rotaları + güzergah üzerindeki büyük/orta ölçekli şehirler ve çok ünlü tekil duraklar uç uca eklenir.",
      wander:
        "Kontrollü kıvrımlarla yolu zenginleştiren tam rehber: orta-büyük şehirlerin çoğu, ören yerleri, müzeler, tarihi yapılar ve ikonik yerel lezzetler.",
    },
    stageRoleLabels: {
      origin: "Başlangıç Şehri",
      mandatory_stop: "Ana Durak",
      destination: "Varış Şehri",
      major_city: "Büyük Şehir",
      medium_city: "Orta Ölçekli Şehir",
      standalone: "Ünlü Tekil Durak",
    },
    cityLoopsHeading: "Uç Uca Ekli Şehir İçi & Durak Rotaları",
    fullRouteLabel: "Kesintisiz Tüm Rota",
    focusStageMapLabel: "Şehir Haritası",
    intercityTransitionLabel: "Şehirlerarası Bağlantı",
    visitDurationBadge: (minutes) => `~${minutes} dk gezi`,
    cityTourStatsLabel: (stops, km, walkMin) =>
      `${stops} durak · ${formatDistance(km)} şehir içi · ${formatDuration(walkMin, "tr")}`,
    freeExploreLabel: "Serbest Keşif",
    routeBuilderLabel: "Rota Oluşturucu",
    daysLabel: {
      1: "1 Gün",
      2: "2 Gün",
      3: "3 Gün",
    },
    paceLabel: {
      low: "Düşük",
      medium: "Orta",
      high: "Yoğun",
    },
    topicsLabel: "Konu / Kombo",
    allTopicsLabel: "Karma",
    dayPrefix: (day) => `Gün ${day}`,
    cityTransportLabels: {
      walk: "Yürüyüş",
      transit: "Metro / Tramvay",
      bike: "Bisiklet",
      drive: "Araç",
    },
    segmentModeLabels: {
      walk: "Yürüyüş",
      metro: "Metro",
      tram: "Tramvay",
      bike: "Bisiklet",
      drive: "Araba",
      train: "Tren",
      ferry: "Feribot",
      flight: "Uçuş",
    },
    transitKindLabels: {
      metro: "Metro İstasyonu",
      tram: "Tramvay Durağı",
      train: "Tren Garı",
      ferry: "Feribot İskelesi",
    },
    transitToggleLabel: "Ulaşım Hatları",
    legsToggleOpen: "Adım adım ulaşım & aktarmalar",
    legsToggleClose: "Adımları gizle",
    boardLabel: "Bin",
    alightLabel: "İn",
    walkAlternativeNote: (walkMin, passedCount) =>
      passedCount > 0
        ? `Yürüyerek ${walkMin} dk · yol üstünde ${passedCount} nokta daha geçiyor`
        : `Alternatif yürüyüş: ${walkMin} dk`,
    openInMaps: "Haritada Aç",
    recenterMap: "Tümünü Göster",
    toggleThemeLight: "Açık tema",
    toggleThemeDark: "Koyu tema",
    emptyCategory: "Bu kategoride durak bulunamadı.",
    errorGeneric: "Rota oluşturulamadı. Lütfen başka bir şehir veya rota dene.",
    errorTooShort: "Lütfen en az 2 karakter gir.",
    drawerExpand: "Listeyi aç",
    drawerCollapse: "Haritayı gör",
    hoursShort: "sa",
    minutesShort: "dk",
    stopsLabel: "Nokta",
    loadMore: (remaining) => `Daha fazla göster (${remaining} nokta daha)`,
    resizeSidebarLabel: "Panel genişliğini ayarla",
  },
  en: {
    appName: "Trails",
    searchPlaceholder: "Search a city, region, or route...",
    searchAction: "Search",
    clearSearch: "Clear",
    emptyStateTitle: "Where would you like to go?",
    emptyStateBody:
      "Enter any city, region, or hyphen-separated multi-stop route to explore curated stops across walking, transit, driving, and rail options.",
    allCategories: "All",
    modeDestination: "City",
    modeRoute: "Route",
    detourLabel: "Detour",
    onRoute: "On route",
    detourValue: (km) => `+${km.toFixed(1)} km`,
    distanceLabel: "Distance",
    durationLabel: "Time",
    corridorLabel: "Corridor",
    routesHeading: "Alternative Routes",
    alternativesCountBadge: (count) => `${count} alternatives`,
    routeLabels: {
      primary: "Shortest Direct",
      west: "West / North Corridor",
      east: "East / South Corridor",
      scenic: "Scenic Wander",
      alternative: "Alternative Corridor",
      ordered: "Your Written Order",
      optimized: "Most Economical Order",
      train: "Rail Corridor",
      hybrid: "Drive + Rail",
      flight: "Direct Flight",
    },
    corridorStyleHeading: "Route & Guide Mode",
    corridorStyleLabels: {
      direct: "1. Direct",
      detailed: "2. Detailed",
      wander: "3. Grand Wander",
    },
    corridorStyleHints: {
      direct: "Shortest & quick tour",
      detailed: "Cities & famous sights",
      wander: "Scenic ruins & food",
    },
    corridorStyleDescriptions: {
      direct:
        "Most economical intercity line + high-efficiency quick loops inside your stops and only truly major on-route cities.",
      detailed:
        "Deeper in-city itineraries stitched end-to-end with major cities, notable medium towns, and world-famous standalone sights.",
      wander:
        "Gentle scenic detours weaving through most medium-major cities, ancient ruins, museums, historic landmarks, and iconic local flavors.",
    },
    stageRoleLabels: {
      origin: "Origin City",
      mandatory_stop: "Main Stop",
      destination: "Destination City",
      major_city: "Major City",
      medium_city: "Mid-Sized City",
      standalone: "Famous Landmark",
    },
    cityLoopsHeading: "Stitched In-City & Stage Loops",
    fullRouteLabel: "Full Continuous Route",
    focusStageMapLabel: "City Map",
    intercityTransitionLabel: "Intercity Connection",
    visitDurationBadge: (minutes) => `~${minutes}m visit`,
    cityTourStatsLabel: (stops, km, walkMin) =>
      `${stops} stops · ${formatDistance(km)} in-city · ${formatDuration(walkMin, "en")}`,
    freeExploreLabel: "Free Explore",
    routeBuilderLabel: "Route Builder",
    daysLabel: {
      1: "1 Day",
      2: "2 Days",
      3: "3 Days",
    },
    paceLabel: {
      low: "Relaxed",
      medium: "Balanced",
      high: "Intense",
    },
    topicsLabel: "Topics / Combo",
    allTopicsLabel: "Mixed",
    dayPrefix: (day) => `Day ${day}`,
    cityTransportLabels: {
      walk: "Walk",
      transit: "Metro / Tram",
      bike: "Bike",
      drive: "Drive",
    },
    segmentModeLabels: {
      walk: "Walk",
      metro: "Metro",
      tram: "Tram",
      bike: "Bike",
      drive: "Drive",
      train: "Train",
      ferry: "Ferry",
      flight: "Flight",
    },
    transitKindLabels: {
      metro: "Metro Station",
      tram: "Tram Stop",
      train: "Train Station",
      ferry: "Ferry Pier",
    },
    transitToggleLabel: "Transit Lines",
    legsToggleOpen: "Step-by-step legs & transfers",
    legsToggleClose: "Hide legs",
    boardLabel: "Board",
    alightLabel: "Exit",
    walkAlternativeNote: (walkMin, passedCount) =>
      passedCount > 0
        ? `Walking takes ${walkMin}m · passes ${passedCount} extra spots`
        : `Walk alternative: ${walkMin}m`,
    openInMaps: "Open in Maps",
    recenterMap: "Fit to View",
    toggleThemeLight: "Light mode",
    toggleThemeDark: "Dark mode",
    emptyCategory: "No stops found in this category.",
    errorGeneric: "Could not build a route. Please try another city or route.",
    errorTooShort: "Please enter at least 2 characters.",
    drawerExpand: "Open list",
    drawerCollapse: "View map",
    hoursShort: "h",
    minutesShort: "m",
    stopsLabel: "Stops",
    loadMore: (remaining) => `Load more (${remaining} more stops)`,
    resizeSidebarLabel: "Resize panel",
  },
};

export function getCategoryLabel(category: CategoryId, locale: Locale): string {
  const found = CATEGORIES.find((c) => c.id === category);
  return found ? found.label[locale] : category;
}

export function formatDuration(totalMinutes: number, locale: Locale): string {
  const dict = DICTIONARY[locale];
  const hours = Math.floor(totalMinutes / 60);
  const minutes = Math.round(totalMinutes % 60);
  if (hours <= 0) return `${Math.max(1, minutes)} ${dict.minutesShort}`;
  if (minutes === 0) return `${hours} ${dict.hoursShort}`;
  return `${hours} ${dict.hoursShort} ${minutes} ${dict.minutesShort}`;
}

export function formatDistance(km: number): string {
  if (km >= 100) return `${Math.round(km).toLocaleString("en-US")} km`;
  if (km < 1) return `${Math.round(km * 1000)} m`;
  return `${km.toFixed(1)} km`;
}
