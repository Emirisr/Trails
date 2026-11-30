"use client";

import { DICTIONARY } from "@/lib/i18n";
import {
  CATEGORIES,
  type CategoryId,
  type FilterCategory,
  type Locale,
} from "@/types/travel";
import { HorizontalScroller } from "./HorizontalScroller";

interface CategoryTabsProps {
  activeCategory: FilterCategory;
  locale: Locale;
  counts: Record<CategoryId, number>;
  totalCount: number;
  onSelect: (category: FilterCategory) => void;
}

export function CategoryTabs({
  activeCategory,
  locale,
  counts,
  totalCount,
  onSelect,
}: CategoryTabsProps) {
  const dict = DICTIONARY[locale];

  return (
    <div className="px-3 py-2.5 border-b border-[var(--border)] bg-[var(--bg)]">
      <HorizontalScroller
        role="tablist"
        ariaLabel="Categories"
      >
        <button
          type="button"
          role="tab"
          aria-selected={activeCategory === "all"}
          onClick={() => onSelect("all")}
          className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[12px] border shrink-0 transition-colors cursor-pointer ${
            activeCategory === "all"
              ? "bg-[var(--accent)] text-[var(--accent-fg)] border-[var(--accent)] font-medium"
              : "bg-[var(--surface)] text-[var(--text-secondary)] border-[var(--border)] hover:text-[var(--text-primary)] hover:border-[var(--border-strong)]"
          }`}
        >
          <span>{dict.allCategories}</span>
          <span
            className={`font-mono text-[10px] ${
              activeCategory === "all"
                ? "opacity-80"
                : "text-[var(--text-tertiary)]"
            }`}
          >
            {totalCount}
          </span>
        </button>

        {CATEGORIES.map((cat) => {
          const isActive = activeCategory === cat.id;
          const count = counts[cat.id] ?? 0;

          return (
            <button
              key={cat.id}
              type="button"
              role="tab"
              aria-selected={isActive}
              onClick={() => onSelect(cat.id)}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[12px] border shrink-0 transition-colors cursor-pointer ${
                isActive
                  ? "bg-[var(--accent)] text-[var(--accent-fg)] border-[var(--accent)] font-medium"
                  : "bg-[var(--surface)] text-[var(--text-secondary)] border-[var(--border)] hover:text-[var(--text-primary)] hover:border-[var(--border-strong)]"
              }`}
            >
              <span
                className="w-1.5 h-1.5 rounded-full shrink-0"
                style={{ backgroundColor: cat.color }}
                aria-hidden="true"
              />
              <span>{cat.label[locale]}</span>
              <span
                className={`font-mono text-[10px] ${
                  isActive ? "opacity-80" : "text-[var(--text-tertiary)]"
                }`}
              >
                {count}
              </span>
            </button>
          );
        })}
      </HorizontalScroller>
    </div>
  );
}
