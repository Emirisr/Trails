"use client";

import { ArrowRight, Loader2, Moon, Search, Sun, X } from "lucide-react";
import { DICTIONARY } from "@/lib/i18n";
import type { Locale, ThemeMode } from "@/types/travel";

interface SearchBarProps {
  inputValue: string;
  hasActivePlan: boolean;
  locale: Locale;
  theme: ThemeMode;
  loading: boolean;
  onInputChange: (value: string) => void;
  onSubmit: (query: string) => void;
  onClearAll: () => void;
  onLocaleChange: (locale: Locale) => void;
  onThemeToggle: () => void;
}

export function SearchBar({
  inputValue,
  hasActivePlan,
  locale,
  theme,
  loading,
  onInputChange,
  onSubmit,
  onClearAll,
  onLocaleChange,
  onThemeToggle,
}: SearchBarProps) {
  const dict = DICTIONARY[locale];

  const handleFormSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = inputValue.trim();
    if (trimmed.length >= 2) {
      onSubmit(trimmed);
    }
  };

  const showClear = inputValue.length > 0 || hasActivePlan;

  return (
    <div className="px-4 pt-4 pb-3 border-b border-[var(--border)] bg-[var(--bg)]">
      {/* Bold Typographic Brand Wordmark (No Icon Clutter) */}
      <div className="flex items-center justify-between mb-3.5">
        <button
          type="button"
          onClick={onClearAll}
          className="text-left cursor-pointer focus:outline-none"
        >
          <span
            style={{ fontFamily: "var(--font-brand), var(--font-inter), sans-serif" }}
            className="text-[23px] font-extrabold tracking-[-0.045em] text-[var(--text-primary)] leading-none"
          >
            {dict.appName}
          </span>
        </button>

        {/* Language & Theme controls */}
        <div className="flex items-center gap-1.5">
          <div
            role="group"
            aria-label="Language selector"
            className="inline-flex items-center rounded-lg border border-[var(--border)] bg-[var(--surface)] p-0.5"
          >
            {(["tr", "en"] as const).map((lang) => {
              const active = locale === lang;
              return (
                <button
                  key={lang}
                  type="button"
                  onClick={() => onLocaleChange(lang)}
                  className={`px-2 py-0.5 text-[11px] font-mono uppercase rounded-md transition-colors cursor-pointer ${
                    active
                      ? "bg-[var(--accent)] text-[var(--accent-fg)] font-medium"
                      : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {lang}
                </button>
              );
            })}
          </div>

          <button
            type="button"
            onClick={onThemeToggle}
            title={
              theme === "light" ? dict.toggleThemeDark : dict.toggleThemeLight
            }
            aria-label={
              theme === "light" ? dict.toggleThemeDark : dict.toggleThemeLight
            }
            className="w-7 h-7 rounded-lg border border-[var(--border)] bg-[var(--surface)] flex items-center justify-center text-[var(--text-secondary)] hover:text-[var(--text-primary)] hover:border-[var(--border-strong)] transition-colors cursor-pointer"
          >
            {theme === "light" ? (
              <Moon className="w-3.5 h-3.5" strokeWidth={1.5} />
            ) : (
              <Sun className="w-3.5 h-3.5" strokeWidth={1.5} />
            )}
          </button>
        </div>
      </div>

      {/* Unified Search Input (Never locked while loading — supports instant abort & clear) */}
      <form onSubmit={handleFormSubmit} className="relative">
        <div className="flex items-center h-10 rounded-xl border border-[var(--border)] bg-[var(--surface)] focus-within:border-[var(--text-primary)] transition-colors pl-3 pr-1.5 gap-2">
          <Search
            className="w-4 h-4 text-[var(--text-tertiary)] shrink-0"
            strokeWidth={1.5}
          />
          <input
            type="text"
            value={inputValue}
            onChange={(e) => onInputChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") onClearAll();
            }}
            placeholder={dict.searchPlaceholder}
            aria-label={dict.searchPlaceholder}
            maxLength={200}
            className="w-full bg-transparent text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-tertiary)] focus:outline-none"
          />
          {showClear && (
            <button
              type="button"
              onClick={onClearAll}
              title={dict.clearSearch}
              aria-label={dict.clearSearch}
              className="p-1 text-[var(--text-tertiary)] hover:text-[var(--text-primary)] transition-colors cursor-pointer shrink-0"
            >
              <X className="w-3.5 h-3.5" strokeWidth={1.5} />
            </button>
          )}
          <button
            type="submit"
            disabled={inputValue.trim().length < 2}
            className="h-7 px-2.5 rounded-lg bg-[var(--accent)] text-[var(--accent-fg)] text-[12px] font-medium inline-flex items-center gap-1.5 shrink-0 disabled:opacity-40 transition-opacity cursor-pointer"
          >
            {loading ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" strokeWidth={1.5} />
            ) : (
              <>
                <span>{dict.searchAction}</span>
                <ArrowRight className="w-3 h-3" strokeWidth={1.5} />
              </>
            )}
          </button>
        </div>
      </form>
    </div>
  );
}
