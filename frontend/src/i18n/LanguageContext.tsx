"use client";

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { API_BASE_URL, withAuthHeaders } from "@/lib/api";

const LANG_STORAGE_KEY = "circlefeed_language";
const CACHE_STORAGE_KEY = "circlefeed_translation_cache_v1";
const LANG_COOKIE_NAME = "circlefeed_lang";

type CacheMap = Record<string, Record<string, string>>;

interface LanguageContextValue {
  language: string;
  setLanguage: (nextLang: string) => void;
  t: (text: string) => string;
  translating: boolean;
}

const LanguageContext = createContext<LanguageContextValue>({
  language: "en",
  setLanguage: () => {},
  t: (text) => text,
  translating: false,
});

function readCookieLang(): string | null {
  try {
    const match = document.cookie.match(
      new RegExp(`(?:^|; )${LANG_COOKIE_NAME}=([^;]*)`)
    );
    return match ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

function writeCookieLang(lang: string) {
  try {
    document.cookie = `${LANG_COOKIE_NAME}=${encodeURIComponent(
      lang
    )}; path=/; max-age=31536000; SameSite=Lax`;
  } catch {
    // Ignore cookie errors
  }
}

function loadCache(): CacheMap {
  try {
    const raw = window.localStorage.getItem(CACHE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function saveCache(cache: CacheMap) {
  try {
    window.localStorage.setItem(CACHE_STORAGE_KEY, JSON.stringify(cache));
  } catch {
    // Ignore storage quota errors
  }
}

export function LanguageProvider({ children }: { children: React.ReactNode }) {
  const [language, setLanguageState] = useState<string>("en");
  const [cache, setCache] = useState<CacheMap>({});
  const [translating, setTranslating] = useState<boolean>(false);

  const cacheRef = useRef<CacheMap>({});
  cacheRef.current = cache;

  const fetchMissingTranslations = useCallback(
    async (targetLang: string, strings: string[]) => {
      if (!targetLang || targetLang === "en" || strings.length === 0) return;
      const existingMap = cacheRef.current[targetLang] || {};
      const missing = Array.from(
        new Set(strings.filter((s) => s && s.trim() && !existingMap[s]))
      );
      if (missing.length === 0) return;

      setTranslating(true);
      try {
        const res = await fetch(`${API_BASE_URL}/api/translate`, {
          method: "POST",
          headers: withAuthHeaders({ "Content-Type": "application/json" }),
          credentials: "include",
          body: JSON.stringify({
            texts: missing,
            source_lang: "en",
            target_lang: targetLang,
          }),
        });
        if (!res.ok) return;
        const data = await res.json();
        const translations: string[] = Array.isArray(data.translations)
          ? data.translations
          : [];

        setCache((prev) => {
          const nextLangMap = { ...(prev[targetLang] || {}) };
          missing.forEach((src, i) => {
            if (typeof translations[i] === "string" && translations[i].trim()) {
              nextLangMap[src] = translations[i];
            }
          });
          const updated = { ...prev, [targetLang]: nextLangMap };
          cacheRef.current = updated;
          saveCache(updated);
          return updated;
        });
      } catch {
        // Keep original strings if request fails
      } finally {
        setTranslating(false);
      }
    },
    []
  );

  useEffect(() => {
    const initialCache = loadCache();
    setCache(initialCache);
    cacheRef.current = initialCache;

    let resolved = "en";
    try {
      const params = new URLSearchParams(window.location.search);
      const urlLang = params.get("lang");
      if (urlLang && urlLang.trim()) {
        resolved = urlLang.trim().toLowerCase();
        params.delete("lang");
        const qs = params.toString();
        const cleanUrl =
          window.location.pathname +
          (qs ? "?" + qs : "") +
          window.location.hash;
        window.history.replaceState({}, "", cleanUrl);
      } else {
        const stored = window.localStorage.getItem(LANG_STORAGE_KEY);
        const cookieLang = readCookieLang();
        const candidate = (stored || cookieLang || "en").trim().toLowerCase();
        if (candidate) resolved = candidate;
      }
      window.localStorage.setItem(LANG_STORAGE_KEY, resolved);
      writeCookieLang(resolved);
      document.documentElement.lang = resolved;
    } catch {
      // Ignore storage access errors
    }

    setLanguageState(resolved);
  }, []);

  const setLanguage = useCallback((nextLang: string) => {
    const normalized = (nextLang || "en").trim().toLowerCase();
    setLanguageState(normalized);
    try {
      window.localStorage.setItem(LANG_STORAGE_KEY, normalized);
      writeCookieLang(normalized);
      document.documentElement.lang = normalized;
    } catch {
      // Ignore storage errors
    }
  }, []);

  const t = useCallback(
    (text: string) => {
      if (!language || language === "en" || !text.trim()) return text;
      const cached = cache[language]?.[text];
      if (cached) return cached;
      if (typeof window !== "undefined") {
        queueMicrotask(() => {
          fetchMissingTranslations(language, [text]);
        });
      }
      return text;
    },
    [cache, fetchMissingTranslations, language]
  );

  const value = useMemo(
    () => ({ language, setLanguage, t, translating }),
    [language, setLanguage, t, translating]
  );

  return (
    <LanguageContext.Provider value={value}>{children}</LanguageContext.Provider>
  );
}

export function useLanguage() {
  return useContext(LanguageContext);
}