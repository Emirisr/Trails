"use client";

import { Clock, CornerDownRight, ExternalLink, MapPin, Navigation } from "lucide-react";
import { DICTIONARY, getCategoryLabel } from "@/lib/i18n";
import {
  CATEGORY_COLOR_MAP,
  type Locale,
  type PlanMode,
  type VerifiedPlace,
} from "@/types/travel";

interface ItineraryCardProps {
  place: VerifiedPlace;
  index: number;
  mode: PlanMode;
  locale: Locale;
  isSelected: boolean;
  isHovered: boolean;
  cardRef?: (node: HTMLElement | null) => void;
  onSelect: (place: VerifiedPlace) => void;
  onHover: (place: VerifiedPlace | null) => void;
}

function buildGoogleMapsPlaceUrl(place: VerifiedPlace): string {
  const parts: string[] = [place.name.trim()];
  const addr = place.address?.trim();
  const city = place.city?.trim();
  const country = place.country?.trim();

  if (addr && addr.toLowerCase() !== place.name.trim().toLowerCase()) {
    parts.push(addr);
  }
  if (
    city &&
    !parts.some((p) => p.toLowerCase().includes(city.toLowerCase()))
  ) {
    parts.push(city);
  }
  if (
    country &&
    !parts.some((p) => p.toLowerCase().includes(country.toLowerCase()))
  ) {
    parts.push(country);
  }

  const queryText = parts.join(", ");
  // Anchor viewport at exact verified coordinates (@lat,lng,17z) so Google Maps NEVER jumps
  // 30 km away to a namesake venue or drops the city name!
  return `https://www.google.com/maps/search/${encodeURIComponent(
    queryText
  )}/@${place.latitude.toFixed(6)},${place.longitude.toFixed(6)},17z`;
}

export function ItineraryCard({
  place,
  index,
  mode,
  locale,
  isSelected,
  isHovered,
  cardRef,
  onSelect,
  onHover,
}: ItineraryCardProps) {
  const dict = DICTIONARY[locale];
  const color = CATEGORY_COLOR_MAP[place.category];
  const categoryLabel = getCategoryLabel(place.category, locale);

  const mapsHref = buildGoogleMapsPlaceUrl(place);

  const showDetour =
    mode === "route" &&
    place.detourKm !== undefined &&
    (place.detourKm ?? 0) >= 0.8;
  const displayNumber = place.stopNumber ?? index + 1;

  return (
    <article
      ref={cardRef}
      role="button"
      tabIndex={0}
      onClick={() => onSelect(place)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect(place);
        }
      }}
      onMouseEnter={() => onHover(place)}
      onMouseLeave={() => onHover(null)}
      className={`group rounded-xl border p-3.5 transition-colors cursor-pointer outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)] ${
        isSelected
          ? "bg-[var(--surface)] border-[var(--text-primary)]"
          : isHovered
          ? "bg-[var(--surface-hover)] border-[var(--border-strong)]"
          : "bg-[var(--surface)] border-[var(--border)] hover:border-[var(--border-strong)]"
      }`}
    >
      {/* Top Category + Index + Visit Time / Detour row */}
      <div className="flex items-center justify-between gap-2 mb-1.5">
        <div className="flex items-center gap-2 min-w-0">
          <span className="inline-flex items-center justify-center px-1.5 py-0.5 rounded bg-[var(--surface-muted)] font-mono text-[10px] font-semibold text-[var(--text-primary)] shrink-0">
            {String(displayNumber).padStart(2, "0")}
          </span>
          <span
            className="w-1.5 h-1.5 rounded-full shrink-0"
            style={{ backgroundColor: color }}
            aria-hidden="true"
          />
          <span className="text-[11px] font-medium tracking-[0.03em] text-[var(--text-secondary)] truncate">
            {categoryLabel}
          </span>
          {mode === "route" && place.city && (
            <>
              <span className="text-[var(--border-strong)]">·</span>
              <span className="text-[11px] text-[var(--text-tertiary)] truncate">
                {place.city}
              </span>
            </>
          )}
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {place.visitMinutes !== undefined && place.visitMinutes > 0 && (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border border-[var(--border)] bg-[var(--surface-muted)] font-mono text-[10px] text-[var(--text-secondary)]">
              <Clock className="w-2.5 h-2.5" strokeWidth={1.5} />
              {dict.visitDurationBadge(place.visitMinutes)}
            </span>
          )}
          {showDetour && (
            <span
              className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border border-[var(--border)] bg-[var(--surface-muted)] font-mono text-[10px] text-[var(--text-secondary)]"
              title={dict.detourLabel}
            >
              <Navigation className="w-2.5 h-2.5" strokeWidth={1.5} />
              {dict.detourValue(place.detourKm ?? 0)}
            </span>
          )}
        </div>
      </div>

      {/* Place Title */}
      <div className="flex items-start justify-between gap-2">
        <h3 className="text-[14.5px] font-semibold tracking-[-0.015em] text-[var(--text-primary)] leading-snug">
          {place.name}
        </h3>
        <a
          href={mapsHref}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => e.stopPropagation()}
          title={dict.openInMaps}
          aria-label={dict.openInMaps}
          className="p-1 -mr-1 text-[var(--text-tertiary)] hover:text-[var(--text-primary)] transition-colors shrink-0 opacity-70 group-hover:opacity-100"
        >
          <ExternalLink className="w-3.5 h-3.5" strokeWidth={1.5} />
        </a>
      </div>

      {/* Editorial 1-Sentence Note */}
      <p className="mt-1.5 text-[12.5px] leading-[1.55] text-[var(--text-secondary)]">
        {place.editorialNote}
      </p>

      {/* Actionable Editorial Tip */}
      {place.tip && (
        <div className="mt-2.5 pt-2 border-t border-[var(--border)] flex items-start gap-1.5">
          <CornerDownRight
            className="w-3.5 h-3.5 text-[var(--text-tertiary)] shrink-0 mt-0.5"
            strokeWidth={1.5}
          />
          <p className="text-[11.5px] leading-[1.45] text-[var(--text-primary)]">
            {place.tip}
          </p>
        </div>
      )}

      {/* Verified Address & Monospace Coordinates */}
      <div className="mt-2.5 flex items-center justify-between gap-3 text-[11px] text-[var(--text-tertiary)]">
        <div className="flex items-center gap-1 min-w-0">
          <MapPin className="w-3 h-3 shrink-0" strokeWidth={1.5} />
          <span className="truncate">{place.address}</span>
        </div>
        <span className="font-mono text-[10px] shrink-0 tracking-tight">
          {place.latitude.toFixed(4)}, {place.longitude.toFixed(4)}
        </span>
      </div>
    </article>
  );
}
