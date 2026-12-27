"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  AlertCircle,
  Bike,
  Car,
  ChevronDown,
  ChevronUp,
  Clock,
  Footprints,
  Info,
  Loader2,
  Map as MapIcon,
  Milestone,
  Plane,
  Route as RouteIcon,
  Ship,
  TrainFront,
  TramFront,
} from "lucide-react";
import { DICTIONARY, formatDistance, formatDuration } from "@/lib/i18n";
import { buildDynamicCityTrail, computeBbox } from "@/lib/geo";
import {
  analyzeRouteBranches,
  composeCustomRouteOption,
} from "@/lib/route-composer";
import {
  CATEGORIES,
  SEGMENT_COLOR_MAP,
  type CategoryId,
  type CityTransportMode,
  type CorridorStyle,
  type FilterCategory,
  type Locale,
  type RouteCityLoop,
  type RouteSegment,
  type SegmentMode,
  type ThemeMode,
  type TrailDays,
  type TrailPace,
  type TravelPlanResponse,
  type VerifiedPlace,
} from "@/types/travel";
import { SearchBar } from "./SearchBar";
import { CategoryTabs } from "./CategoryTabs";
import { ItineraryCard } from "./ItineraryCard";
import { TravelMap } from "./TravelMap";
import { HorizontalScroller } from "./HorizontalScroller";

const THEME_STORAGE_KEY = "trails-theme";
const themeListeners = new Set<() => void>();

function subscribeTheme(callback: () => void): () => void {
  themeListeners.add(callback);
  const onStorage = (e: StorageEvent) => {
    if (e.key === THEME_STORAGE_KEY) callback();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    themeListeners.delete(callback);
    window.removeEventListener("storage", onStorage);
  };
}

function getClientThemeSnapshot(): ThemeMode {
  try {
    const saved = window.localStorage.getItem(THEME_STORAGE_KEY);
    return saved === "dark" ? "dark" : "light";
  } catch {
    return "light";
  }
}

function getServerThemeSnapshot(): ThemeMode {
  return "light";
}

function writeTheme(next: ThemeMode): void {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, next);
  } catch {
    // ignore storage errors
  }
  themeListeners.forEach((fn) => fn());
}

function SegmentIcon({ mode }: { mode: SegmentMode }) {
  const cls = "w-3.5 h-3.5 shrink-0";
  switch (mode) {
    case "walk":
      return <Footprints className={cls} strokeWidth={1.5} />;
    case "metro":
    case "train":
      return <TrainFront className={cls} strokeWidth={1.5} />;
    case "tram":
      return <TramFront className={cls} strokeWidth={1.5} />;
    case "bike":
      return <Bike className={cls} strokeWidth={1.5} />;
    case "ferry":
      return <Ship className={cls} strokeWidth={1.5} />;
    case "flight":
      return <Plane className={cls} strokeWidth={1.5} />;
    default:
      return <Car className={cls} strokeWidth={1.5} />;
  }
}

interface StreetGeoResult {
  coordinates: [number, number][];
  distanceKm: number;
  durationMinutes: number;
}

const PAGE_SIZE = 96;
const MIN_SIDEBAR_WIDTH = 340;
const MAX_SIDEBAR_WIDTH = 720;

export function TrailsApp() {
  const [locale, setLocale] = useState<Locale>("tr");
  const theme = useSyncExternalStore(
    subscribeTheme,
    getClientThemeSnapshot,
    getServerThemeSnapshot
  );

  // Clean blank default start — no forced Amsterdam load!
  const [rawPlan, setRawPlan] = useState<TravelPlanResponse | null>(null);
  const [branchChoices, setBranchChoices] = useState<Record<number, number>>({});
  const [query, setQuery] = useState<string>("");
  const [inputValue, setInputValue] = useState<string>("");
  const [activeCategory, setActiveCategory] = useState<FilterCategory>("all");
  const [corridorStyle, setCorridorStyle] = useState<CorridorStyle>("direct");
  const [focusedCityLoopName, setFocusedCityLoopName] = useState<string | null>(
    null
  );

  // Interactive Multi-Day x Pace x Topic Combo City Trail Builder state
  const [trailBuilderActive, setTrailBuilderActive] = useState<boolean>(false);
  const [trailDays, setTrailDays] = useState<TrailDays>(1);
  const [trailPace, setTrailPace] = useState<TrailPace>("medium");
  const [trailTopics, setTrailTopics] = useState<CategoryId[]>([]);
  const [cityTransportMode, setCityTransportMode] =
    useState<CityTransportMode>("walk");
  const [trailGeoMap, setTrailGeoMap] = useState<Record<string, StreetGeoResult>>(
    {}
  );
  const [failedTrailGeoKeys, setFailedTrailGeoKeys] = useState<
    Record<string, true>
  >({});
  const inflightStageHydrationsRef = useRef<Set<string>>(new Set());

  const [showLegs, setShowLegs] = useState<boolean>(false);
  const [selectedPlaceId, setSelectedPlaceId] = useState<string | null>(null);
  const [hoveredPlaceId, setHoveredPlaceId] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [mobileDrawerOpen, setMobileDrawerOpen] = useState<boolean>(true);
  const [visibleLimit, setVisibleLimit] = useState<number>(PAGE_SIZE);

  const [sidebarWidth, setSidebarWidth] = useState<number>(450);
  const [isResizing, setIsResizing] = useState<boolean>(false);

  const cardRefs = useRef<Map<string, HTMLElement>>(new Map());
  const activeAbortRef = useRef<AbortController | null>(null);
  const abortReasonRef = useRef<"superseded" | "timeout" | null>(null);
  const trailAbortRef = useRef<AbortController | null>(null);
  const clientCacheRef = useRef<Map<string, TravelPlanResponse>>(new Map());

  const dict = DICTIONARY[locale];

  // Per-segment (corridor branch) route mixing: lets user pick Part 1 from Alt A, Part 2 from Alt B, etc.
  const branchAnalysis = useMemo(() => {
    if (rawPlan?.mode !== "route" || !rawPlan.route) return null;
    return analyzeRouteBranches(
      rawPlan.route.alternatives,
      locale,
      rawPlan.route.activeRouteIndex
    );
  }, [rawPlan, locale]);

  const isCustomMixed = useMemo(() => {
    if (!branchAnalysis || !rawPlan?.route) return false;
    const baseIdx = rawPlan.route.activeRouteIndex;
    return branchAnalysis.slots.some((slot) => {
      const picked = branchChoices[slot.slotIndex];
      return picked !== undefined && picked !== baseIdx;
    });
  }, [branchAnalysis, branchChoices, rawPlan]);

  const composedPlan: TravelPlanResponse | null = useMemo(() => {
    if (!rawPlan) return null;
    if (!isCustomMixed || !branchAnalysis || !rawPlan.route) return rawPlan;

    const composed = composeCustomRouteOption({
      alternatives: rawPlan.route.alternatives,
      analysis: branchAnalysis,
      baseAltIndex: rawPlan.route.activeRouteIndex,
      branchChoices,
      locale,
    });
    if (!composed) return rawPlan;

    const nextPlaces = composed.places ?? rawPlan.places;
    const allAltCoords = rawPlan.route.alternatives.flatMap(
      (a) => a.geometry.coordinates
    );
    return {
      ...rawPlan,
      places: nextPlaces,
      bbox: computeBbox(nextPlaces, allAltCoords),
      route: {
        ...rawPlan.route,
        distanceKm: composed.distanceKm,
        durationMinutes: composed.durationMinutes,
        speedBasis: composed.speedBasis,
        geometry: composed.geometry,
        segments: composed.segments,
        waypoints: composed.waypoints,
        cityLoops: composed.cityLoops ?? [],
        stages: composed.stages ?? [],
      },
    };
  }, [rawPlan, isCustomMixed, branchAnalysis, branchChoices, locale]);

  // 2A Silent Street Hydration: splice real pedestrian sidewalks into any intercity city-stage
  // that was lazily hydrated when the user zoomed near or clicked that city (never touches intercity highways/ferries!)
  const plan: TravelPlanResponse | null = useMemo(() => {
    if (!composedPlan || composedPlan.mode !== "route" || !composedPlan.route) {
      return composedPlan;
    }
    const stages = composedPlan.route.stages ?? [];
    const baseSegments = composedPlan.route.segments ?? [];
    if (stages.length === 0 || baseSegments.length === 0) return composedPlan;

    const hydratedByStageId = new Map<string, StreetGeoResult>();
    for (const st of stages) {
      if (st.placeIds.length < 2) continue;
      const key = `stage::${st.id}::${st.placeIds.join(",")}`;
      const geo = trailGeoMap[key];
      if (geo && geo.coordinates.length >= 2) {
        hydratedByStageId.set(st.id, geo);
      }
    }
    if (hydratedByStageId.size === 0) return composedPlan;

    const nextSegments: RouteSegment[] = [];
    const replacedStageIds = new Set<string>();
    for (const seg of baseSegments) {
      if (seg.context === "city" && seg.stageId && hydratedByStageId.has(seg.stageId)) {
        if (replacedStageIds.has(seg.stageId)) continue;
        replacedStageIds.add(seg.stageId);
        const geo = hydratedByStageId.get(seg.stageId)!;
        const st = stages.find((s) => s.id === seg.stageId);
        nextSegments.push({
          id: `${seg.stageId}-hydrated-walk`,
          mode: "walk",
          context: "city",
          stageId: seg.stageId,
          fromLabel: st ? st.name : seg.fromLabel,
          toLabel: st ? `${st.placeIds.length} ${dict.stopsLabel.toLowerCase()}` : seg.toLabel,
          distanceKm: geo.distanceKm,
          durationMinutes: geo.durationMinutes,
          speedKmh: 4.8,
          geometry: { type: "LineString", coordinates: geo.coordinates },
        });
      } else {
        nextSegments.push(seg);
      }
    }

    const nextLoops: RouteCityLoop[] = (composedPlan.route.cityLoops ?? []).map((loop) => {
      const st = stages.find((s) => s.name === loop.cityName);
      const geo = st ? hydratedByStageId.get(st.id) : undefined;
      if (!geo) return loop;
      return {
        ...loop,
        distanceKm: geo.distanceKm,
        durationMinutes: geo.durationMinutes,
        geometry: { type: "LineString" as const, coordinates: geo.coordinates },
        segments: [
          {
            id: `loop-hydrated-${loop.cityName}`,
            mode: "walk" as const,
            context: "city" as const,
            stageId: st?.id,
            fromLabel: loop.cityName,
            toLabel: `${loop.placeIds.length} ${dict.stopsLabel.toLowerCase()}`,
            distanceKm: geo.distanceKm,
            durationMinutes: geo.durationMinutes,
            speedKmh: 4.8,
            geometry: { type: "LineString" as const, coordinates: geo.coordinates },
          },
        ],
      };
    });

    return {
      ...composedPlan,
      route: {
        ...composedPlan.route,
        segments: nextSegments,
        cityLoops: nextLoops,
      },
    };
  }, [composedPlan, trailGeoMap, dict.stopsLabel]);

  useEffect(() => {
    const root = document.documentElement;
    if (theme === "dark") root.classList.add("dark");
    else root.classList.remove("dark");
  }, [theme]);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  const handleClearAll = useCallback(() => {
    abortReasonRef.current = "superseded";
    activeAbortRef.current?.abort();
    trailAbortRef.current?.abort();
    activeAbortRef.current = null;
    setInputValue("");
    setQuery("");
    setRawPlan(null);
    setBranchChoices({});
    setTrailBuilderActive(false);
    setFocusedCityLoopName(null);
    setActiveCategory("all");
    setShowLegs(false);
    setSelectedPlaceId(null);
    setHoveredPlaceId(null);
    setError(null);
    setLoading(false);
  }, []);

  const fetchPlan = useCallback(
    async (
      nextQuery: string,
      nextLocale: Locale,
      routeIndex?: number,
      nextCorridorStyle: CorridorStyle = "direct"
    ) => {
      const trimmed = nextQuery.trim();
      if (trimmed.length < 2) {
        setError(DICTIONARY[nextLocale].errorTooShort);
        return;
      }

      abortReasonRef.current = "superseded";
      activeAbortRef.current?.abort();

      const cacheKey = `${trimmed.toLowerCase()}::${nextLocale}::${
        routeIndex ?? "auto"
      }::${nextCorridorStyle}`;
      const cached = clientCacheRef.current.get(cacheKey);
      if (cached) {
        setQuery(trimmed);
        setRawPlan(cached);
        setBranchChoices({});
        setActiveCategory("all");
        setTrailBuilderActive(false);
        setFocusedCityLoopName(null);
        setShowLegs(false);
        setSelectedPlaceId(null);
        setHoveredPlaceId(null);
        setVisibleLimit(PAGE_SIZE);
        setError(null);
        setLoading(false);
        return;
      }

      const controller = new AbortController();
      activeAbortRef.current = controller;
      abortReasonRef.current = null;
      // Generous 120s safety cap so multi-stop wander routes never silently drop while computing
      const safetyTimer = window.setTimeout(() => {
        abortReasonRef.current = "timeout";
        controller.abort();
      }, 120_000);

      setLoading(true);
      setError(null);
      setQuery(trimmed);

      try {
        const res = await fetch("/api/plan", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({
            query: trimmed,
            locale: nextLocale,
            ...(routeIndex !== undefined ? { routeIndex } : {}),
            corridorStyle: nextCorridorStyle,
          }),
        });

        const data = (await res.json()) as TravelPlanResponse & {
          error?: string;
        };

        if (activeAbortRef.current !== controller) return;

        if (!res.ok) {
          setError(data.error || DICTIONARY[nextLocale].errorGeneric);
          return;
        }

        clientCacheRef.current.set(cacheKey, data);
        setRawPlan(data);
        setBranchChoices({});
        setActiveCategory("all");
        setTrailBuilderActive(false);
        setFocusedCityLoopName(null);
        setShowLegs(false);
        setSelectedPlaceId(null);
        setHoveredPlaceId(null);
        setVisibleLimit(PAGE_SIZE);
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          if (
            abortReasonRef.current === "timeout" &&
            activeAbortRef.current === controller
          ) {
            setError(
              nextLocale === "tr"
                ? "Rota hesaplama zaman aşımına uğradı. Tekrar Ara'ya basarsan hazır olan kısımlardan devam eder."
                : "Route calculation timed out. Click Search again to resume from cached progress."
            );
          }
          return;
        }
        if (activeAbortRef.current === controller) {
          setError(DICTIONARY[nextLocale].errorGeneric);
        }
      } finally {
        window.clearTimeout(safetyTimer);
        if (activeAbortRef.current === controller) {
          activeAbortRef.current = null;
          setLoading(false);
        }
      }
    },
    []
  );

  // Drag-to-resize desktop sidebar
  useEffect(() => {
    if (!isResizing) return;
    const handlePointerMove = (e: PointerEvent) => {
      const clamped = Math.max(
        MIN_SIDEBAR_WIDTH,
        Math.min(MAX_SIDEBAR_WIDTH, Math.round(e.clientX))
      );
      setSidebarWidth(clamped);
    };
    const handlePointerUp = () => setIsResizing(false);

    document.body.style.userSelect = "none";
    document.body.style.cursor = "col-resize";
    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", handlePointerUp);

    return () => {
      document.body.style.userSelect = "";
      document.body.style.cursor = "";
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", handlePointerUp);
    };
  }, [isResizing]);

  const handleLocaleChange = (nextLocale: Locale) => {
    if (nextLocale === locale) return;
    setLocale(nextLocale);
    if (query.trim().length >= 2) {
      void fetchPlan(
        query,
        nextLocale,
        plan?.route?.activeRouteIndex ?? 0,
        corridorStyle
      );
    }
  };

  const handleCorridorStyleChange = useCallback(
    (nextStyle: CorridorStyle) => {
      setCorridorStyle(nextStyle);
      setFocusedCityLoopName(null);
      if (!plan?.route || !query.trim()) return;
      // Each Gezi Kapsamı mode produces its own tailored set of routes & stops (hits 0ms server OSRM + tile cache!)
      void fetchPlan(query, locale, undefined, nextStyle);
    },
    [fetchPlan, locale, plan, query]
  );

  const handleSelectAlternativeRoute = useCallback(
    (nextIndex: number) => {
      if (!rawPlan?.route) return;
      if (rawPlan.route.activeRouteIndex === nextIndex && !isCustomMixed && !loading) {
        return;
      }

      setBranchChoices({});
      const targetOpt = rawPlan.route.alternatives[nextIndex];
      if (targetOpt && targetOpt.places && targetOpt.places.length > 0) {
        const nextPlaces = targetOpt.places;
        const allAltCoords = rawPlan.route.alternatives.flatMap(
          (a) => a.geometry.coordinates
        );
        setRawPlan((prev) => {
          if (!prev?.route) return prev;
          return {
            ...prev,
            places: nextPlaces,
            bbox: computeBbox(nextPlaces, allAltCoords),
            route: {
              ...prev.route,
              activeRouteIndex: nextIndex,
              distanceKm: targetOpt.distanceKm,
              durationMinutes: targetOpt.durationMinutes,
              speedBasis: targetOpt.speedBasis,
              geometry: targetOpt.geometry,
              segments: targetOpt.segments,
              waypoints: targetOpt.waypoints,
              cityLoops: targetOpt.cityLoops ?? [],
              stages: targetOpt.stages ?? [],
            },
          };
        });
        setFocusedCityLoopName(null);
        setSelectedPlaceId(null);
        setHoveredPlaceId(null);
        setVisibleLimit(PAGE_SIZE);
        return;
      }

      if (targetOpt && targetOpt.travelMode !== "drive") {
        setRawPlan((prev) => {
          if (!prev?.route) return prev;
          return {
            ...prev,
            route: {
              ...prev.route,
              activeRouteIndex: nextIndex,
              distanceKm: targetOpt.distanceKm,
              durationMinutes: targetOpt.durationMinutes,
              speedBasis: targetOpt.speedBasis,
              geometry: targetOpt.geometry,
              segments: targetOpt.segments,
              waypoints: targetOpt.waypoints,
            },
          };
        });
        setShowLegs(targetOpt.segments.length > 1);
        return;
      }

      void fetchPlan(query, locale, nextIndex, corridorStyle);
    },
    [corridorStyle, fetchPlan, isCustomMixed, loading, locale, query, rawPlan]
  );

  // Instant (<2ms) client-side TSP computation for ANY 1/2/3-day x pace x topic combo!
  const trailDraftBase = useMemo(() => {
    if (!plan || plan.mode !== "destination" || !trailBuilderActive) {
      return null;
    }
    return buildDynamicCityTrail({
      places: plan.places,
      center: plan.center,
      transitHubs: plan.transitHubs ?? [],
      days: trailDays,
      pace: trailPace,
      topics: trailTopics,
      transportMode: cityTransportMode,
      locale,
      streetGeo: null,
    });
  }, [
    plan,
    trailBuilderActive,
    trailDays,
    trailPace,
    trailTopics,
    cityTransportMode,
    locale,
  ]);

  const trailGeoKey = useMemo(() => {
    if (!plan || !trailDraftBase) return null;
    const profile =
      cityTransportMode === "bike"
        ? "bike"
        : cityTransportMode === "drive"
        ? "driving"
        : "foot";
    return `${plan.title}::${profile}::${trailDraftBase.stopIds.join(",")}`;
  }, [plan, trailDraftBase, cityTransportMode]);

  const trailGeoLoading = Boolean(
    trailGeoKey &&
      cityTransportMode !== "transit" &&
      !trailGeoMap[trailGeoKey] &&
      !failedTrailGeoKeys[trailGeoKey]
  );

  // On-demand REAL street/footpath/bike-lane geometry (~280ms) — zero straight lines across water or buildings!
  useEffect(() => {
    if (!plan || !trailDraftBase || !trailGeoKey) return;
    if (cityTransportMode === "transit") return;
    if (trailGeoMap[trailGeoKey] || failedTrailGeoKeys[trailGeoKey]) return;

    trailAbortRef.current?.abort();
    const controller = new AbortController();
    trailAbortRef.current = controller;

    const byId = new Map(plan.places.map((p) => [p.id, p]));
    const stops = trailDraftBase.stopIds
      .map((id) => byId.get(id))
      .filter((p): p is VerifiedPlace => Boolean(p))
      .map((p) => ({ latitude: p.latitude, longitude: p.longitude }));

    if (stops.length < 2) return;

    const profile =
      cityTransportMode === "bike"
        ? "bike"
        : cityTransportMode === "drive"
        ? "driving"
        : "foot";

    fetch("/api/trail-geometry", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({ stops, profile }),
    })
      .then((r) => (r.ok ? (r.json() as Promise<StreetGeoResult>) : null))
      .then((data) => {
        if (controller.signal.aborted) return;
        if (data) {
          setTrailGeoMap((prev) => ({ ...prev, [trailGeoKey]: data }));
        } else {
          setFailedTrailGeoKeys((prev) => ({ ...prev, [trailGeoKey]: true }));
        }
      })
      .catch(() => {
        // ignore abort
      });
  }, [
    plan,
    trailDraftBase,
    trailGeoKey,
    cityTransportMode,
    trailGeoMap,
    failedTrailGeoKeys,
  ]);

  // Final active City Trail hydrated with real street geometry!
  const activeCityTrail = useMemo(() => {
    if (!plan || !trailDraftBase) return null;
    const realGeo = trailGeoKey ? trailGeoMap[trailGeoKey] : null;
    if (!realGeo) return trailDraftBase;
    return buildDynamicCityTrail({
      places: plan.places,
      center: plan.center,
      transitHubs: plan.transitHubs ?? [],
      days: trailDays,
      pace: trailPace,
      topics: trailTopics,
      transportMode: cityTransportMode,
      locale,
      streetGeo: realGeo,
    });
  }, [
    plan,
    trailDraftBase,
    trailGeoKey,
    trailGeoMap,
    trailDays,
    trailPace,
    trailTopics,
    cityTransportMode,
    locale,
  ]);

  // Active In-City Walking + Metro Loop inside an intercity route (hydrated with real street geometry!)
  const activeCityLoopBase: RouteCityLoop | null = useMemo(() => {
    if (!plan?.route?.cityLoops || !focusedCityLoopName) return null;
    return (
      plan.route.cityLoops.find((l) => l.cityName === focusedCityLoopName) ??
      null
    );
  }, [plan, focusedCityLoopName]);

  const cityLoopGeoKey = useMemo(() => {
    if (!activeCityLoopBase) return null;
    return `loop::${activeCityLoopBase.cityName}::${activeCityLoopBase.placeIds.join(",")}`;
  }, [activeCityLoopBase]);

  useEffect(() => {
    if (!plan || !activeCityLoopBase || !cityLoopGeoKey) return;
    // Skip if already pre-snapped on server (>= 12 vertices) or already cached on client
    if (activeCityLoopBase.geometry.coordinates.length >= 12) return;
    if (trailGeoMap[cityLoopGeoKey] || failedTrailGeoKeys[cityLoopGeoKey]) return;

    const byId = new Map(plan.places.map((p) => [p.id, p]));
    const stops = activeCityLoopBase.placeIds
      .map((id) => byId.get(id))
      .filter((p): p is VerifiedPlace => Boolean(p))
      .map((p) => ({ latitude: p.latitude, longitude: p.longitude }));
    if (stops.length < 2) return;

    const controller = new AbortController();
    fetch("/api/trail-geometry", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({ stops, profile: "foot" }),
    })
      .then((r) => (r.ok ? (r.json() as Promise<StreetGeoResult>) : null))
      .then((data) => {
        if (controller.signal.aborted) return;
        if (data) {
          setTrailGeoMap((prev) => ({ ...prev, [cityLoopGeoKey]: data }));
        } else {
          setFailedTrailGeoKeys((prev) => ({ ...prev, [cityLoopGeoKey]: true }));
        }
      })
      .catch(() => {
        // ignore abort
      });

    return () => controller.abort();
  }, [plan, activeCityLoopBase, cityLoopGeoKey, trailGeoMap, failedTrailGeoKeys]);

  const activeCityLoop: RouteCityLoop | null = useMemo(() => {
    if (!activeCityLoopBase) return null;
    const realGeo = cityLoopGeoKey ? trailGeoMap[cityLoopGeoKey] : null;
    if (!realGeo) return activeCityLoopBase;
    return {
      ...activeCityLoopBase,
      distanceKm: realGeo.distanceKm,
      durationMinutes: realGeo.durationMinutes,
      geometry: { type: "LineString", coordinates: realGeo.coordinates },
      segments: [
        {
          id: `loop-foot-${activeCityLoopBase.cityName}`,
          mode: "walk",
          fromLabel: activeCityLoopBase.cityName,
          toLabel: `${activeCityLoopBase.placeIds.length} ${dict.stopsLabel.toLowerCase()}`,
          distanceKm: realGeo.distanceKm,
          durationMinutes: realGeo.durationMinutes,
          speedKmh: 4.8,
          geometry: { type: "LineString", coordinates: realGeo.coordinates },
        },
      ],
    };
  }, [activeCityLoopBase, cityLoopGeoKey, trailGeoMap, dict.stopsLabel]);

  const hydrateRouteStageStreets = useCallback(
    (stageId: string) => {
      if (!composedPlan || composedPlan.mode !== "route" || !composedPlan.route) {
        return;
      }
      const st = (composedPlan.route.stages ?? []).find((s) => s.id === stageId);
      if (!st || st.placeIds.length < 2) return;

      // Skip if this stage already has real curved multi-vertex sidewalks from server
      const existingCitySegs = (composedPlan.route.segments ?? []).filter(
        (s) => s.context === "city" && s.stageId === stageId
      );
      const totalCityVerts = existingCitySegs.reduce(
        (acc, s) => acc + s.geometry.coordinates.length,
        0
      );
      if (totalCityVerts >= st.placeIds.length * 4) return;

      const key = `stage::${st.id}::${st.placeIds.join(",")}`;
      if (
        trailGeoMap[key] ||
        failedTrailGeoKeys[key] ||
        inflightStageHydrationsRef.current.has(key)
      ) {
        return;
      }

      const byId = new Map(composedPlan.places.map((p) => [p.id, p]));
      const stops = st.placeIds
        .map((id) => byId.get(id))
        .filter((p): p is VerifiedPlace => Boolean(p))
        .map((p) => ({ latitude: p.latitude, longitude: p.longitude }));
      if (stops.length < 2) return;

      inflightStageHydrationsRef.current.add(key);
      fetch("/api/trail-geometry", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ stops, profile: "foot" }),
      })
        .then((r) => (r.ok ? (r.json() as Promise<StreetGeoResult>) : null))
        .then((data) => {
          if (data && data.coordinates.length >= 2) {
            setTrailGeoMap((prev) => ({ ...prev, [key]: data }));
          } else {
            setFailedTrailGeoKeys((prev) => ({ ...prev, [key]: true }));
          }
        })
        .catch(() => {
          // ignore transient abort/network error
        })
        .finally(() => {
          inflightStageHydrationsRef.current.delete(key);
        });
    },
    [composedPlan, trailGeoMap, failedTrailGeoKeys]
  );

  // Silent hydration when user approaches any city stage on the map (zoom >= 10.2)
  const handleViewportApproach = useCallback(
    (vp: {
      zoom: number;
      minLng: number;
      minLat: number;
      maxLng: number;
      maxLat: number;
    }) => {
      if (!composedPlan || composedPlan.mode !== "route" || !composedPlan.route) {
        return;
      }
      const stages = composedPlan.route.stages ?? [];
      let triggered = 0;
      for (const st of stages) {
        if (st.placeIds.length < 2) continue;
        if (
          st.longitude >= vp.minLng - 0.08 &&
          st.longitude <= vp.maxLng + 0.08 &&
          st.latitude >= vp.minLat - 0.06 &&
          st.latitude <= vp.maxLat + 0.06
        ) {
          hydrateRouteStageStreets(st.id);
          triggered += 1;
          if (triggered >= 2) break;
        }
      }
    },
    [composedPlan, hydrateRouteStageStreets]
  );

  // Also hydrate silently when a place inside a route stage is selected
  useEffect(() => {
    if (!selectedPlaceId || !composedPlan || composedPlan.mode !== "route") return;
    const place = composedPlan.places.find((p) => p.id === selectedPlaceId);
    if (place?.stageId) {
      hydrateRouteStageStreets(place.stageId);
    }
  }, [selectedPlaceId, composedPlan, hydrateRouteStageStreets]);

  const handleSelectRouteBranch = useCallback(
    (slotIndex: number, sourceAltIndex: number) => {
      setBranchChoices((prev) => ({
        ...prev,
        [slotIndex]: sourceAltIndex,
      }));
      setFocusedCityLoopName(null);
      setSelectedPlaceId(null);
      setHoveredPlaceId(null);
    },
    []
  );

  const activeLegs: RouteSegment[] = useMemo(() => {
    if (activeCityLoop) {
      return activeCityLoop.segments;
    }
    if (plan?.mode === "route" && plan.route) {
      if (plan.route.segments && plan.route.segments.length > 0) {
        return plan.route.segments;
      }
      const opt = plan.route.alternatives[plan.route.activeRouteIndex];
      return opt?.segments ?? [];
    }
    if (activeCityTrail) {
      return activeCityTrail.segments;
    }
    return [];
  }, [plan, activeCityTrail, activeCityLoop]);

  const basePlaces = useMemo(() => {
    if (!plan) return [];
    if (activeCityLoop) {
      const byId = new Map(plan.places.map((p) => [p.id, p]));
      return activeCityLoop.placeIds
        .map((id) => byId.get(id))
        .filter((p): p is VerifiedPlace => Boolean(p));
    }
    if (activeCityTrail) {
      const byId = new Map(plan.places.map((p) => [p.id, p]));
      return activeCityTrail.stopIds
        .map((id) => byId.get(id))
        .filter((p): p is VerifiedPlace => Boolean(p));
    }
    return plan.places;
  }, [plan, activeCityTrail, activeCityLoop]);

  const categoryCounts = useMemo(() => {
    const counts: Record<CategoryId, number> = {
      must_see: 0,
      eat: 0,
      drink: 0,
      viewpoint: 0,
      museum: 0,
      shopping: 0,
    };
    for (const place of basePlaces) {
      counts[place.category] += 1;
    }
    return counts;
  }, [basePlaces]);

  const visiblePlaces = useMemo(() => {
    if (activeCategory === "all") return basePlaces;
    return basePlaces.filter((p) => p.category === activeCategory);
  }, [basePlaces, activeCategory]);

  const renderedPlaces = useMemo(
    () => visiblePlaces.slice(0, visibleLimit),
    [visiblePlaces, visibleLimit]
  );

  const groupedRouteStages = useMemo(() => {
    if (
      !plan ||
      plan.mode !== "route" ||
      activeCategory !== "all" ||
      focusedCityLoopName ||
      !plan.route?.stages?.length
    ) {
      return null;
    }
    const byId = new Map(plan.places.map((p) => [p.id, p]));
    const hasCityLoop = new Set(
      (plan.route.cityLoops ?? []).map((l) => l.cityName)
    );
    return plan.route.stages
      .map((stage) => ({
        stage,
        stagePlaces: stage.placeIds
          .map((id) => byId.get(id))
          .filter((p): p is VerifiedPlace => Boolean(p)),
        canFocusLoop: hasCityLoop.has(stage.name),
      }))
      .filter((entry) => entry.stagePlaces.length > 0);
  }, [plan, activeCategory, focusedCityLoopName]);

  const toggleTopic = (cat: CategoryId) => {
    setTrailTopics((prev) =>
      prev.includes(cat) ? prev.filter((c) => c !== cat) : [...prev, cat]
    );
  };

  const handleSelectFromList = useCallback((place: VerifiedPlace) => {
    setSelectedPlaceId(place.id);
    setHoveredPlaceId(null);
  }, []);

  const handleSelectFromMap = useCallback(
    (place: VerifiedPlace) => {
      setSelectedPlaceId(place.id);
      setHoveredPlaceId(null);
      setMobileDrawerOpen(true);

      let targetList = visiblePlaces;
      if (!targetList.some((p) => p.id === place.id)) {
        setActiveCategory("all");
        if (activeCityTrail && !activeCityTrail.stopIds.includes(place.id)) {
          setTrailBuilderActive(false);
          targetList = plan?.places ?? [];
        } else {
          targetList = basePlaces;
        }
      }

      const idx = targetList.findIndex((p) => p.id === place.id);
      if (idx >= visibleLimit) {
        setVisibleLimit(idx + 20);
      }

      requestAnimationFrame(() => {
        setTimeout(() => {
          const node = cardRefs.current.get(place.id);
          if (node) {
            node.scrollIntoView({ behavior: "smooth", block: "center" });
          }
        }, 50);
      });
    },
    [activeCityTrail, basePlaces, plan, visibleLimit, visiblePlaces]
  );

  const setCardRef = useCallback((id: string, node: HTMLElement | null) => {
    if (node) cardRefs.current.set(id, node);
    else cardRefs.current.delete(id);
  }, []);

  const remainingCount = Math.max(0, visiblePlaces.length - renderedPlaces.length);

  const cityModeButtons: Array<{
    mode: CityTransportMode;
    icon: React.ReactNode;
  }> = [
    { mode: "walk", icon: <Footprints className="w-3.5 h-3.5" strokeWidth={1.5} /> },
    { mode: "transit", icon: <TrainFront className="w-3.5 h-3.5" strokeWidth={1.5} /> },
    { mode: "bike", icon: <Bike className="w-3.5 h-3.5" strokeWidth={1.5} /> },
    { mode: "drive", icon: <Car className="w-3.5 h-3.5" strokeWidth={1.5} /> },
  ];

  return (
    <main className="relative flex flex-col lg:flex-row w-screen h-screen overflow-hidden bg-[var(--bg)]">
      {/* EDITORIAL ITINERARY PANEL */}
      <aside
        style={{ "--sidebar-w": `${sidebarWidth}px` } as React.CSSProperties}
        className={`order-2 lg:order-1 z-20 flex flex-col bg-[var(--bg)] border-t lg:border-t-0 lg:border-r border-[var(--border)] lg:w-[var(--sidebar-w)] lg:shrink-0 lg:h-full lg:static lg:rounded-none fixed inset-x-0 bottom-0 rounded-t-2xl transition-[height] duration-300 ease-out ${
          mobileDrawerOpen ? "h-[68vh]" : "h-[168px]"
        }`}
      >
        {/* Mobile Drawer Handle */}
        <button
          type="button"
          onClick={() => setMobileDrawerOpen((v) => !v)}
          className="lg:hidden w-full flex items-center justify-between px-4 pt-2.5 pb-1 text-[11px] text-[var(--text-tertiary)] cursor-pointer"
        >
          <span className="font-medium text-[var(--text-secondary)]">
            {plan ? plan.title : dict.appName}
          </span>
          <span className="w-9 h-1 rounded-full bg-[var(--border-strong)]" />
          <span className="inline-flex items-center gap-1">
            {mobileDrawerOpen ? (
              <>
                <span>{dict.drawerCollapse}</span>
                <ChevronDown className="w-3.5 h-3.5" strokeWidth={1.5} />
              </>
            ) : (
              <>
                <span>{dict.drawerExpand}</span>
                <ChevronUp className="w-3.5 h-3.5" strokeWidth={1.5} />
              </>
            )}
          </span>
        </button>

        {/* Search & Bold Wordmark */}
        <SearchBar
          inputValue={inputValue}
          hasActivePlan={Boolean(plan)}
          locale={locale}
          theme={theme}
          loading={loading}
          onInputChange={setInputValue}
          onSubmit={(q) => {
            setInputValue(q);
            void fetchPlan(q, locale, undefined, corridorStyle);
          }}
          onClearAll={handleClearAll}
          onLocaleChange={handleLocaleChange}
          onThemeToggle={() =>
            writeTheme(theme === "light" ? "dark" : "light")
          }
        />

        {/* Error Banner */}
        {error && (
          <div className="mx-4 mt-3 px-3 py-2 rounded-xl border border-[var(--border-strong)] bg-[var(--surface)] flex items-start gap-2 text-[12px] text-[var(--text-primary)]">
            <AlertCircle
              className="w-4 h-4 shrink-0 mt-0.5 text-[#DC2626]"
              strokeWidth={1.5}
            />
            <span>{error}</span>
          </div>
        )}

        {/* CLEAN BLANK DEFAULT STATE (Before Any Search) */}
        {!plan && !loading && (
          <div className="flex-1 flex flex-col justify-center px-6 py-8">
            <h1 className="text-[19px] font-semibold tracking-[-0.025em] text-[var(--text-primary)]">
              {dict.emptyStateTitle}
            </h1>
            <p className="mt-2 text-[13px] leading-relaxed text-[var(--text-secondary)]">
              {dict.emptyStateBody}
            </p>
          </div>
        )}

        {/* LOADING SKELETON WHEN NO PLAN YET */}
        {!plan && loading && (
          <div className="flex-1 overflow-y-auto px-4 py-4 space-y-2.5">
            {Array.from({ length: 6 }).map((_, idx) => (
              <div
                key={idx}
                className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3.5 animate-pulse"
              >
                <div className="h-3 w-24 rounded bg-[var(--surface-muted)] mb-2.5" />
                <div className="h-4 w-48 rounded bg-[var(--surface-muted)] mb-2" />
                <div className="h-3 w-full rounded bg-[var(--surface-muted)]" />
              </div>
            ))}
          </div>
        )}

        {/* ACTIVE PLAN CONTENT — Single unified scrollable column so places are NEVER squished off-screen! */}
        {plan && (
          <div className="flex-1 min-h-0 overflow-y-auto trails-scroll flex flex-col">
            <div className="px-4 py-3 border-b border-[var(--border)] bg-[var(--bg)] shrink-0">
              <div className="flex items-center justify-between gap-2 mb-1">
                <span className="inline-flex items-center gap-1.5 text-[10.5px] uppercase tracking-[0.08em] text-[var(--text-tertiary)] font-medium">
                  {plan.mode === "route" ? (
                    <RouteIcon className="w-3 h-3" strokeWidth={1.5} />
                  ) : (
                    <MapIcon className="w-3 h-3" strokeWidth={1.5} />
                  )}
                  {plan.mode === "route" ? dict.modeRoute : dict.modeDestination}
                </span>
                <span className="font-mono text-[11px] text-[var(--text-tertiary)]">
                  {basePlaces.length} {dict.stopsLabel.toLowerCase()}
                </span>
              </div>

              <h1 className="text-[20px] font-semibold tracking-[-0.025em] text-[var(--text-primary)] leading-tight">
                {plan.title}
              </h1>
              <p className="mt-1 text-[12.5px] text-[var(--text-secondary)] leading-relaxed">
                {plan.subtitle}
              </p>

              {/* SINGLE DESTINATION: Interactive Multi-Day x Pace x Topic Combo Route Builder */}
              {plan.mode === "destination" && (
                <div className="mt-3 space-y-2.5">
                  {/* Free Explore vs Interactive Route Builder Switch */}
                  <div className="grid grid-cols-2 gap-1 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-1">
                    <button
                      type="button"
                      onClick={() => {
                        setTrailBuilderActive(false);
                        setShowLegs(false);
                        setSelectedPlaceId(null);
                      }}
                      className={`py-1.5 px-2 rounded-lg text-[11.5px] font-medium transition-colors cursor-pointer ${
                        !trailBuilderActive
                          ? "bg-[var(--accent)] text-[var(--accent-fg)]"
                          : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {dict.freeExploreLabel} ({plan.places.length})
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setTrailBuilderActive(true);
                        setActiveCategory("all");
                        setSelectedPlaceId(null);
                      }}
                      className={`py-1.5 px-2 rounded-lg text-[11.5px] font-medium transition-colors cursor-pointer ${
                        trailBuilderActive
                          ? "bg-[var(--accent)] text-[var(--accent-fg)]"
                          : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {dict.routeBuilderLabel}
                    </button>
                  </div>

                  {trailBuilderActive && (
                    <div className="space-y-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-2.5">
                      {/* Days (1 / 2 / 3) + Pace (Low / Medium / High) */}
                      <div className="grid grid-cols-2 gap-2">
                        <div className="flex items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--bg)] p-0.5">
                          {([1, 2, 3] as TrailDays[]).map((d) => (
                            <button
                              key={d}
                              type="button"
                              onClick={() => setTrailDays(d)}
                              className={`flex-1 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
                                trailDays === d
                                  ? "bg-[var(--accent)] text-[var(--accent-fg)]"
                                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                              }`}
                            >
                              {dict.daysLabel[d]}
                            </button>
                          ))}
                        </div>

                        <div className="flex items-center gap-1 rounded-lg border border-[var(--border)] bg-[var(--bg)] p-0.5">
                          {(["low", "medium", "high"] as TrailPace[]).map(
                            (p) => (
                              <button
                                key={p}
                                type="button"
                                onClick={() => setTrailPace(p)}
                                className={`flex-1 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer ${
                                  trailPace === p
                                    ? "bg-[var(--accent)] text-[var(--accent-fg)]"
                                    : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                                }`}
                              >
                                {dict.paceLabel[p]}
                              </button>
                            )
                          )}
                        </div>
                      </div>

                      {/* Multi-Select Topic & Topic Combo Pills (Drag/Wheel Scrollable, Zero Arrow Buttons) */}
                      <HorizontalScroller ariaLabel={dict.topicsLabel}>
                        <button
                          type="button"
                          onClick={() => setTrailTopics([])}
                          className={`px-2 py-1 rounded-md text-[11px] border shrink-0 transition-colors cursor-pointer ${
                            trailTopics.length === 0
                              ? "bg-[var(--accent)] text-[var(--accent-fg)] border-[var(--accent)] font-medium"
                              : "bg-[var(--bg)] text-[var(--text-secondary)] border-[var(--border)] hover:text-[var(--text-primary)]"
                          }`}
                        >
                          {dict.allTopicsLabel}
                        </button>
                        {CATEGORIES.map((cat) => {
                          const selected = trailTopics.includes(cat.id);
                          return (
                            <button
                              key={cat.id}
                              type="button"
                              onClick={() => toggleTopic(cat.id)}
                              className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-md text-[11px] border shrink-0 transition-colors cursor-pointer ${
                                selected
                                  ? "bg-[var(--accent)] text-[var(--accent-fg)] border-[var(--accent)] font-medium"
                                  : "bg-[var(--bg)] text-[var(--text-secondary)] border-[var(--border)] hover:text-[var(--text-primary)]"
                              }`}
                            >
                              <span
                                className="w-1.5 h-1.5 rounded-full shrink-0"
                                style={{ backgroundColor: cat.color }}
                              />
                              <span>{cat.shortLabel[locale]}</span>
                            </button>
                          );
                        })}
                      </HorizontalScroller>

                      {/* 4-Mode Multimodal Transport Switcher */}
                      <div className="grid grid-cols-4 gap-1 rounded-lg border border-[var(--border)] bg-[var(--bg)] p-0.5">
                        {cityModeButtons.map(({ mode, icon }) => {
                          const active = cityTransportMode === mode;
                          return (
                            <button
                              key={mode}
                              type="button"
                              onClick={() => {
                                setCityTransportMode(mode);
                                if (mode === "transit") setShowLegs(true);
                              }}
                              className={`flex flex-col items-center justify-center gap-0.5 py-1 px-1 rounded-md text-[10px] transition-colors cursor-pointer ${
                                active
                                  ? "bg-[var(--accent)] text-[var(--accent-fg)] font-medium"
                                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                              }`}
                            >
                              {icon}
                              <span className="truncate max-w-full">
                                {dict.cityTransportLabels[mode]}
                              </span>
                            </button>
                          );
                        })}
                      </div>

                      {/* Telemetry + Transparent Speed Basis */}
                      {activeCityTrail && (
                        <>
                          <div className="grid grid-cols-3 gap-1.5">
                            <div className="rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2 py-1">
                              <div className="flex items-center gap-1 text-[9.5px] uppercase tracking-[0.06em] text-[var(--text-tertiary)]">
                                <Milestone className="w-2.5 h-2.5" strokeWidth={1.5} />
                                <span>{dict.distanceLabel}</span>
                              </div>
                              <div className="font-mono text-[12px] font-medium text-[var(--text-primary)] flex items-center gap-1">
                                {formatDistance(activeCityTrail.distanceKm)}
                                {trailGeoLoading && (
                                  <Loader2 className="w-3 h-3 animate-spin text-[var(--text-tertiary)]" />
                                )}
                              </div>
                            </div>
                            <div className="rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2 py-1">
                              <div className="flex items-center gap-1 text-[9.5px] uppercase tracking-[0.06em] text-[var(--text-tertiary)]">
                                <Clock className="w-2.5 h-2.5" strokeWidth={1.5} />
                                <span>{dict.durationLabel}</span>
                              </div>
                              <div className="font-mono text-[12px] font-medium text-[var(--text-primary)]">
                                {formatDuration(
                                  activeCityTrail.durationMinutes,
                                  locale
                                )}
                              </div>
                            </div>
                            <div className="rounded-lg border border-[var(--border)] bg-[var(--bg)] px-2 py-1">
                              <div className="text-[9.5px] uppercase tracking-[0.06em] text-[var(--text-tertiary)]">
                                {dict.stopsLabel}
                              </div>
                              <div className="font-mono text-[12px] font-medium text-[var(--text-primary)]">
                                {activeCityTrail.stopIds.length}
                              </div>
                            </div>
                          </div>

                          <div className="flex items-center justify-between gap-2 text-[10.5px] text-[var(--text-secondary)] pt-0.5">
                            <div className="flex items-center gap-1 min-w-0">
                              <Info
                                className="w-3 h-3 shrink-0 text-[var(--text-tertiary)]"
                                strokeWidth={1.5}
                              />
                              <span className="truncate font-mono text-[10px]">
                                {activeCityTrail.speedBasis}
                              </span>
                            </div>
                            {activeLegs.length > 0 && (
                              <button
                                type="button"
                                onClick={() => setShowLegs((v) => !v)}
                                className="shrink-0 font-medium text-[var(--text-primary)] hover:underline cursor-pointer"
                              >
                                {showLegs
                                  ? dict.legsToggleClose
                                  : dict.legsToggleOpen}
                              </button>
                            )}
                          </div>
                        </>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* INTERCITY 2+ STOPS UNIFIED END-TO-END ROUTE & GUIDE MODE */}
              {plan.mode === "route" && plan.route && (
                <div className="mt-3 space-y-2.5">
                  {/* Top: 3-Mode Route & Guide Selector (1. Direkt / 2. Detaylı / 3. Geze Tozma) */}
                  <div>
                    <div className="text-[10px] uppercase tracking-[0.08em] text-[var(--text-tertiary)] mb-1.5">
                      {dict.corridorStyleHeading}
                    </div>
                    <div className="grid grid-cols-3 gap-1 rounded-xl border border-[var(--border)] bg-[var(--surface)] p-1">
                      {(
                        ["direct", "detailed", "wander"] as CorridorStyle[]
                      ).map((style) => {
                        const active = corridorStyle === style;
                        return (
                          <button
                            key={style}
                            type="button"
                            onClick={() => handleCorridorStyleChange(style)}
                            className={`flex flex-col items-center justify-center rounded-lg px-1.5 py-1.5 text-center transition-colors cursor-pointer ${
                              active
                                ? "bg-[var(--accent)] text-[var(--accent-fg)]"
                                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                            }`}
                          >
                            <span className="text-[11px] font-semibold leading-tight truncate max-w-full">
                              {dict.corridorStyleLabels[style]}
                            </span>
                            <span
                              className={`mt-0.5 text-[9.5px] leading-tight truncate max-w-full ${
                                active ? "opacity-85" : "text-[var(--text-tertiary)]"
                              }`}
                            >
                              {dict.corridorStyleHints[style]}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                    <p className="mt-1.5 text-[11px] leading-snug text-[var(--text-tertiary)]">
                      {dict.corridorStyleDescriptions[corridorStyle]}
                    </p>
                  </div>

                  {/* Alternative Routes for the Selected Mode */}
                  {plan.route.alternatives.length >= 1 && (
                    <div>
                      <div className="flex items-center justify-between gap-2 mb-1.5">
                        <span className="text-[10px] uppercase tracking-[0.08em] text-[var(--text-tertiary)]">
                          {dict.routesHeading}
                        </span>
                        <span className="font-mono text-[10px] text-[var(--text-tertiary)]">
                          {dict.alternativesCountBadge(
                            plan.route.alternatives.length
                          )}
                        </span>
                      </div>
                      <HorizontalScroller
                        ariaLabel={dict.routesHeading}
                        contentClassName="flex items-stretch gap-1.5"
                      >
                        {plan.route.alternatives.map((alt, idx) => {
                          const active =
                            !isCustomMixed && idx === plan.route?.activeRouteIndex;
                          const modes: SegmentMode[] =
                            alt.modeCombo && alt.modeCombo.length > 0
                              ? alt.modeCombo
                              : ["drive"];
                          const routeTitle =
                            alt.title || dict.routeLabels[alt.labelKey];
                          const altStageCount = alt.stages?.length;
                          const altStopCount = alt.places?.length;

                          return (
                            <button
                              key={alt.id}
                              type="button"
                              onClick={() => handleSelectAlternativeRoute(idx)}
                              className={`shrink-0 text-left rounded-lg border px-2.5 py-1.5 transition-colors cursor-pointer min-w-[168px] max-w-[235px] ${
                                active
                                  ? "bg-[var(--accent)] text-[var(--accent-fg)] border-[var(--accent)]"
                                  : "bg-[var(--surface)] text-[var(--text-primary)] border-[var(--border)] hover:border-[var(--border-strong)]"
                              }`}
                            >
                              <div className="text-[11.5px] font-semibold truncate">
                                {routeTitle}
                              </div>
                              <div
                                className={`mt-0.5 flex items-center gap-1 text-[10px] truncate ${
                                  active
                                    ? "opacity-85"
                                    : "text-[var(--text-secondary)]"
                                }`}
                              >
                                <span className="inline-flex items-center gap-0.5 shrink-0">
                                  {modes.map((m) => (
                                    <SegmentIcon key={m} mode={m} />
                                  ))}
                                </span>
                                <span className="truncate">
                                  {altStageCount && altStopCount
                                    ? locale === "tr"
                                      ? `${altStageCount} bölge · ${altStopCount} durak`
                                      : `${altStageCount} stages · ${altStopCount} stops`
                                    : modes
                                        .map((m) => dict.segmentModeLabels[m])
                                        .join(" + ")}
                                </span>
                              </div>
                              <div
                                className={`mt-1 font-mono text-[10px] ${
                                  active
                                    ? "opacity-90"
                                    : "text-[var(--text-tertiary)]"
                                }`}
                              >
                                {formatDistance(alt.distanceKm)} ·{" "}
                                {formatDuration(alt.durationMinutes, locale)}
                              </div>
                            </button>
                          );
                        })}
                      </HorizontalScroller>
                    </div>
                  )}

                  {/* Per-Segment / Branch Route Customization ("Rota Özelleştir") */}
                  {branchAnalysis && branchAnalysis.slots.length > 0 && (
                    <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] p-2.5">
                      <div className="flex items-center justify-between gap-2 mb-1.5">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="text-[10px] font-semibold uppercase tracking-[0.08em] text-[var(--text-primary)]">
                            {locale === "tr"
                              ? "Rota Özelleştir (Parça Seçimi)"
                              : "Customize Route Segments"}
                          </span>
                          {isCustomMixed && (
                            <span className="px-1.5 py-0.5 rounded bg-[var(--accent)] text-[var(--accent-fg)] text-[9px] font-semibold">
                              {locale === "tr" ? "Özel" : "Custom"}
                            </span>
                          )}
                        </div>
                        {isCustomMixed && (
                          <button
                            type="button"
                            onClick={() => setBranchChoices({})}
                            className="text-[10px] font-medium text-[var(--text-secondary)] hover:text-[var(--text-primary)] underline underline-offset-2 cursor-pointer"
                          >
                            {locale === "tr" ? "Sıfırla" : "Reset"}
                          </button>
                        )}
                      </div>
                      <p className="text-[10.5px] text-[var(--text-tertiary)] mb-2 leading-snug">
                        {locale === "tr"
                          ? "Aşağıdan veya haritadaki kesikli parçalara tıklayarak her bölümü ayrı seçebilirsin."
                          : "Pick each segment below or click any dashed branch directly on the map."}
                      </p>
                      <div className="space-y-1.5">
                        {branchAnalysis.slots.map((slot, idx) => {
                          const selectedAlt =
                            branchChoices[slot.slotIndex] ??
                            plan.route!.activeRouteIndex;
                          return (
                            <div
                              key={slot.slotIndex}
                              className="rounded-md bg-[var(--surface-muted)]/60 px-2 py-1.5"
                            >
                              <div className="text-[10.5px] font-medium text-[var(--text-secondary)] mb-1 truncate">
                                <span className="font-mono text-[var(--text-tertiary)] mr-1">
                                  {idx + 1}.
                                </span>
                                {slot.fromName} → {slot.toName}
                              </div>
                              <div className="flex flex-wrap gap-1">
                                {slot.branches.map((branch) => {
                                  const picked =
                                    branch.sourceAltIndex === selectedAlt;
                                  return (
                                    <button
                                      key={`${slot.slotIndex}-${branch.sourceAltIndex}`}
                                      type="button"
                                      onClick={() =>
                                        handleSelectRouteBranch(
                                          slot.slotIndex,
                                          branch.sourceAltIndex
                                        )
                                      }
                                      className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[10.5px] transition-colors cursor-pointer ${
                                        picked
                                          ? "bg-[var(--accent)] text-[var(--accent-fg)] border-[var(--accent)] font-semibold"
                                          : "bg-[var(--surface)] text-[var(--text-secondary)] border-[var(--border)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                                      }`}
                                    >
                                      <span className="truncate max-w-[140px]">
                                        {branch.label}
                                      </span>
                                      <span
                                        className={`font-mono text-[9.5px] ${
                                          picked
                                            ? "opacity-85"
                                            : "text-[var(--text-tertiary)]"
                                        }`}
                                      >
                                        {formatDistance(branch.distanceKm)}
                                      </span>
                                    </button>
                                  );
                                })}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* Stitched In-City & Stage Quick-Zoom Bar */}
                  {plan.route.cityLoops && plan.route.cityLoops.length > 0 && (
                    <div>
                      <div className="text-[10px] uppercase tracking-[0.08em] text-[var(--text-tertiary)] mb-1.5">
                        {dict.cityLoopsHeading}
                      </div>
                      <HorizontalScroller
                        ariaLabel={dict.cityLoopsHeading}
                        contentClassName="flex items-center gap-1.5"
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setFocusedCityLoopName(null);
                            setShowLegs(false);
                          }}
                          className={`shrink-0 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px] font-medium transition-colors cursor-pointer ${
                            !focusedCityLoopName
                              ? "bg-[var(--accent)] text-[var(--accent-fg)] border-[var(--accent)]"
                              : "bg-[var(--surface)] text-[var(--text-secondary)] border-[var(--border)] hover:text-[var(--text-primary)]"
                          }`}
                        >
                          <RouteIcon className="w-3 h-3" strokeWidth={1.6} />
                          <span>{dict.fullRouteLabel}</span>
                        </button>
                        {plan.route.cityLoops.map((loop) => {
                          const active = focusedCityLoopName === loop.cityName;
                          const hasMetro = loop.segments.some(
                            (s) => s.mode === "metro" || s.mode === "tram"
                          );
                          return (
                            <button
                              key={loop.cityName}
                              type="button"
                              onClick={() => {
                                setFocusedCityLoopName(loop.cityName);
                                setActiveCategory("all");
                                setShowLegs(true);
                                setSelectedPlaceId(null);
                              }}
                              className={`shrink-0 inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border text-[11px] font-medium transition-colors cursor-pointer ${
                                active
                                  ? "bg-[var(--accent)] text-[var(--accent-fg)] border-[var(--accent)]"
                                  : "bg-[var(--surface)] text-[var(--text-primary)] border-[var(--border)] hover:border-[var(--border-strong)]"
                              }`}
                            >
                              <Footprints className="w-3 h-3 shrink-0" strokeWidth={1.6} />
                              {hasMetro && (
                                <TrainFront className="w-3 h-3 shrink-0" strokeWidth={1.6} />
                              )}
                              <span>{loop.cityName}</span>
                              <span
                                className={`font-mono text-[10px] ${
                                  active ? "opacity-85" : "text-[var(--text-tertiary)]"
                                }`}
                              >
                                {loop.placeIds.length}
                              </span>
                            </button>
                          );
                        })}
                      </HorizontalScroller>
                    </div>
                  )}

                  <div className="grid grid-cols-3 gap-2">
                    <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5">
                      <div className="flex items-center gap-1 text-[10px] uppercase tracking-[0.06em] text-[var(--text-tertiary)]">
                        <Milestone className="w-3 h-3" strokeWidth={1.5} />
                        <span>{dict.distanceLabel}</span>
                      </div>
                      <div className="mt-0.5 font-mono text-[13px] font-medium text-[var(--text-primary)]">
                        {formatDistance(
                          activeCityLoop
                            ? activeCityLoop.distanceKm
                            : plan.route.distanceKm
                        )}
                      </div>
                    </div>

                    <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5">
                      <div className="flex items-center gap-1 text-[10px] uppercase tracking-[0.06em] text-[var(--text-tertiary)]">
                        <Clock className="w-3 h-3" strokeWidth={1.5} />
                        <span>{dict.durationLabel}</span>
                      </div>
                      <div className="mt-0.5 font-mono text-[13px] font-medium text-[var(--text-primary)]">
                        {formatDuration(
                          activeCityLoop
                            ? activeCityLoop.durationMinutes
                            : plan.route.durationMinutes,
                          locale
                        )}
                      </div>
                    </div>

                    <div className="rounded-lg border border-[var(--border)] bg-[var(--surface)] px-2.5 py-1.5">
                      <div className="text-[10px] uppercase tracking-[0.06em] text-[var(--text-tertiary)]">
                        {dict.stopsLabel}
                      </div>
                      <div className="mt-0.5 font-mono text-[13px] font-medium text-[var(--text-primary)]">
                        {basePlaces.length}
                      </div>
                    </div>
                  </div>

                  {plan.route.speedBasis && (
                    <div className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[11px] text-[var(--text-secondary)]">
                      <div className="flex items-center gap-1.5 min-w-0">
                        <Info
                          className="w-3.5 h-3.5 shrink-0 text-[var(--text-tertiary)]"
                          strokeWidth={1.5}
                        />
                        <span className="truncate font-mono text-[10.5px]">
                          {activeCityLoop
                            ? activeCityLoop.speedBasis
                            : plan.route.speedBasis}
                        </span>
                      </div>
                      {activeLegs.length > 1 && (
                        <button
                          type="button"
                          onClick={() => setShowLegs((v) => !v)}
                          className="shrink-0 text-[11px] font-medium text-[var(--text-primary)] hover:underline cursor-pointer"
                        >
                          {showLegs ? dict.legsToggleClose : dict.legsToggleOpen}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              )}

              {/* Collapsible Step-by-Step Multimodal Leg Breakdown */}
              {showLegs && activeLegs.length > 0 && (
                <div className="mt-2.5 max-h-48 overflow-y-auto trails-scroll rounded-xl border border-[var(--border)] bg-[var(--surface)] divide-y divide-[var(--border)]">
                  {activeLegs.map((leg) => (
                    <div key={leg.id} className="px-3 py-2 text-[11.5px]">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5 min-w-0">
                          {leg.dayNumber !== undefined && trailDays > 1 && (
                            <span className="font-mono text-[9.5px] px-1 py-0.5 rounded bg-[var(--surface-muted)] text-[var(--text-secondary)] shrink-0">
                              {dict.dayPrefix(leg.dayNumber)}
                            </span>
                          )}
                          <span
                            className="w-2 h-2 rounded-full shrink-0"
                            style={{
                              backgroundColor:
                                leg.context === "city" && leg.mode === "walk"
                                  ? "#D97706"
                                  : SEGMENT_COLOR_MAP[leg.mode],
                            }}
                          />
                          <SegmentIcon mode={leg.mode} />
                          <span className="font-medium text-[var(--text-primary)] truncate">
                            {dict.segmentModeLabels[leg.mode]}
                          </span>
                          <span className="text-[var(--text-tertiary)] truncate">
                            {leg.fromLabel} → {leg.toLabel}
                          </span>
                        </div>
                        <span className="font-mono text-[10.5px] text-[var(--text-secondary)] shrink-0">
                          {formatDistance(leg.distanceKm)} ·{" "}
                          {formatDuration(leg.durationMinutes, locale)}
                        </span>
                      </div>

                      {leg.boardingStation && leg.alightingStation && (
                        <div className="mt-1 pl-4 text-[10.5px] text-[var(--text-secondary)]">
                          {dict.boardLabel}:{" "}
                          <strong>{leg.boardingStation}</strong> →{" "}
                          {dict.alightLabel}:{" "}
                          <strong>{leg.alightingStation}</strong>{" "}
                          <span className="font-mono text-[10px] text-[var(--text-tertiary)]">
                            ({leg.speedKmh} km/sa)
                          </span>
                        </div>
                      )}

                      {leg.altWalkMinutes !== undefined && (
                        <div className="mt-0.5 pl-4 text-[10.5px] text-[var(--text-tertiary)]">
                          {dict.walkAlternativeNote(
                            leg.altWalkMinutes,
                            leg.altWalkPlacesCount ?? 0
                          )}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            {/* Category Filter Bar (sticky while scrolling places) */}
            <div className="sticky top-0 z-20 bg-[var(--bg)] shrink-0">
              <CategoryTabs
                activeCategory={activeCategory}
                locale={locale}
                counts={categoryCounts}
                totalCount={basePlaces.length}
                onSelect={(cat) => {
                  setActiveCategory(cat);
                  setSelectedPlaceId(null);
                  setHoveredPlaceId(null);
                  setVisibleLimit(PAGE_SIZE);
                }}
              />
            </div>

            {/* Places / End-to-End Stage Guide List */}
            <div className="px-4 py-3 space-y-2.5">
              {loading ? (
                <div className="space-y-2.5" aria-busy="true">
                  {Array.from({ length: 6 }).map((_, idx) => (
                    <div
                      key={idx}
                      className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-3.5 animate-pulse"
                    >
                      <div className="h-3 w-24 rounded bg-[var(--surface-muted)] mb-2.5" />
                      <div className="h-4 w-48 rounded bg-[var(--surface-muted)] mb-2" />
                      <div className="h-3 w-full rounded bg-[var(--surface-muted)] mb-1.5" />
                      <div className="h-3 w-4/5 rounded bg-[var(--surface-muted)]" />
                    </div>
                  ))}
                </div>
              ) : renderedPlaces.length === 0 ? (
                <div className="rounded-xl border border-[var(--border)] bg-[var(--surface)] p-6 text-center text-[12.5px] text-[var(--text-secondary)]">
                  {dict.emptyCategory}
                </div>
              ) : groupedRouteStages ? (
                <div className="space-y-3">
                  {groupedRouteStages.map(
                    ({ stage, stagePlaces, canFocusLoop }, sIdx) => (
                      <div key={stage.id} className="space-y-2">
                        {/* Stage Header Banner */}
                        <div className="rounded-xl border border-[var(--border-strong)] bg-[var(--surface-muted)] px-3 py-2.5">
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2 min-w-0">
                              <span className="inline-flex items-center justify-center w-5 h-5 rounded-full bg-[var(--accent)] text-[var(--accent-fg)] font-mono text-[10.5px] font-semibold shrink-0">
                                {sIdx + 1}
                              </span>
                              <h2 className="text-[14px] font-semibold text-[var(--text-primary)] truncate">
                                {stage.name}
                              </h2>
                              <span className="px-1.5 py-0.5 rounded-md border border-[var(--border)] bg-[var(--surface)] text-[10px] font-medium text-[var(--text-secondary)] shrink-0">
                                {dict.stageRoleLabels[stage.role]}
                              </span>
                            </div>

                            {canFocusLoop && (
                              <button
                                type="button"
                                onClick={() => {
                                  setFocusedCityLoopName(stage.name);
                                  setShowLegs(true);
                                  setSelectedPlaceId(null);
                                }}
                                className="shrink-0 inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-[var(--border)] bg-[var(--surface)] hover:border-[var(--text-primary)] text-[10.5px] font-medium text-[var(--text-primary)] transition-colors cursor-pointer"
                              >
                                <Footprints className="w-3 h-3" strokeWidth={1.6} />
                                <span>{dict.focusStageMapLabel}</span>
                              </button>
                            )}
                          </div>

                          <p className="mt-1 text-[11.5px] text-[var(--text-secondary)]">
                            {stage.subtitle}
                          </p>

                          {stage.cityRouteDistanceKm > 0 && (
                            <div className="mt-1 font-mono text-[10.5px] text-[var(--text-tertiary)]">
                              {dict.cityTourStatsLabel(
                                stagePlaces.length,
                                stage.cityRouteDistanceKm,
                                stage.cityRouteDurationMinutes
                              )}
                            </div>
                          )}
                        </div>

                        {/* Ordered Stop Cards Inside Stage (with Simple Theme-Matched Transit Strip ONLY When Needed!) */}
                        <div className="space-y-2 pl-2 border-l-2 border-[var(--border)]">
                          {stagePlaces.map((place, pIdx) => (
                            <div key={place.id} className="space-y-1.5">
                              {place.arrivalTransit && (
                                <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-[var(--border)] bg-[var(--surface-muted)] text-[10.5px] text-[var(--text-secondary)] max-w-full">
                                  <span
                                    className="w-2 h-2 rounded-full shrink-0"
                                    style={{
                                      backgroundColor:
                                        SEGMENT_COLOR_MAP[
                                          place.arrivalTransit.mode
                                        ],
                                    }}
                                  />
                                  <SegmentIcon mode={place.arrivalTransit.mode} />
                                  <span className="font-medium text-[var(--text-primary)] shrink-0">
                                    {
                                      dict.segmentModeLabels[
                                        place.arrivalTransit.mode
                                      ]
                                    }
                                  </span>
                                  <span className="truncate">
                                    {place.arrivalTransit.fromStation} →{" "}
                                    {place.arrivalTransit.toStation}
                                  </span>
                                  <span className="font-mono text-[10px] text-[var(--text-tertiary)] shrink-0">
                                    ·{" "}
                                    {formatDuration(
                                      place.arrivalTransit.durationMinutes,
                                      locale
                                    )}
                                  </span>
                                </div>
                              )}
                              <ItineraryCard
                                place={place}
                                index={pIdx}
                                mode={plan.mode}
                                locale={locale}
                                isSelected={selectedPlaceId === place.id}
                                isHovered={hoveredPlaceId === place.id}
                                cardRef={(node) => setCardRef(place.id, node)}
                                onSelect={handleSelectFromList}
                                onHover={(p) =>
                                  setHoveredPlaceId(p ? p.id : null)
                                }
                              />
                            </div>
                          ))}
                        </div>

                        {/* Zero-Gap End-to-End Intercity Connector Strip */}
                        {stage.nextIntercityLeg && (
                          <div className="my-2 ml-2 pl-3 py-2 pr-3 rounded-lg border border-dashed border-[var(--border-strong)] bg-[var(--surface)] flex items-center justify-between gap-2 text-[11px]">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <span className="inline-flex items-center gap-0.5 text-[var(--text-primary)] shrink-0">
                                {stage.nextIntercityLeg.modes.map((m) => (
                                  <SegmentIcon key={m} mode={m} />
                                ))}
                              </span>
                              <span className="text-[var(--text-secondary)] truncate">
                                <strong className="font-medium text-[var(--text-primary)]">
                                  {stage.nextIntercityLeg.fromStopName}
                                </strong>{" "}
                                →{" "}
                                <strong className="font-medium text-[var(--text-primary)]">
                                  {stage.nextIntercityLeg.toStopName}
                                </strong>{" "}
                                <span className="text-[var(--text-tertiary)]">
                                  ({stage.nextIntercityLeg.toStageName})
                                </span>
                              </span>
                            </div>
                            <span className="font-mono text-[10.5px] font-medium text-[var(--text-primary)] shrink-0">
                              {formatDistance(
                                stage.nextIntercityLeg.distanceKm
                              )}{" "}
                              ·{" "}
                              {formatDuration(
                                stage.nextIntercityLeg.durationMinutes,
                                locale
                              )}
                            </span>
                          </div>
                        )}
                      </div>
                    )
                  )}
                </div>
              ) : (
                <>
                  {renderedPlaces.map((place, index) => (
                    <ItineraryCard
                      key={place.id}
                      place={place}
                      index={index}
                      mode={plan.mode}
                      locale={locale}
                      isSelected={selectedPlaceId === place.id}
                      isHovered={hoveredPlaceId === place.id}
                      cardRef={(node) => setCardRef(place.id, node)}
                      onSelect={handleSelectFromList}
                      onHover={(p) => setHoveredPlaceId(p ? p.id : null)}
                    />
                  ))}

                  {remainingCount > 0 && (
                    <button
                      type="button"
                      onClick={() =>
                        setVisibleLimit((prev) => prev + PAGE_SIZE)
                      }
                      className="w-full py-2.5 rounded-xl border border-[var(--border)] bg-[var(--surface)] hover:border-[var(--border-strong)] text-[12px] font-medium text-[var(--text-primary)] transition-colors cursor-pointer"
                    >
                      {dict.loadMore(remainingCount)}
                    </button>
                  )}
                </>
              )}
            </div>
          </div>
        )}
      </aside>

      {/* DRAGGABLE DESKTOP SIDEBAR RESIZE HANDLE */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={dict.resizeSidebarLabel}
        onPointerDown={() => setIsResizing(true)}
        className={`hidden lg:flex order-2 z-30 w-1.5 -ml-[3px] shrink-0 cursor-col-resize items-center justify-center group transition-colors ${
          isResizing
            ? "bg-[var(--border-strong)]"
            : "hover:bg-[var(--border)]"
        }`}
      >
        <div
          className={`w-[2px] h-10 rounded-full transition-colors ${
            isResizing
              ? "bg-[var(--text-primary)]"
              : "bg-transparent group-hover:bg-[var(--text-tertiary)]"
          }`}
        />
      </div>

      {/* FULL-BLEED VECTOR MAP WITH GLOBAL WORLDWIDE TRANSIT OVERLAY */}
      <section className="order-1 lg:order-3 flex-1 relative w-full h-full min-w-0 min-h-0">
        <TravelMap
          plan={plan}
          visiblePlaces={visiblePlaces}
          activeCityTrail={activeCityTrail}
          activeCityLoop={activeCityLoop}
          cityTransportMode={cityTransportMode}
          selectedPlaceId={selectedPlaceId}
          hoveredPlaceId={hoveredPlaceId}
          theme={theme}
          locale={locale}
          onSelectPlace={handleSelectFromMap}
          onSelectAlternativeRoute={handleSelectAlternativeRoute}
          branchSlots={branchAnalysis?.slots}
          branchChoices={branchChoices}
          onSelectRouteBranch={handleSelectRouteBranch}
          onViewportApproach={handleViewportApproach}
        />
      </section>
    </main>
  );
}
