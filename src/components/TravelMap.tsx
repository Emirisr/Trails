"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import * as maplibregl from "maplibre-gl";
import {
  Bike,
  Car,
  Footprints,
  Maximize2,
  Minus,
  Plane,
  Plus,
  Route as RouteIcon,
  Ship,
  TrainFront,
  TramFront,
} from "lucide-react";
import {
  DICTIONARY,
  formatDistance,
  formatDuration,
  getCategoryLabel,
} from "@/lib/i18n";
import type { RouteBranchSlot } from "@/lib/route-composer";
import {
  CATEGORY_COLOR_MAP,
  SEGMENT_COLOR_MAP,
  type CityTransportMode,
  type ComputedCityTrail,
  type Locale,
  type RouteCityLoop,
  type RouteSegment,
  type SegmentMode,
  type ThemeMode,
  type TransitHub,
  type TransitKind,
  type TravelPlanResponse,
  type VerifiedPlace,
} from "@/types/travel";

if (typeof window !== "undefined") {
  maplibregl.setWorkerUrl("/maplibre-gl-worker.mjs");
}

const VECTOR_STYLES: Record<ThemeMode, string> = {
  light: "https://basemaps.cartocdn.com/gl/voyager-gl-style/style.json",
  dark: "https://basemaps.cartocdn.com/gl/dark-matter-gl-style/style.json",
};

function createFallbackRasterStyle(
  theme: ThemeMode
): maplibregl.StyleSpecification {
  const tileUrl =
    theme === "light"
      ? "https://a.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}@2x.png"
      : "https://a.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}@2x.png";

  return {
    version: 8,
    sources: {
      "carto-raster": {
        type: "raster",
        tiles: [
          tileUrl,
          tileUrl.replace("://a.", "://b."),
          tileUrl.replace("://a.", "://c."),
        ],
        tileSize: 256,
        attribution: "© OpenStreetMap contributors © CARTO",
      },
    },
    layers: [
      {
        id: "carto-raster-layer",
        type: "raster",
        source: "carto-raster",
      },
    ],
  };
}

const EMPTY_FC: GeoJSON.FeatureCollection = {
  type: "FeatureCollection",
  features: [],
};

const TRANSIT_COLOR_MAP: Record<TransitKind, string> = {
  metro: "#2563EB",
  tram: "#059669",
  train: "#475569",
  ferry: "#0891B2",
};

const TRANSIT_LETTER_MAP: Record<TransitKind, string> = {
  metro: "M",
  tram: "T",
  train: "R",
  ferry: "F",
};

const ALT_ROUTES_SOURCE_ID = "trails-alt-routes-source";
const ALT_ROUTES_HIT_LAYER_ID = "trails-alt-routes-hit";
const ALT_ROUTES_LAYER_ID = "trails-alt-routes-layer";

const SEGMENTS_SOLID_SOURCE_ID = "trails-seg-solid-source";
const SEGMENTS_SOLID_CASING_ID = "trails-seg-solid-casing";
const SEGMENTS_SOLID_LINE_ID = "trails-seg-solid-line";

const SEGMENTS_DASHED_SOURCE_ID = "trails-seg-dashed-source";
const SEGMENTS_DASHED_CASING_ID = "trails-seg-dashed-casing";
const SEGMENTS_DASHED_LINE_ID = "trails-seg-dashed-line";

const TERMINALS_SOURCE_ID = "trails-terminals-source";
const TERMINALS_LAYER_ID = "trails-terminals-layer";

const TRANSIT_SOURCE_ID = "trails-transit-source";
const TRANSIT_CIRCLE_LAYER_ID = "trails-transit-circle";
const TRANSIT_LABEL_LAYER_ID = "trails-transit-label";

const PLACES_SOURCE_ID = "trails-places-source";
const PLACES_HALO_LAYER_ID = "trails-places-halo";
const PLACES_DOT_LAYER_ID = "trails-places-dot";

const TRAIL_STOPS_SOURCE_ID = "trails-trail-stops-source";
const TRAIL_STOPS_CIRCLE_LAYER_ID = "trails-trail-stops-circle";
const TRAIL_STOPS_LABEL_LAYER_ID = "trails-trail-stops-label";

const PLACES_ACTIVE_LAYER_ID = "trails-places-active";

interface TravelMapProps {
  plan: TravelPlanResponse | null;
  visiblePlaces: VerifiedPlace[];
  activeCityTrail: ComputedCityTrail | null;
  activeCityLoop?: RouteCityLoop | null;
  cityTransportMode: CityTransportMode;
  selectedPlaceId: string | null;
  hoveredPlaceId: string | null;
  theme: ThemeMode;
  locale: Locale;
  onSelectPlace: (place: VerifiedPlace) => void;
  onSelectAlternativeRoute?: (routeIndex: number) => void;
  branchSlots?: RouteBranchSlot[];
  branchChoices?: Record<number, number>;
  onSelectRouteBranch?: (slotIndex: number, sourceAltIndex: number) => void;
  onViewportApproach?: (viewport: {
    zoom: number;
    minLng: number;
    minLat: number;
    maxLng: number;
    maxLat: number;
  }) => void;
}

function createPlacePopup(
  place: VerifiedPlace,
  locale: Locale,
  mode: TravelPlanResponse["mode"],
  stepNumber?: number
): HTMLElement {
  const dict = DICTIONARY[locale];
  const color = CATEGORY_COLOR_MAP[place.category];

  const root = document.createElement("div");

  const metaRow = document.createElement("div");
  metaRow.style.display = "flex";
  metaRow.style.alignItems = "center";
  metaRow.style.justifyContent = "space-between";
  metaRow.style.gap = "8px";
  metaRow.style.marginBottom = "4px";

  const catWrap = document.createElement("div");
  catWrap.style.display = "flex";
  catWrap.style.alignItems = "center";
  catWrap.style.gap = "6px";

  if (stepNumber !== undefined) {
    const stepBadge = document.createElement("span");
    stepBadge.textContent = String(stepNumber).padStart(2, "0");
    stepBadge.style.fontFamily = "var(--font-jetbrains-mono), monospace";
    stepBadge.style.fontSize = "10px";
    stepBadge.style.fontWeight = "600";
    stepBadge.style.padding = "1px 5px";
    stepBadge.style.borderRadius = "5px";
    stepBadge.style.backgroundColor = "var(--accent)";
    stepBadge.style.color = "var(--accent-fg)";
    catWrap.appendChild(stepBadge);
  }

  const dot = document.createElement("span");
  dot.style.width = "6px";
  dot.style.height = "6px";
  dot.style.borderRadius = "9999px";
  dot.style.backgroundColor = color;
  dot.style.flexShrink = "0";

  const catText = document.createElement("span");
  catText.textContent = getCategoryLabel(place.category, locale);
  catText.style.fontSize = "11px";
  catText.style.fontWeight = "500";
  catText.style.color = "var(--text-secondary)";

  catWrap.appendChild(dot);
  catWrap.appendChild(catText);
  metaRow.appendChild(catWrap);

  if (mode === "route" && place.detourKm !== undefined) {
    const badge = document.createElement("span");
    badge.textContent =
      place.detourKm < 0.8 ? dict.onRoute : dict.detourValue(place.detourKm);
    badge.style.fontFamily = "var(--font-jetbrains-mono), monospace";
    badge.style.fontSize = "10px";
    badge.style.color = "var(--text-secondary)";
    badge.style.padding = "1px 6px";
    badge.style.borderRadius = "6px";
    badge.style.border = "1px solid var(--border)";
    badge.style.background = "var(--surface-muted)";
    metaRow.appendChild(badge);
  }

  const title = document.createElement("div");
  title.textContent = place.name;
  title.style.fontSize = "13.5px";
  title.style.fontWeight = "600";
  title.style.letterSpacing = "-0.015em";
  title.style.color = "var(--text-primary)";
  title.style.marginBottom = "4px";

  const note = document.createElement("div");
  note.textContent = place.editorialNote;
  note.style.fontSize = "12px";
  note.style.lineHeight = "1.45";
  note.style.color = "var(--text-secondary)";

  const footer = document.createElement("div");
  footer.style.display = "flex";
  footer.style.alignItems = "center";
  footer.style.justifyContent = "space-between";
  footer.style.gap = "8px";
  footer.style.marginTop = "8px";
  footer.style.paddingTop = "6px";
  footer.style.borderTop = "1px solid var(--border)";
  footer.style.fontSize = "10.5px";
  footer.style.color = "var(--text-tertiary)";

  const addrSpan = document.createElement("span");
  addrSpan.textContent = place.address;
  addrSpan.style.overflow = "hidden";
  addrSpan.style.textOverflow = "ellipsis";
  addrSpan.style.whiteSpace = "nowrap";

  const urlParts: string[] = [place.name.trim()];
  const addrTrim = place.address?.trim();
  const cityTrim = place.city?.trim();
  const countryTrim = place.country?.trim();
  if (addrTrim && addrTrim.toLowerCase() !== place.name.trim().toLowerCase()) {
    urlParts.push(addrTrim);
  }
  if (cityTrim && !urlParts.some((p) => p.toLowerCase().includes(cityTrim.toLowerCase()))) {
    urlParts.push(cityTrim);
  }
  if (
    countryTrim &&
    !urlParts.some((p) => p.toLowerCase().includes(countryTrim.toLowerCase()))
  ) {
    urlParts.push(countryTrim);
  }
  const queryText = urlParts.join(", ");

  const mapsLink = document.createElement("a");
  mapsLink.href = `https://www.google.com/maps/search/${encodeURIComponent(
    queryText
  )}/@${place.latitude.toFixed(6)},${place.longitude.toFixed(6)},17z`;
  mapsLink.target = "_blank";
  mapsLink.rel = "noopener noreferrer";
  mapsLink.textContent = dict.openInMaps;
  mapsLink.style.color = "var(--text-primary)";
  mapsLink.style.fontWeight = "600";
  mapsLink.style.textDecoration = "underline";
  mapsLink.style.flexShrink = "0";

  footer.appendChild(addrSpan);
  footer.appendChild(mapsLink);

  root.appendChild(metaRow);
  root.appendChild(title);
  root.appendChild(note);
  root.appendChild(footer);
  return root;
}

function createTransitPopup(hub: TransitHub, locale: Locale): HTMLElement {
  const dict = DICTIONARY[locale];
  const root = document.createElement("div");

  const header = document.createElement("div");
  header.style.display = "flex";
  header.style.alignItems = "center";
  header.style.gap = "6px";
  header.style.marginBottom = "4px";

  const badge = document.createElement("span");
  badge.textContent = TRANSIT_LETTER_MAP[hub.kind];
  badge.style.width = "18px";
  badge.style.height = "18px";
  badge.style.borderRadius = "5px";
  badge.style.display = "inline-flex";
  badge.style.alignItems = "center";
  badge.style.justifyContent = "center";
  badge.style.fontSize = "10px";
  badge.style.fontWeight = "700";
  badge.style.color = "#FFFFFF";
  badge.style.backgroundColor = TRANSIT_COLOR_MAP[hub.kind];

  const kindLabel = document.createElement("span");
  kindLabel.textContent = dict.transitKindLabels[hub.kind];
  kindLabel.style.fontSize = "11px";
  kindLabel.style.color = "var(--text-secondary)";

  header.appendChild(badge);
  header.appendChild(kindLabel);

  const title = document.createElement("div");
  title.textContent = hub.name;
  title.style.fontSize = "13px";
  title.style.fontWeight = "600";
  title.style.color = "var(--text-primary)";

  const coords = document.createElement("div");
  coords.textContent = `${hub.latitude.toFixed(4)}, ${hub.longitude.toFixed(4)}`;
  coords.style.marginTop = "4px";
  coords.style.fontFamily = "var(--font-jetbrains-mono), monospace";
  coords.style.fontSize = "10px";
  coords.style.color = "var(--text-tertiary)";

  root.appendChild(header);
  root.appendChild(title);
  root.appendChild(coords);
  return root;
}

function ensureOverlayLayers(map: maplibregl.Map, theme: ThemeMode): void {
  const isLight = theme === "light";

  if (map.getSource(PLACES_SOURCE_ID)) return;

  map.addSource(ALT_ROUTES_SOURCE_ID, { type: "geojson", data: EMPTY_FC });
  map.addSource(SEGMENTS_SOLID_SOURCE_ID, { type: "geojson", data: EMPTY_FC });
  map.addSource(SEGMENTS_DASHED_SOURCE_ID, { type: "geojson", data: EMPTY_FC });
  map.addSource(TERMINALS_SOURCE_ID, { type: "geojson", data: EMPTY_FC });
  map.addSource(TRANSIT_SOURCE_ID, { type: "geojson", data: EMPTY_FC });
  map.addSource(PLACES_SOURCE_ID, { type: "geojson", data: EMPTY_FC });
  map.addSource(TRAIL_STOPS_SOURCE_ID, { type: "geojson", data: EMPTY_FC });

  // 1) Inactive Alternative Routes
  map.addLayer({
    id: ALT_ROUTES_HIT_LAYER_ID,
    type: "line",
    source: ALT_ROUTES_SOURCE_ID,
    layout: { "line-join": "round", "line-cap": "round" },
    paint: {
      "line-color": "#000000",
      "line-opacity": 0,
      "line-width": 16,
    },
  });

  map.addLayer({
    id: ALT_ROUTES_LAYER_ID,
    type: "line",
    source: ALT_ROUTES_SOURCE_ID,
    layout: { "line-join": "round", "line-cap": "round" },
    paint: {
      "line-color": isLight ? "#71717A" : "#A1A1AA",
      "line-width": 2.5,
      "line-opacity": 0.48,
      "line-dasharray": [2.5, 2],
    },
  });

  // 2) Active Solid Segments (drive, bike, metro, tram, train)
  map.addLayer({
    id: SEGMENTS_SOLID_CASING_ID,
    type: "line",
    source: SEGMENTS_SOLID_SOURCE_ID,
    layout: { "line-join": "round", "line-cap": "round" },
    paint: {
      "line-color": isLight ? "#FFFFFF" : "#0F1115",
      "line-width": 7,
      "line-opacity": 0.96,
    },
  });

  map.addLayer({
    id: SEGMENTS_SOLID_LINE_ID,
    type: "line",
    source: SEGMENTS_SOLID_SOURCE_ID,
    layout: { "line-join": "round", "line-cap": "round" },
    paint: {
      "line-color": ["get", "color"],
      "line-width": 3.8,
      "line-opacity": 0.98,
    },
  });

  // 3) Active Dashed Segments (ferry sea crossings in cyan, walk paths, flight arcs)
  map.addLayer({
    id: SEGMENTS_DASHED_CASING_ID,
    type: "line",
    source: SEGMENTS_DASHED_SOURCE_ID,
    layout: { "line-join": "round", "line-cap": "round" },
    paint: {
      "line-color": isLight ? "#FFFFFF" : "#0F1115",
      "line-width": 6.4,
      "line-opacity": 0.94,
    },
  });

  map.addLayer({
    id: SEGMENTS_DASHED_LINE_ID,
    type: "line",
    source: SEGMENTS_DASHED_SOURCE_ID,
    layout: { "line-join": "round", "line-cap": "round" },
    paint: {
      "line-color": ["get", "color"],
      "line-width": 3.6,
      "line-opacity": 0.98,
      "line-dasharray": [2.4, 1.6],
    },
  });

  // 4) Route Origin/Destination/Mandatory Stop Terminals
  map.addLayer({
    id: TERMINALS_LAYER_ID,
    type: "circle",
    source: TERMINALS_SOURCE_ID,
    paint: {
      "circle-radius": 7,
      "circle-color": isLight ? "#111113" : "#F4F4F5",
      "circle-stroke-width": 3,
      "circle-stroke-color": isLight ? "#FFFFFF" : "#0F1115",
    },
  });

  // 5) Discovered Urban Transit Stations (Metro M, Tram T, Train R, Ferry F)
  map.addLayer({
    id: TRANSIT_CIRCLE_LAYER_ID,
    type: "circle",
    source: TRANSIT_SOURCE_ID,
    minzoom: 10.5,
    paint: {
      "circle-radius": 9,
      "circle-color": ["get", "color"],
      "circle-stroke-width": 2,
      "circle-stroke-color": isLight ? "#FFFFFF" : "#0F1115",
    },
  });

  map.addLayer({
    id: TRANSIT_LABEL_LAYER_ID,
    type: "symbol",
    source: TRANSIT_SOURCE_ID,
    minzoom: 10.5,
    layout: {
      "text-field": ["get", "letter"],
      "text-size": 9.5,
      "text-allow-overlap": true,
      "text-ignore-placement": true,
    },
    paint: {
      "text-color": "#FFFFFF",
    },
  });

  // 6) All Places GPU Circle Layer
  map.addLayer({
    id: PLACES_HALO_LAYER_ID,
    type: "circle",
    source: PLACES_SOURCE_ID,
    paint: {
      "circle-radius": [
        "interpolate",
        ["linear"],
        ["zoom"],
        3,
        3.6,
        6,
        5.0,
        10,
        7.0,
        14,
        9.0,
      ],
      "circle-color": isLight ? "#FFFFFF" : "#16181D",
      "circle-opacity": ["coalesce", ["get", "opacity"], 1],
      "circle-stroke-width": 1.25,
      "circle-stroke-color": isLight ? "#D4D4D8" : "#3F3F46",
      "circle-stroke-opacity": ["coalesce", ["get", "opacity"], 1],
    },
  });

  map.addLayer({
    id: PLACES_DOT_LAYER_ID,
    type: "circle",
    source: PLACES_SOURCE_ID,
    paint: {
      "circle-radius": [
        "interpolate",
        ["linear"],
        ["zoom"],
        3,
        2.0,
        6,
        2.8,
        10,
        3.6,
        14,
        4.4,
      ],
      "circle-color": ["get", "color"],
      "circle-opacity": ["coalesce", ["get", "opacity"], 1],
    },
  });

  // 7) Numbered Trail / Route Guide Stops (1, 2, 3...) — ONLY visible at city scale (zoom >= 10.8)
  // so zoomed-out intercity views stay crisp and uncluttered!
  map.addLayer({
    id: TRAIL_STOPS_CIRCLE_LAYER_ID,
    type: "circle",
    source: TRAIL_STOPS_SOURCE_ID,
    minzoom: 10.8,
    paint: {
      "circle-radius": [
        "interpolate",
        ["linear"],
        ["zoom"],
        10.8,
        8.5,
        12,
        10.0,
        14,
        11.5,
      ],
      "circle-color": ["coalesce", ["get", "badgeBg"], isLight ? "#111113" : "#F4F4F5"],
      "circle-opacity": [
        "interpolate",
        ["linear"],
        ["zoom"],
        10.8,
        0,
        11.4,
        1,
      ],
      "circle-stroke-width": [
        "interpolate",
        ["linear"],
        ["zoom"],
        10.8,
        1.8,
        13,
        2.5,
      ],
      "circle-stroke-color": isLight ? "#FFFFFF" : "#0F1115",
      "circle-stroke-opacity": [
        "interpolate",
        ["linear"],
        ["zoom"],
        10.8,
        0,
        11.4,
        1,
      ],
    },
  });

  map.addLayer({
    id: TRAIL_STOPS_LABEL_LAYER_ID,
    type: "symbol",
    source: TRAIL_STOPS_SOURCE_ID,
    minzoom: 10.8,
    layout: {
      "text-field": ["get", "step"],
      "text-size": [
        "interpolate",
        ["linear"],
        ["zoom"],
        10.8,
        9.0,
        13,
        10.5,
      ],
      "text-allow-overlap": false,
      "text-ignore-placement": false,
      "symbol-sort-key": ["to-number", ["get", "step"]],
    },
    paint: {
      "text-color": isLight ? "#FFFFFF" : "#0F1115",
      "text-opacity": [
        "interpolate",
        ["linear"],
        ["zoom"],
        10.8,
        0,
        11.4,
        1,
      ],
    },
  });

  // 8) Active / Hovered Emphasized Ring
  map.addLayer({
    id: PLACES_ACTIVE_LAYER_ID,
    type: "circle",
    source: PLACES_SOURCE_ID,
    filter: ["==", ["get", "id"], ""],
    paint: {
      "circle-radius": 12.5,
      "circle-color": ["get", "color"],
      "circle-stroke-width": 3,
      "circle-stroke-color": isLight ? "#111113" : "#F4F4F5",
    },
  });
}

function segmentColorForTheme(
  mode: SegmentMode,
  theme: ThemeMode,
  context?: "intercity" | "city"
): string {
  if (context === "city" && mode === "walk") {
    return theme === "light" ? "#D97706" : "#F59E0B";
  }
  if (mode === "drive") return theme === "light" ? "#111113" : "#F4F4F5";
  if (mode === "walk") return theme === "light" ? "#27272A" : "#E4E4E7";
  return SEGMENT_COLOR_MAP[mode];
}

function getModeSvgMarkup(mode: SegmentMode): string {
  switch (mode) {
    case "walk":
      return `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M4 16v-2.38C4 11.5 2.97 10.5 3 8c.03-2.72 1.49-6 4.5-6C9.37 2 10 3.8 10 5.5c0 3.11-2 5.66-2 8.68V16a2 2 0 1 1-4 0Z"/><path d="M20 20v-2.38c0-2.12 1.03-3.12 1-5.62-.03-2.72-1.49-6-4.5-6C14.63 6 14 7.8 14 9.5c0 3.11 2 5.66 2 8.68V20a2 2 0 1 0 4 0Z"/><path d="M16 17h4"/><path d="M4 13h4"/></svg>`;
    case "bike":
      return `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><circle cx="18.5" cy="17.5" r="3.5"/><circle cx="5.5" cy="17.5" r="3.5"/><circle cx="15" cy="5" r="1"/><path d="M12 17.5V14l-3-3 4-3 2 3h2"/></svg>`;
    case "metro":
    case "train":
      return `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3.1V7a4 4 0 0 0 8 0V3.1"/><path d="m9 15-1-1"/><path d="m15 15 1-1"/><path d="M9 19c-2.8 0-5-2.2-5-5v-4a8 8 0 0 1 16 0v4c0 2.8-2.2 5-5 5Z"/><path d="m8 19-2 3"/><path d="m16 19 2 3"/></svg>`;
    case "tram":
      return `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><rect width="16" height="16" x="4" y="3" rx="2"/><path d="M4 11h16"/><path d="M12 3v8"/><path d="m8 19-2 3"/><path d="m18 22-2-3"/><path d="M8 15h.01"/><path d="M16 15h.01"/></svg>`;
    case "ferry":
      return `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M2 21c.6.5 1.2 1 2.5 1 2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1 .6.5 1.2 1 2.5 1 2.5 0 2.5-2 5-2 1.3 0 1.9.5 2.5 1"/><path d="M19.38 20A11.6 11.6 0 0 0 21 14l-9-4-9 4c0 2.9.94 5.34 2.81 7.76"/><path d="M19 13V7a2 2 0 0 0-2-2H7a2 2 0 0 0-2 2v6"/><path d="M12 10v4"/><path d="M12 2v3"/></svg>`;
    case "flight":
      return `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M17.8 19.2 16 11l3.5-3.5C21 6 21.5 4 21 3c-1-.5-3 0-4.5 1.5L13 8 4.8 6.2c-.5-.1-.9.1-1.1.5l-.3.5c-.2.5-.1 1 .3 1.3L9 12l-2 3H4l-1 1 3 2 2 3 1-1v-3l3-2 3.5 5.3c.3.4.8.5 1.3.3l.5-.2c.4-.3.6-.7.5-1.2z"/></svg>`;
    default:
      return `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M19 17h2c.6 0 1-.4 1-1v-3c0-.9-.7-1.7-1.5-1.9C18.7 10.6 16 10 16 10s-1.3-1.4-2.2-2.3c-.5-.4-1.1-.7-1.8-.7H5c-.6 0-1.1.4-1.4.9l-1.4 2.9A3.7 3.7 0 0 0 2 12v4c0 .6.4 1 1 1h2"/><circle cx="7" cy="17" r="2"/><path d="M9 17h6"/><circle cx="17" cy="17" r="2"/></svg>`;
  }
}

function createModeCalloutPill(params: {
  mode: SegmentMode;
  modeLabel: string;
  distanceText: string;
  durationText: string;
  theme: ThemeMode;
}): HTMLElement {
  const { mode, modeLabel, distanceText, durationText, theme } = params;
  const color = segmentColorForTheme(mode, theme);
  const isLight = theme === "light";

  const pill = document.createElement("div");
  pill.style.display = "inline-flex";
  pill.style.alignItems = "center";
  pill.style.gap = "6px";
  pill.style.padding = "4px 9px";
  pill.style.borderRadius = "9999px";
  pill.style.backgroundColor = isLight
    ? "rgba(255, 255, 255, 0.96)"
    : "rgba(22, 24, 29, 0.95)";
  pill.style.border = `1.5px solid ${color}`;
  pill.style.boxShadow = isLight
    ? "0 2px 8px rgba(0, 0, 0, 0.12)"
    : "0 2px 10px rgba(0, 0, 0, 0.45)";
  pill.style.color = isLight ? "#111113" : "#F4F4F5";
  pill.style.whiteSpace = "nowrap";
  pill.style.pointerEvents = "none";
  pill.style.userSelect = "none";

  const iconBadge = document.createElement("span");
  iconBadge.style.display = "inline-flex";
  iconBadge.style.alignItems = "center";
  iconBadge.style.justifyContent = "center";
  iconBadge.style.width = "20px";
  iconBadge.style.height = "20px";
  iconBadge.style.borderRadius = "9999px";
  iconBadge.style.backgroundColor = color;
  iconBadge.style.color =
    mode === "drive" && !isLight
      ? "#0F1115"
      : mode === "walk" && !isLight
      ? "#0F1115"
      : "#FFFFFF";
  iconBadge.style.flexShrink = "0";
  iconBadge.innerHTML = getModeSvgMarkup(mode);

  const textWrap = document.createElement("span");
  textWrap.style.display = "inline-flex";
  textWrap.style.alignItems = "center";
  textWrap.style.gap = "5px";
  textWrap.style.fontSize = "11px";
  textWrap.style.lineHeight = "1";

  const modeEl = document.createElement("span");
  modeEl.textContent = modeLabel;
  modeEl.style.fontWeight = "600";

  const sep = document.createElement("span");
  sep.textContent = "·";
  sep.style.opacity = "0.45";

  const statsEl = document.createElement("span");
  statsEl.textContent = `${distanceText} · ${durationText}`;
  statsEl.style.fontFamily = "var(--font-jetbrains-mono), monospace";
  statsEl.style.fontSize = "10.5px";
  statsEl.style.fontWeight = "500";
  statsEl.style.opacity = "0.9";

  textWrap.appendChild(modeEl);
  textWrap.appendChild(sep);
  textWrap.appendChild(statsEl);

  pill.appendChild(iconBadge);
  pill.appendChild(textWrap);
  return pill;
}

function ActiveModeIcon({ mode }: { mode: SegmentMode }) {
  const cls = "w-4 h-4 text-[var(--text-primary)] shrink-0";
  switch (mode) {
    case "walk":
      return <Footprints className={cls} strokeWidth={1.6} />;
    case "bike":
      return <Bike className={cls} strokeWidth={1.6} />;
    case "metro":
    case "train":
      return <TrainFront className={cls} strokeWidth={1.6} />;
    case "tram":
      return <TramFront className={cls} strokeWidth={1.6} />;
    case "ferry":
      return <Ship className={cls} strokeWidth={1.6} />;
    case "flight":
      return <Plane className={cls} strokeWidth={1.6} />;
    case "drive":
      return <Car className={cls} strokeWidth={1.6} />;
    default:
      return <RouteIcon className={cls} strokeWidth={1.6} />;
  }
}

function midpointOfCoords(coords: [number, number][]): [number, number] | null {
  if (coords.length === 0) return null;
  if (coords.length === 1) return coords[0];
  return coords[Math.floor(coords.length / 2)];
}

export function TravelMap({
  plan,
  visiblePlaces,
  activeCityTrail,
  activeCityLoop = null,
  cityTransportMode,
  selectedPlaceId,
  hoveredPlaceId,
  theme,
  locale,
  onSelectPlace,
  onSelectAlternativeRoute,
  branchSlots,
  branchChoices,
  onSelectRouteBranch,
  onViewportApproach,
}: TravelMapProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mapRef = useRef<maplibregl.Map | null>(null);
  const popupRef = useRef<maplibregl.Popup | null>(null);
  const legMarkersRef = useRef<maplibregl.Marker[]>([]);
  const loadedThemeRef = useRef<ThemeMode>(theme);
  const styleReadyRef = useRef<boolean>(false);
  const fallbackAppliedRef = useRef<boolean>(false);

  const [styleRevision, setStyleRevision] = useState<number>(0);

  const allPlacesRef = useRef<VerifiedPlace[]>(plan?.places ?? []);
  const activeUsedHubsRef = useRef<TransitHub[]>([]);
  const localeRef = useRef<Locale>(locale);
  const onSelectRef = useRef(onSelectPlace);
  const onAltRouteRef = useRef(onSelectAlternativeRoute);
  const onRouteBranchRef = useRef(onSelectRouteBranch);
  const onViewportApproachRef = useRef(onViewportApproach);

  useEffect(() => {
    allPlacesRef.current = plan?.places ?? [];
    localeRef.current = locale;
  }, [plan, locale]);

  useEffect(() => {
    onSelectRef.current = onSelectPlace;
  }, [onSelectPlace]);

  useEffect(() => {
    onAltRouteRef.current = onSelectAlternativeRoute;
  }, [onSelectAlternativeRoute]);

  useEffect(() => {
    onRouteBranchRef.current = onSelectRouteBranch;
  }, [onSelectRouteBranch]);

  useEffect(() => {
    onViewportApproachRef.current = onViewportApproach;
  }, [onViewportApproach]);

  const dict = DICTIONARY[locale];

  const syncOverlayData = useCallback(
    (map: maplibregl.Map) => {
      if (!styleReadyRef.current) return;
      try {
        ensureOverlayLayers(map, theme);
      } catch {
        return;
      }

      const setSourceData = (id: string, data: GeoJSON.GeoJSON) => {
        const src = map.getSource(id) as maplibregl.GeoJSONSource | undefined;
        if (src) src.setData(data);
      };

      const clearLegMarkers = () => {
        for (const m of legMarkersRef.current) m.remove();
        legMarkersRef.current = [];
      };

      // Clean blank world state when no plan is active
      if (!plan) {
        clearLegMarkers();
        setSourceData(ALT_ROUTES_SOURCE_ID, EMPTY_FC);
        setSourceData(SEGMENTS_SOLID_SOURCE_ID, EMPTY_FC);
        setSourceData(SEGMENTS_DASHED_SOURCE_ID, EMPTY_FC);
        setSourceData(TERMINALS_SOURCE_ID, EMPTY_FC);
        setSourceData(TRANSIT_SOURCE_ID, EMPTY_FC);
        setSourceData(PLACES_SOURCE_ID, EMPTY_FC);
        setSourceData(TRAIL_STOPS_SOURCE_ID, EMPTY_FC);
        return;
      }

      clearLegMarkers();
      const solidFeatures: GeoJSON.Feature[] = [];
      const dashedFeatures: GeoJSON.Feature[] = [];
      const calloutSpecs: Array<{
        coords: [number, number];
        mode: SegmentMode;
        distanceKm: number;
        durationMinutes: number;
        priority: number;
      }> = [];

      const pushSegment = (
        seg: RouteSegment,
        addCallout = false,
        priority = 1
      ) => {
        // Keep welded in-city street routes SOLID so there are zero visual dash breaks anywhere on stitched routes!
        const isDashed =
          seg.mode === "ferry" ||
          seg.mode === "flight" ||
          (seg.mode === "walk" && seg.context !== "city");
        const color = segmentColorForTheme(seg.mode, theme, seg.context);
        const feat: GeoJSON.Feature = {
          type: "Feature",
          properties: { id: seg.id, mode: seg.mode, color },
          geometry: seg.geometry,
        };
        if (isDashed) dashedFeatures.push(feat);
        else solidFeatures.push(feat);

        if (addCallout) {
          const mid = midpointOfCoords(seg.geometry.coordinates);
          if (mid) {
            calloutSpecs.push({
              coords: mid,
              mode: seg.mode,
              distanceKm: seg.distanceKm,
              durationMinutes: seg.durationMinutes,
              priority,
            });
          }
        }
      };

      // 1) Intercity Route OR Active Dynamic City Trail
      if (plan.mode === "route" && plan.route) {
        const activeOpt = plan.route.alternatives[plan.route.activeRouteIndex];
        const segs =
          plan.route.segments && plan.route.segments.length > 0
            ? plan.route.segments
            : activeOpt?.segments ?? [];
        const hasWeldedCitySegs = segs.some((s) => s.context === "city");

        // When per-segment branch customization is available, render each non-selected branch
        // individually so clicking a dashed segment swaps ONLY that part (not the entire route!).
        const inactiveFeatures: GeoJSON.Feature[] =
          branchSlots && branchSlots.length > 0
            ? branchSlots.flatMap((slot) => {
                const selectedAltForSlot =
                  branchChoices?.[slot.slotIndex] ?? plan.route!.activeRouteIndex;
                return slot.branches
                  .filter((b) => b.sourceAltIndex !== selectedAltForSlot)
                  .map((b) => ({
                    type: "Feature" as const,
                    properties: {
                      routeIndex: b.sourceAltIndex,
                      slotIndex: slot.slotIndex,
                    },
                    geometry: b.geometry,
                  }));
              })
            : plan.route.alternatives
                .map((alt, idx) => ({ alt, idx }))
                .filter(
                  ({ alt, idx }) =>
                    idx !== plan.route?.activeRouteIndex && alt.travelMode === "drive"
                )
                .map(({ alt, idx }) => ({
                  type: "Feature" as const,
                  properties: { routeIndex: idx },
                  geometry: alt.geometry,
                }));

        // When focusing on a single city loop, keep the full continuous intercity backbone visible in subtle context!
        const focusedContextFeatures: GeoJSON.Feature[] = activeCityLoop
          ? [
              {
                type: "Feature" as const,
                properties: { routeIndex: plan.route.activeRouteIndex },
                geometry: plan.route.geometry ?? activeOpt?.geometry,
              },
            ]
          : inactiveFeatures;

        setSourceData(ALT_ROUTES_SOURCE_ID, {
          type: "FeatureCollection",
          features: focusedContextFeatures,
        });

        if (activeCityLoop) {
          for (const seg of activeCityLoop.segments) {
            const isTransitLeg = seg.mode === "metro" || seg.mode === "tram";
            pushSegment(
              { ...seg, context: "city" },
              isTransitLeg || seg.distanceKm >= 0.35,
              isTransitLeg ? 22 : 14
            );
          }
        } else if (segs.length > 0) {
          segs.forEach((s) => {
            const showPill =
              s.context !== "city" &&
              (s.mode === "ferry" ||
                s.mode === "flight" ||
                s.mode === "train" ||
                segs.length === 1 ||
                s.distanceKm >= 28);
            const prio =
              s.mode === "ferry"
                ? 20
                : s.mode === "flight"
                ? 18
                : s.mode === "train"
                ? 15
                : 10 + Math.min(4, s.distanceKm / 250);
            pushSegment(s, showPill, prio);
          });

          // Legacy fallback only when segments didn't already weld in-city paths
          if (!hasWeldedCitySegs) {
            for (const loop of plan.route.cityLoops ?? []) {
              if (loop.geometry.coordinates.length < 12) continue;
              for (const seg of loop.segments) {
                pushSegment({ ...seg, context: "city" }, false, 8);
              }
            }
          }
        } else {
          pushSegment(
            {
              id: "main-route",
              mode: "drive",
              context: "intercity",
              fromLabel: plan.route.origin.name,
              toLabel: plan.route.destination.name,
              distanceKm: plan.route.distanceKm,
              durationMinutes: plan.route.durationMinutes,
              speedKmh: 85,
              geometry: plan.route.geometry,
            },
            true,
            10
          );
        }

        const terminalPoints =
          plan.route.mandatoryStops && plan.route.mandatoryStops.length >= 2
            ? plan.route.mandatoryStops
            : [plan.route.origin, plan.route.destination];

        setSourceData(TERMINALS_SOURCE_ID, {
          type: "FeatureCollection",
          features: activeCityLoop
            ? []
            : terminalPoints.map((pt, idx) => ({
                type: "Feature" as const,
                properties: { index: idx },
                geometry: {
                  type: "Point" as const,
                  coordinates: [pt.longitude, pt.latitude],
                },
              })),
        });

        if (activeCityLoop) {
          const byId = new Map(plan.places.map((p) => [p.id, p]));
          const loopStopFeatures = activeCityLoop.placeIds
            .map((id, idx) => {
              const p = byId.get(id);
              if (!p) return null;
              return {
                type: "Feature" as const,
                properties: {
                  id: p.id,
                  step: String(p.stopNumber ?? idx + 1),
                  color: CATEGORY_COLOR_MAP[p.category],
                },
                geometry: {
                  type: "Point" as const,
                  coordinates: [p.longitude, p.latitude],
                },
              };
            })
            .filter((f): f is NonNullable<typeof f> => Boolean(f));

          setSourceData(TRAIL_STOPS_SOURCE_ID, {
            type: "FeatureCollection",
            features: loopStopFeatures,
          });
        } else {
          const routeStopFeatures = visiblePlaces.map((p, idx) => ({
            type: "Feature" as const,
            properties: {
              id: p.id,
              step: String(p.stopNumber ?? idx + 1),
              color: CATEGORY_COLOR_MAP[p.category],
            },
            geometry: {
              type: "Point" as const,
              coordinates: [p.longitude, p.latitude],
            },
          }));

          setSourceData(TRAIL_STOPS_SOURCE_ID, {
            type: "FeatureCollection",
            features: routeStopFeatures,
          });
        }
      } else if (activeCityTrail) {
        setSourceData(ALT_ROUTES_SOURCE_ID, EMPTY_FC);
        setSourceData(TERMINALS_SOURCE_ID, EMPTY_FC);

        if (cityTransportMode === "transit") {
          activeCityTrail.segments.forEach((seg) => {
            const isTransitRide =
              seg.mode === "metro" || seg.mode === "tram" || seg.mode === "ferry";
            pushSegment(
              seg,
              isTransitRide || seg.distanceKm >= 0.7,
              isTransitRide ? 10 : 5
            );
          });
        } else {
          const modeType: SegmentMode =
            cityTransportMode === "bike"
              ? "bike"
              : cityTransportMode === "drive"
              ? "drive"
              : "walk";
          pushSegment(
            {
              id: `city-${modeType}`,
              mode: modeType,
              fromLabel: "",
              toLabel: "",
              distanceKm: activeCityTrail.distanceKm,
              durationMinutes: activeCityTrail.durationMinutes,
              speedKmh: 5,
              geometry: activeCityTrail.geometry,
            },
            true,
            10
          );

          for (const seg of activeCityTrail.segments) {
            if (seg.distanceKm < 0.85) continue;
            const mid = midpointOfCoords(seg.geometry.coordinates);
            if (!mid) continue;
            calloutSpecs.push({
              coords: mid,
              mode: seg.mode,
              distanceKm: seg.distanceKm,
              durationMinutes: seg.durationMinutes,
              priority: 4,
            });
          }
        }

        const byId = new Map(plan.places.map((p) => [p.id, p]));
        const trailFeatures = activeCityTrail.stopIds
          .map((id, idx) => {
            const p = byId.get(id);
            if (!p) return null;
            return {
              type: "Feature" as const,
              properties: {
                id: p.id,
                step: String(idx + 1),
                color: CATEGORY_COLOR_MAP[p.category],
              },
              geometry: {
                type: "Point" as const,
                coordinates: [p.longitude, p.latitude],
              },
            };
          })
          .filter((f): f is NonNullable<typeof f> => Boolean(f));

        setSourceData(TRAIL_STOPS_SOURCE_ID, {
          type: "FeatureCollection",
          features: trailFeatures,
        });
      } else {
        setSourceData(ALT_ROUTES_SOURCE_ID, EMPTY_FC);
        setSourceData(TERMINALS_SOURCE_ID, EMPTY_FC);
        setSourceData(TRAIL_STOPS_SOURCE_ID, EMPTY_FC);
      }

      setSourceData(SEGMENTS_SOLID_SOURCE_ID, {
        type: "FeatureCollection",
        features: solidFeatures,
      });
      setSourceData(SEGMENTS_DASHED_SOURCE_ID, {
        type: "FeatureCollection",
        features: dashedFeatures,
      });

      // Render crisp Apple Maps-style HTML Mode Icon + Distance + Duration callout pills on EVERY distinct leg!
      calloutSpecs.sort((a, b) => b.priority - a.priority);
      const placed: [number, number][] = [];
      const bboxSpan =
        plan.bbox && plan.bbox.length === 4
          ? Math.max(
              Math.abs(plan.bbox[2] - plan.bbox[0]),
              Math.abs(plan.bbox[3] - plan.bbox[1])
            )
          : 4;
      const minDegGap =
        plan.mode === "route" && !activeCityLoop
          ? Math.max(0.55, Math.min(3.4, bboxSpan * 0.13))
          : 0.007;

      for (const spec of calloutSpecs) {
        if (placed.length >= 6) break;
        const tooClose = placed.some(
          ([lng, lat]) =>
            Math.hypot(lng - spec.coords[0], lat - spec.coords[1]) < minDegGap
        );
        if (tooClose) continue;
        placed.push(spec.coords);

        const el = createModeCalloutPill({
          mode: spec.mode,
          modeLabel: dict.segmentModeLabels[spec.mode],
          distanceText: formatDistance(spec.distanceKm),
          durationText: formatDuration(spec.durationMinutes, locale),
          theme,
        });

        const marker = new maplibregl.Marker({
          element: el,
          anchor: "center",
        })
          .setLngLat(spec.coords)
          .addTo(map);
        legMarkersRef.current.push(marker);
      }

      // 2) STRICTLY Active-Route-Used Transit Stations ONLY!
      // Zero unrelated tram/metro logos — stations ONLY appear when the active route actually boards/exits them!
      const activeSegmentsForTransit: RouteSegment[] =
        plan.mode === "route" && plan.route
          ? activeCityLoop
            ? activeCityLoop.segments
            : plan.route.segments && plan.route.segments.length > 0
            ? plan.route.segments
            : plan.route.alternatives[plan.route.activeRouteIndex]?.segments ?? []
          : activeCityTrail && cityTransportMode === "transit"
          ? activeCityTrail.segments
          : [];

      const usedHubs: TransitHub[] = [];
      const seenUsedHubIds = new Set<string>();
      for (const seg of activeSegmentsForTransit) {
        const isUrbanTransit =
          seg.mode === "metro" ||
          seg.mode === "tram" ||
          (seg.context === "city" && (seg.mode === "train" || seg.mode === "ferry"));
        if (!isUrbanTransit || !seg.boardingStation || !seg.alightingStation) {
          continue;
        }
        const coords = seg.geometry.coordinates;
        if (coords.length < 2) continue;
        const kind: TransitKind =
          seg.mode === "metro"
            ? "metro"
            : seg.mode === "tram"
            ? "tram"
            : seg.mode === "ferry"
            ? "ferry"
            : "train";

        const endpoints: Array<{ name: string; pt: [number, number] }> = [
          { name: seg.boardingStation, pt: coords[0] },
          { name: seg.alightingStation, pt: coords[coords.length - 1] },
        ];
        for (const ep of endpoints) {
          const hid = `used-${kind}-${ep.name.toLowerCase()}-${ep.pt[0].toFixed(3)}`;
          if (seenUsedHubIds.has(hid)) continue;
          seenUsedHubIds.add(hid);
          usedHubs.push({
            id: hid,
            name: ep.name,
            kind,
            longitude: ep.pt[0],
            latitude: ep.pt[1],
          });
        }
      }
      activeUsedHubsRef.current = usedHubs;

      setSourceData(TRANSIT_SOURCE_ID, {
        type: "FeatureCollection",
        features: usedHubs.map((h) => ({
          type: "Feature" as const,
          properties: {
            id: h.id,
            letter: TRANSIT_LETTER_MAP[h.kind],
            color: TRANSIT_COLOR_MAP[h.kind],
          },
          geometry: {
            type: "Point" as const,
            coordinates: [h.longitude, h.latitude],
          },
        })),
      });

      // 3) All Visible Places GPU Layer
      const trailIdSet = activeCityTrail
        ? new Set(activeCityTrail.stopIds)
        : null;
      const mapPlaces = activeCityTrail ? plan.places : visiblePlaces;

      setSourceData(PLACES_SOURCE_ID, {
        type: "FeatureCollection",
        features: mapPlaces.map((place) => ({
          type: "Feature" as const,
          properties: {
            id: place.id,
            category: place.category,
            color: CATEGORY_COLOR_MAP[place.category],
            opacity: trailIdSet ? (trailIdSet.has(place.id) ? 1 : 0.22) : 1,
          },
          geometry: {
            type: "Point" as const,
            coordinates: [place.longitude, place.latitude],
          },
        })),
      });
    },
    [
      plan,
      visiblePlaces,
      activeCityTrail,
      activeCityLoop,
      cityTransportMode,
      theme,
      dict,
      locale,
      branchSlots,
      branchChoices,
    ]
  );

  // Initialize MapLibre once on clean default world/Europe view
  useEffect(() => {
    const container = containerRef.current;
    if (!container || mapRef.current) return;

    fallbackAppliedRef.current = false;
    styleReadyRef.current = false;

    const map = new maplibregl.Map({
      container,
      style: VECTOR_STYLES[theme],
      center: [16.5, 46.5],
      zoom: 4.1,
      attributionControl: { compact: false },
    });

    const markReady = () => {
      styleReadyRef.current = true;
      try {
        ensureOverlayLayers(map, loadedThemeRef.current);
      } catch {
        // style still settling
      }
      setStyleRevision((r) => r + 1);
    };

    map.on("style.load", markReady);
    map.on("load", markReady);

    map.on("moveend", () => {
      const cb = onViewportApproachRef.current;
      if (!cb) return;
      const zoom = map.getZoom();
      if (zoom < 10.2) return;
      const b = map.getBounds();
      cb({
        zoom,
        minLng: b.getWest(),
        minLat: b.getSouth(),
        maxLng: b.getEast(),
        maxLat: b.getNorth(),
      });
    });

    map.on("error", () => {
      if (!fallbackAppliedRef.current && !styleReadyRef.current) {
        fallbackAppliedRef.current = true;
        map.setStyle(createFallbackRasterStyle(loadedThemeRef.current));
      }
    });

    const handlePinClick = (e: maplibregl.MapLayerMouseEvent) => {
      const feature = e.features?.[0];
      const placeId = feature?.properties?.id as string | undefined;
      if (!placeId) return;
      const found = allPlacesRef.current.find((p) => p.id === placeId);
      if (found) onSelectRef.current(found);
    };

    map.on("click", TRAIL_STOPS_CIRCLE_LAYER_ID, handlePinClick);

    map.on("click", PLACES_HALO_LAYER_ID, (e) => {
      const trailHits = map.queryRenderedFeatures(e.point, {
        layers: [TRAIL_STOPS_CIRCLE_LAYER_ID],
      });
      if (trailHits.length > 0) return;
      handlePinClick(e);
    });

    map.on("click", TRANSIT_CIRCLE_LAYER_ID, (e) => {
      const pinHits = map.queryRenderedFeatures(e.point, {
        layers: [PLACES_HALO_LAYER_ID, TRAIL_STOPS_CIRCLE_LAYER_ID],
      });
      if (pinHits.length > 0) return;

      const hubId = e.features?.[0]?.properties?.id as string | undefined;
      if (!hubId) return;
      const hub = activeUsedHubsRef.current.find((h) => h.id === hubId);
      if (!hub) return;

      popupRef.current?.remove();
      popupRef.current = new maplibregl.Popup({
        offset: 12,
        closeButton: true,
        closeOnClick: true,
        className: "trails-popup",
      })
        .setLngLat([hub.longitude, hub.latitude])
        .setDOMContent(createTransitPopup(hub, localeRef.current))
        .addTo(map);
    });

    map.on("click", ALT_ROUTES_HIT_LAYER_ID, (e) => {
      const pinHits = map.queryRenderedFeatures(e.point, {
        layers: [
          PLACES_HALO_LAYER_ID,
          TRAIL_STOPS_CIRCLE_LAYER_ID,
          TRANSIT_CIRCLE_LAYER_ID,
        ],
      });
      if (pinHits.length > 0) return;
      const props = e.features?.[0]?.properties;
      const routeIdx = Number(props?.routeIndex);
      const rawSlot = props?.slotIndex;
      if (
        rawSlot !== undefined &&
        rawSlot !== null &&
        Number.isFinite(Number(rawSlot)) &&
        Number.isFinite(routeIdx) &&
        onRouteBranchRef.current
      ) {
        onRouteBranchRef.current(Number(rawSlot), routeIdx);
        return;
      }
      if (Number.isFinite(routeIdx)) {
        onAltRouteRef.current?.(routeIdx);
      }
    });

    const setPointer = () => {
      map.getCanvas().style.cursor = "pointer";
    };
    const clearPointer = () => {
      map.getCanvas().style.cursor = "";
    };

    for (const layerId of [
      PLACES_HALO_LAYER_ID,
      TRAIL_STOPS_CIRCLE_LAYER_ID,
      TRANSIT_CIRCLE_LAYER_ID,
      ALT_ROUTES_HIT_LAYER_ID,
    ]) {
      map.on("mouseenter", layerId, setPointer);
      map.on("mouseleave", layerId, clearPointer);
    }

    mapRef.current = map;
    loadedThemeRef.current = theme;

    const ro = new ResizeObserver(() => {
      map.resize();
    });
    ro.observe(container);

    return () => {
      ro.disconnect();
      for (const m of legMarkersRef.current) m.remove();
      legMarkersRef.current = [];
      popupRef.current?.remove();
      popupRef.current = null;
      map.remove();
      mapRef.current = null;
      styleReadyRef.current = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Synchronize Light / Dark map style
  useEffect(() => {
    const map = mapRef.current;
    if (!map || loadedThemeRef.current === theme) return;
    loadedThemeRef.current = theme;
    styleReadyRef.current = false;
    fallbackAppliedRef.current = false;
    map.setStyle(VECTOR_STYLES[theme]);
  }, [theme]);

  // Run atomic overlay sync whenever style is ready or data changes
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    syncOverlayData(map);
  }, [syncOverlayData, styleRevision]);

  // Fit bounds on plan change or trail change (or smoothly zoom out on clear)
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;

    if (!plan) {
      popupRef.current?.remove();
      popupRef.current = null;
      map.flyTo({ center: [16.5, 46.5], zoom: 4.1, duration: 600 });
      return;
    }

    if (activeCityLoop && activeCityLoop.geometry.coordinates.length > 1) {
      let minLng = Infinity;
      let minLat = Infinity;
      let maxLng = -Infinity;
      let maxLat = -Infinity;
      for (const [lng, lat] of activeCityLoop.geometry.coordinates) {
        if (lng < minLng) minLng = lng;
        if (lng > maxLng) maxLng = lng;
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
      }
      map.fitBounds(
        [
          [minLng, minLat],
          [maxLng, maxLat],
        ],
        {
          padding: { top: 76, bottom: 76, left: 68, right: 68 },
          maxZoom: 14.6,
          duration: 650,
        }
      );
      return;
    }

    if (activeCityTrail && activeCityTrail.geometry.coordinates.length > 1) {
      let minLng = Infinity;
      let minLat = Infinity;
      let maxLng = -Infinity;
      let maxLat = -Infinity;
      for (const [lng, lat] of activeCityTrail.geometry.coordinates) {
        if (lng < minLng) minLng = lng;
        if (lng > maxLng) maxLng = lng;
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
      }
      map.fitBounds(
        [
          [minLng, minLat],
          [maxLng, maxLat],
        ],
        {
          padding: { top: 72, bottom: 72, left: 64, right: 64 },
          maxZoom: 14.5,
          duration: 600,
        }
      );
      return;
    }

    const [minLng, minLat, maxLng, maxLat] = plan.bbox;
    map.fitBounds(
      [
        [minLng, minLat],
        [maxLng, maxLat],
      ],
      {
        padding: { top: 64, bottom: 72, left: 56, right: 56 },
        maxZoom: plan.mode === "route" ? 10 : 13.4,
        duration: 600,
      }
    );
  }, [plan, activeCityTrail, activeCityLoop]);

  // Highlight active pin + flyTo + compact tooltip popup
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !styleReadyRef.current) return;

    const activeId = hoveredPlaceId ?? selectedPlaceId;

    if (map.getLayer(PLACES_ACTIVE_LAYER_ID)) {
      map.setFilter(PLACES_ACTIVE_LAYER_ID, [
        "==",
        ["get", "id"],
        activeId ?? "",
      ]);
    }

    if (!activeId || !plan) {
      popupRef.current?.remove();
      popupRef.current = null;
      return;
    }

    const activePlace =
      visiblePlaces.find((p) => p.id === activeId) ??
      plan.places.find((p) => p.id === activeId);
    if (!activePlace) return;

    const stepIdx = activeCityTrail
      ? activeCityTrail.stopIds.indexOf(activePlace.id)
      : -1;
    const stepNumber =
      activePlace.stopNumber ?? (stepIdx >= 0 ? stepIdx + 1 : undefined);

    const isHoverOnly = Boolean(
      hoveredPlaceId && hoveredPlaceId !== selectedPlaceId
    );

    const runFocus = () => {
      const currentZoom = map.getZoom();
      const targetZoom =
        plan.mode === "route"
          ? Math.max(currentZoom, isHoverOnly ? 7.2 : 13.8)
          : Math.max(currentZoom, isHoverOnly ? 13.5 : 14.8);

      map.flyTo({
        center: [activePlace.longitude, activePlace.latitude],
        zoom: targetZoom,
        speed: isHoverOnly ? 1.55 : 1.4,
        essential: true,
      });

      popupRef.current?.remove();
      const popup = new maplibregl.Popup({
        offset: 16,
        closeButton: !isHoverOnly,
        closeOnClick: false,
        className: "trails-popup",
      })
        .setLngLat([activePlace.longitude, activePlace.latitude])
        .setDOMContent(
          createPlacePopup(activePlace, locale, plan.mode, stepNumber)
        )
        .addTo(map);

      popupRef.current = popup;
    };

    if (isHoverOnly) {
      const timer = setTimeout(runFocus, 180);
      return () => clearTimeout(timer);
    }

    runFocus();
  }, [
    selectedPlaceId,
    hoveredPlaceId,
    visiblePlaces,
    plan,
    activeCityTrail,
    locale,
    styleRevision,
  ]);

  const handleRecenter = () => {
    const map = mapRef.current;
    if (!map) return;
    popupRef.current?.remove();
    popupRef.current = null;
    if (!plan) {
      map.flyTo({ center: [16.5, 46.5], zoom: 4.1, duration: 600 });
      return;
    }
    const [minLng, minLat, maxLng, maxLat] = plan.bbox;
    map.fitBounds(
      [
        [minLng, minLat],
        [maxLng, maxLat],
      ],
      {
        padding: { top: 64, bottom: 72, left: 56, right: 56 },
        maxZoom: plan.mode === "route" ? 10 : 13.4,
        duration: 600,
      }
    );
  };

  const activeIntercityModes: SegmentMode[] = (() => {
    if (plan?.mode !== "route" || !plan.route) return ["drive"];
    const opt = plan.route.alternatives[plan.route.activeRouteIndex];
    const segs =
      plan.route.segments && plan.route.segments.length > 0
        ? plan.route.segments
        : opt?.segments ?? [];
    if (segs.length > 0) {
      const uniq: SegmentMode[] = [];
      for (const s of segs) {
        if (!uniq.includes(s.mode)) uniq.push(s.mode);
      }
      return uniq;
    }
    if (opt?.modeCombo && opt.modeCombo.length > 0) return opt.modeCombo;
    if (opt?.travelMode === "flight") return ["flight"];
    if (opt?.travelMode === "train") return ["train"];
    if (opt?.travelMode === "hybrid") return ["drive", "train"];
    return ["drive"];
  })();

  const activeCitySegMode: SegmentMode =
    cityTransportMode === "transit"
      ? "metro"
      : cityTransportMode === "bike"
      ? "bike"
      : cityTransportMode === "drive"
      ? "drive"
      : "walk";

  const floatingTrailInfo =
    plan?.mode === "route" && activeCityLoop
      ? {
          modes: Array.from(new Set(activeCityLoop.segments.map((s) => s.mode))),
          modeLabel: Array.from(
            new Set(activeCityLoop.segments.map((s) => s.mode))
          )
            .map((m) => dict.segmentModeLabels[m])
            .join(" + "),
          title: activeCityLoop.cityName,
          distanceKm: activeCityLoop.distanceKm,
          durationMinutes: activeCityLoop.durationMinutes,
        }
      : plan?.mode === "route" && plan.route
      ? {
          modes: activeIntercityModes,
          modeLabel: activeIntercityModes
            .map((m) => dict.segmentModeLabels[m])
            .join(" + "),
          title: `${plan.route.origin.name} → ${plan.route.destination.name}`,
          distanceKm: plan.route.distanceKm,
          durationMinutes: plan.route.durationMinutes,
        }
      : plan && activeCityTrail
      ? {
          modes: [activeCitySegMode],
          modeLabel: dict.cityTransportLabels[cityTransportMode],
          title: plan.title,
          distanceKm: activeCityTrail.distanceKm,
          durationMinutes: activeCityTrail.durationMinutes,
        }
      : null;

  return (
    <div className="relative w-full h-full bg-[var(--surface-muted)]">
      <div ref={containerRef} className="w-full h-full" />

      {/* Top-Left Floating Telemetry Pill with ALL Active Mode Icons */}
      {floatingTrailInfo && (
        <div
          className="hidden lg:flex items-center gap-2.5 absolute top-4 left-4 z-10 px-3.5 py-2 rounded-xl border border-[var(--border)] backdrop-blur-md"
          style={{ backgroundColor: "var(--surface-glass)" }}
        >
          <span className="inline-flex items-center gap-1">
            {floatingTrailInfo.modes.map((m) => (
              <ActiveModeIcon key={m} mode={m} />
            ))}
          </span>
          <div className="flex items-center gap-2 text-[12px]">
            <span className="font-semibold text-[var(--text-primary)]">
              {floatingTrailInfo.modeLabel}
            </span>
            <span className="text-[var(--border-strong)]">·</span>
            <span className="font-medium text-[var(--text-primary)]">
              {floatingTrailInfo.title}
            </span>
            <span className="text-[var(--border-strong)]">|</span>
            <span className="font-mono text-[11.5px] text-[var(--text-secondary)]">
              {formatDistance(floatingTrailInfo.distanceKm)}
            </span>
            <span className="text-[var(--border-strong)]">·</span>
            <span className="font-mono text-[11.5px] text-[var(--text-secondary)]">
              {formatDuration(floatingTrailInfo.durationMinutes, locale)}
            </span>
          </div>
        </div>
      )}

      {/* Top-Right Controls: Clean Zoom/Fit Stack (Zero Unrelated Transit Clutter) */}
      <div className="absolute top-4 right-4 z-10 flex flex-col items-end gap-2">
        <div
          className="flex flex-col rounded-xl border border-[var(--border)] overflow-hidden backdrop-blur-md"
          style={{ backgroundColor: "var(--surface-glass)" }}
        >
          <button
            type="button"
            onClick={() => mapRef.current?.zoomIn({ duration: 220 })}
            aria-label="Zoom in"
            className="w-9 h-9 flex items-center justify-center text-[var(--text-primary)] hover:bg-[var(--surface-muted)] transition-colors cursor-pointer border-b border-[var(--border)]"
          >
            <Plus className="w-4 h-4" strokeWidth={1.5} />
          </button>
          <button
            type="button"
            onClick={() => mapRef.current?.zoomOut({ duration: 220 })}
            aria-label="Zoom out"
            className="w-9 h-9 flex items-center justify-center text-[var(--text-primary)] hover:bg-[var(--surface-muted)] transition-colors cursor-pointer border-b border-[var(--border)]"
          >
            <Minus className="w-4 h-4" strokeWidth={1.5} />
          </button>
          <button
            type="button"
            onClick={handleRecenter}
            title={dict.recenterMap}
            aria-label={dict.recenterMap}
            className="w-9 h-9 flex items-center justify-center text-[var(--text-primary)] hover:bg-[var(--surface-muted)] transition-colors cursor-pointer"
          >
            <Maximize2 className="w-3.5 h-3.5" strokeWidth={1.5} />
          </button>
        </div>
      </div>
    </div>
  );
}
