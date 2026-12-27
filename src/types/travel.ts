import { z } from "zod";

export const CATEGORY_IDS = [
  "must_see",
  "eat",
  "drink",
  "viewpoint",
  "museum",
  "shopping",
] as const;

export type CategoryId = (typeof CATEGORY_IDS)[number];
export type FilterCategory = "all" | CategoryId;
export type Locale = "tr" | "en";
export type ThemeMode = "light" | "dark";
export type PlanMode = "destination" | "route";

export type TrailDays = 1 | 2 | 3;
export type TrailPace = "low" | "medium" | "high";

export type CityTransportMode = "walk" | "transit" | "bike" | "drive";
export type IntercityTravelMode = "drive" | "train" | "hybrid" | "flight";
export type CorridorStyle = "direct" | "detailed" | "wander";
export type RouteStageRole =
  | "origin"
  | "mandatory_stop"
  | "destination"
  | "major_city"
  | "medium_city"
  | "standalone";
export type TransitKind = "metro" | "tram" | "train" | "ferry";
export type SegmentMode =
  | "walk"
  | "metro"
  | "tram"
  | "bike"
  | "drive"
  | "train"
  | "ferry"
  | "flight";

export interface CategoryMeta {
  id: CategoryId;
  color: string;
  label: Record<Locale, string>;
  shortLabel: Record<Locale, string>;
}

export const CATEGORIES: readonly CategoryMeta[] = [
  {
    id: "must_see",
    color: "#D97706",
    label: { tr: "Gezilecek Yerler", en: "Sights & Landmarks" },
    shortLabel: { tr: "Gezilecek", en: "Sights" },
  },
  {
    id: "eat",
    color: "#DC2626",
    label: { tr: "Restoranlar", en: "Restaurants" },
    shortLabel: { tr: "Restoran", en: "Food" },
  },
  {
    id: "drink",
    color: "#0D9488",
    label: { tr: "Kafe & Bar", en: "Cafés & Bars" },
    shortLabel: { tr: "Kafe & Bar", en: "Café" },
  },
  {
    id: "viewpoint",
    color: "#0284C7",
    label: { tr: "Seyir Noktaları", en: "Viewpoints" },
    shortLabel: { tr: "Seyir", en: "Views" },
  },
  {
    id: "museum",
    color: "#7C6A58",
    label: { tr: "Müzeler", en: "Museums" },
    shortLabel: { tr: "Müze", en: "Museum" },
  },
  {
    id: "shopping",
    color: "#16A34A",
    label: { tr: "Alışveriş & Pazarlar", en: "Shopping & Markets" },
    shortLabel: { tr: "Alışveriş", en: "Shop" },
  },
] as const;

export const CATEGORY_COLOR_MAP: Record<CategoryId, string> = {
  must_see: "#D97706",
  eat: "#DC2626",
  drink: "#0D9488",
  viewpoint: "#0284C7",
  museum: "#7C6A58",
  shopping: "#16A34A",
};

export const SEGMENT_COLOR_MAP: Record<SegmentMode, string> = {
  walk: "#27272A",
  metro: "#2563EB",
  tram: "#059669",
  bike: "#16A34A",
  drive: "#18181B",
  train: "#D97706",
  ferry: "#0891B2",
  flight: "#0284C7",
};

export interface TransitHub {
  id: string;
  name: string;
  kind: TransitKind;
  latitude: number;
  longitude: number;
}

export interface VerifiedPlace {
  id: string;
  name: string;
  category: CategoryId;
  editorialNote: string;
  tip: string;
  address: string;
  city?: string;
  country?: string;
  latitude: number;
  longitude: number;
  detourKm?: number;
  routeOrder?: number;
  notabilityScore?: number;
  visitMinutes?: number;
  stopNumber?: number;
  stageId?: string;
  stageName?: string;
  stageRole?: RouteStageRole;
  arrivalTransit?: {
    mode: SegmentMode;
    fromStation: string;
    toStation: string;
    durationMinutes: number;
  };
  verifiedBy:
    | "google_places"
    | "geoapify"
    | "nominatim"
    | "photon"
    | "wikipedia"
    | "wikivoyage"
    | "osm"
    | "curated";
}

export interface RouteWaypoint {
  name: string;
  country?: string;
  latitude: number;
  longitude: number;
  distanceFromStartKm: number;
  role?: RouteStageRole;
}

export interface RouteGeometry {
  type: "LineString";
  coordinates: [number, number][]; // [lng, lat]
}

export interface RouteSegment {
  id: string;
  mode: SegmentMode;
  context?: "intercity" | "city";
  stageId?: string;
  fromLabel: string;
  toLabel: string;
  distanceKm: number;
  durationMinutes: number;
  speedKmh: number;
  dayNumber?: number;
  boardingStation?: string;
  alightingStation?: string;
  altWalkMinutes?: number;
  altWalkPlacesCount?: number;
  geometry: RouteGeometry;
}

export interface RouteStage {
  id: string;
  name: string;
  role: RouteStageRole;
  subtitle: string;
  latitude: number;
  longitude: number;
  placeIds: string[];
  cityRouteDistanceKm: number;
  cityRouteDurationMinutes: number;
  estimatedVisitMinutes: number;
  nextIntercityLeg?: {
    fromStopName: string;
    toStopName: string;
    toStageName: string;
    distanceKm: number;
    durationMinutes: number;
    modes: SegmentMode[];
  };
}

export interface RouteCityLoop {
  cityName: string;
  stageRole?: RouteStageRole;
  latitude: number;
  longitude: number;
  placeIds: string[];
  distanceKm: number;
  durationMinutes: number;
  speedBasis: string;
  transitHubs: TransitHub[];
  segments: RouteSegment[];
  geometry: RouteGeometry;
}

export interface RouteOption {
  id: string;
  labelKey:
    | "primary"
    | "west"
    | "east"
    | "scenic"
    | "alternative"
    | "optimized"
    | "ordered"
    | "train"
    | "hybrid"
    | "flight";
  title?: string;
  description?: string;
  modeCombo?: SegmentMode[];
  travelMode: IntercityTravelMode;
  viaHint?: string;
  speedBasis: string;
  distanceKm: number;
  durationMinutes: number;
  intercityDistanceKm?: number;
  cityTourDistanceKm?: number;
  totalVisitMinutes?: number;
  geometry: RouteGeometry;
  segments: RouteSegment[];
  waypoints: RouteWaypoint[];
  places?: VerifiedPlace[];
  cityLoops?: RouteCityLoop[];
  stages?: RouteStage[];
}

export interface RouteSummary {
  origin: {
    name: string;
    latitude: number;
    longitude: number;
  };
  destination: {
    name: string;
    latitude: number;
    longitude: number;
  };
  mandatoryStops?: {
    name: string;
    latitude: number;
    longitude: number;
  }[];
  distanceKm: number;
  durationMinutes: number;
  speedBasis?: string;
  geometry: RouteGeometry;
  segments?: RouteSegment[];
  waypoints: RouteWaypoint[];
  alternatives: RouteOption[];
  activeRouteIndex: number;
  corridorStyle?: CorridorStyle;
  cityLoops?: RouteCityLoop[];
  stages?: RouteStage[];
}

export interface DynamicCityTrailConfig {
  enabled: boolean;
  days: TrailDays;
  pace: TrailPace;
  topics: CategoryId[]; // empty = all mixed
  transportMode: CityTransportMode;
}

export interface ComputedCityTrail {
  key: string;
  stopIds: string[];
  daySplits: number[]; // index of day for each stop (1..days)
  distanceKm: number;
  durationMinutes: number;
  speedBasis: string;
  geometry: RouteGeometry;
  segments: RouteSegment[];
}

export type DataSourceKind = "llm_verified" | "osm_live" | "curated_fallback";

export interface TravelPlanResponse {
  query: string;
  locale: Locale;
  mode: PlanMode;
  title: string;
  subtitle: string;
  center: {
    latitude: number;
    longitude: number;
  };
  bbox: [number, number, number, number];
  route?: RouteSummary;
  transitHubs?: TransitHub[];
  places: VerifiedPlace[];
  source: DataSourceKind;
  providerNote?: string;
  generatedAt: string;
}

export const PlanRequestSchema = z.object({
  query: z.string().trim().min(2).max(200),
  locale: z.enum(["tr", "en"]).default("tr"),
  routeIndex: z.number().int().min(0).max(8).optional(),
  corridorStyle: z
    .preprocess((val) => {
      if (val === "overview") return "direct";
      if (val === "grand_tour") return "wander";
      return val;
    }, z.enum(["direct", "detailed", "wander"]))
    .default("direct"),
});

export type PlanRequest = z.infer<typeof PlanRequestSchema>;

export const TrailGeometryRequestSchema = z.object({
  stops: z
    .array(
      z.object({
        latitude: z.number().min(-90).max(90),
        longitude: z.number().min(-180).max(180),
      })
    )
    .min(2)
    .max(80),
  profile: z.enum(["foot", "bike", "driving"]).default("foot"),
});

export const LlmPlaceCandidateSchema = z.object({
  name: z.string().min(2).max(120),
  category: z.enum(CATEGORY_IDS),
  city: z.string().min(1).max(80),
  editorialNote: z.string().min(10).max(280),
  tip: z.string().min(4).max(140),
});

export const LlmItinerarySchema = z.object({
  title: z.string().min(2).max(120),
  subtitle: z.string().min(5).max(200),
  places: z.array(LlmPlaceCandidateSchema).min(6).max(40),
});

export type LlmPlaceCandidate = z.infer<typeof LlmPlaceCandidateSchema>;
export type LlmItinerary = z.infer<typeof LlmItinerarySchema>;
