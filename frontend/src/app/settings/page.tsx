"use client";

import { MouseEvent, useCallback, useEffect, useRef, useState } from "react";
import { API_BASE_URL, BACKEND_ORIGIN, clearAuthToken, withAuthHeaders } from "@/lib/api";
import { useLanguage } from "@/i18n/LanguageContext";
import LoggedInDevicesCard from "@/components/LoggedInDevicesCard";
import { ThemeToggle } from "@/components/ThemeToggle";
import { readSavedTheme, THEME_STORAGE_KEY, ThemeMode } from "@/lib/theme";

interface ActivityLogItem {
  id: number | string;
  action?: string;
  summary?: string;
  created_at?: string;
}

const PRESET_LANGUAGES = [
  { code: "en", label: "English" },
  { code: "ta", label: "Tamil (தமிழ்)" },
  { code: "hi", label: "Hindi (हिन्दी)" },
  { code: "ml", label: "Malayalam (മലയാളம்)" },
  { code: "te", label: "Telugu (తెలుగు)" },
  { code: "kn", label: "Kannada (ಕನ್ನಡ)" },
  { code: "es", label: "Spanish" },
  { code: "fr", label: "French" },
  { code: "de", label: "German" },
  { code: "ja", label: "Japanese" },
];

const ACTIVITY_PAGE_SIZE = 15;

export default function SettingsPage() {
  const langCtx = useLanguage() as {
    t: (text: string) => string;
    language?: string;
    setLanguage?: (lang: string) => void;
  };
  const { t } = langCtx;

  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);

  const setLanguageRef = useRef(langCtx.setLanguage);
  useEffect(() => {
    setLanguageRef.current = langCtx.setLanguage;
  }, [langCtx.setLanguage]);

  const [theme, setTheme] = useState<ThemeMode>("light");
  const [isOffline, setIsOffline] = useState(false);
  const [selectedLang, setSelectedLang] = useState("en");
  const [customLangMode, setCustomLangMode] = useState(false);
  const [customLangInput, setCustomLangInput] = useState("");
  const [langStatus, setLangStatus] = useState("");

  const [activityItems, setActivityItems] = useState<ActivityLogItem[]>([]);
  const [activityCount, setActivityCount] = useState(0);
  const [totalPosts, setTotalPosts] = useState(0);
  const [totalComments, setTotalComments] = useState(0);
  const [totalReactions, setTotalReactions] = useState(0);
  const [hasMoreActivity, setHasMoreActivity] = useState(false);
  const [loadingActivity, setLoadingActivity] = useState(true);
  const [loadingMoreActivity, setLoadingMoreActivity] = useState(false);
  const [activityErrorType, setActivityErrorType] = useState<"" | "timeout" | "error">("");

  const activityAbortRef = useRef<AbortController | null>(null);
  const langStatusTimerRef = useRef<number | null>(null);

  const persistLanguagePreference = useCallback((nextLangRaw: string) => {
    const clean = nextLangRaw.trim().toLowerCase() || "en";
    setSelectedLang(clean);

    try {
      window.localStorage.setItem("circlefeed_language", clean);
      document.cookie = `circlefeed_lang=${encodeURIComponent(
        clean
      )}; path=/; max-age=31536000; SameSite=Lax`;
    } catch {
      // Ignore storage errors
    }

    if (typeof document !== "undefined") {
      document.documentElement.setAttribute("lang", clean);
    }

    if (typeof setLanguageRef.current === "function") {
      setLanguageRef.current(clean);
    }

    setLangStatus(tRef.current("Language updated"));
    if (langStatusTimerRef.current) {
      window.clearTimeout(langStatusTimerRef.current);
    }
    langStatusTimerRef.current = window.setTimeout(() => {
      setLangStatus("");
    }, 2500);
  }, []);

  useEffect(() => {
    const offline =
      typeof navigator !== "undefined" && navigator.onLine === false;
    setIsOffline(offline);

    let resolved = (langCtx.language || "").trim().toLowerCase();

    if (typeof window !== "undefined") {
      const attrTheme = document.documentElement.getAttribute("data-theme");
      if (attrTheme === "dark" || attrTheme === "light") {
        setTheme(attrTheme);
      } else {
        setTheme(readSavedTheme());
      }

      const params = new URLSearchParams(window.location.search);
      const urlTheme = params.get("theme");
      const urlLang = params.get("lang");
      let changedQuery = false;

      if (urlTheme === "light" || urlTheme === "dark") {
        setTheme(urlTheme);
        try {
          window.localStorage.setItem(THEME_STORAGE_KEY, urlTheme);
        } catch {}
        document.documentElement.setAttribute("data-theme", urlTheme);
        params.delete("theme");
        changedQuery = true;
      }

      if (urlLang && urlLang.trim()) {
        resolved = urlLang.trim().toLowerCase();
        params.delete("lang");
        changedQuery = true;
      }

      if (changedQuery && window.history?.replaceState) {
        const cleanUrl =
          window.location.pathname +
          (params.toString() ? `?${params.toString()}` : "");
        window.history.replaceState({}, "", cleanUrl);
      }

      if (!resolved) {
        try {
          const cookieMatch = document.cookie.match(
            /(?:^|; )circlefeed_lang=([^;]*)/
          );
          const fromCookie = cookieMatch
            ? decodeURIComponent(cookieMatch[1])
            : "";
          resolved = (
            window.localStorage.getItem("circlefeed_language") ||
            fromCookie ||
            document.documentElement.getAttribute("lang") ||
            "en"
          )
            .trim()
            .toLowerCase();
        } catch {
          resolved = "en";
        }
      }
    }

    const finalLang = resolved || "en";
    setSelectedLang(finalLang);
    const isPreset = PRESET_LANGUAGES.some((p) => p.code === finalLang);
    if (!isPreset) {
      setCustomLangMode(true);
      setCustomLangInput(finalLang);
    }

    function syncThemeFromDomOrStorage() {
      const attr = document.documentElement.getAttribute("data-theme");
      if (attr === "dark" || attr === "light") {
        setTheme(attr);
        return;
      }
      setTheme(readSavedTheme());
    }

    function onOffline() {
      setIsOffline(true);
    }
    function onOnline() {
      setIsOffline(false);
    }
    function onStorage(e: StorageEvent) {
      if (
        (!e.key || e.key === THEME_STORAGE_KEY) &&
        (e.newValue === "dark" || e.newValue === "light")
      ) {
        setTheme(e.newValue);
      }
    }

    const observer =
      typeof MutationObserver !== "undefined"
        ? new MutationObserver(syncThemeFromDomOrStorage)
        : null;
    if (observer && typeof document !== "undefined") {
      observer.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["data-theme"],
      });
    }

    window.addEventListener("offline", onOffline);
    window.addEventListener("online", onOnline);
    window.addEventListener("storage", onStorage);
    return () => {
      observer?.disconnect();
      window.removeEventListener("offline", onOffline);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("storage", onStorage);
    };
  }, [langCtx.language]);

  const loadActivity = useCallback(async (offset = 0, append = false) => {
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      setIsOffline(true);
      setLoadingActivity(false);
      return;
    }

    if (activityAbortRef.current) {
      activityAbortRef.current.abort();
    }

    const controller = new AbortController();
    activityAbortRef.current = controller;

    if (append) {
      setLoadingMoreActivity(true);
    } else {
      setLoadingActivity(true);
    }
    setActivityErrorType("");

    let timedOut = false;
    const timer = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 12000);

    try {
      const res = await fetch(
        `${API_BASE_URL}/api/activity-logs?limit=${ACTIVITY_PAGE_SIZE}&offset=${offset}`,
        {
          credentials: "include",
          headers: withAuthHeaders({ Accept: "application/json" }),
          signal: controller.signal,
        }
      );
      if (res.status === 401) {
        clearAuthToken();
        throw new Error("HTTP 401");
      }
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = await res.json();
      if (controller.signal.aborted) return;

      const fetched: ActivityLogItem[] = Array.isArray(data.logs)
        ? data.logs
        : [];

      setTotalPosts(
        typeof data.total_posts === "number" ? data.total_posts : 0
      );
      setTotalComments(
        typeof data.total_comments === "number" ? data.total_comments : 0
      );
      setTotalReactions(
        typeof data.total_reactions === "number" ? data.total_reactions : 0
      );
      setActivityCount(
        typeof data.total_count === "number"
          ? data.total_count
          : fetched.length
      );
      setHasMoreActivity(Boolean(data.has_more));

      setActivityItems((prev) => {
        if (!append) return fetched;
        const seen = new Set(prev.map((item) => item.id));
        return [...prev, ...fetched.filter((item) => !seen.has(item.id))];
      });
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError" && !timedOut) {
        return;
      }
      setActivityErrorType(timedOut ? "timeout" : "error");
    } finally {
      window.clearTimeout(timer);
      if (activityAbortRef.current === controller) {
        activityAbortRef.current = null;
        setLoadingActivity(false);
        setLoadingMoreActivity(false);
      }
    }
  }, []);

  useEffect(() => {
    loadActivity(0, false);
    return () => {
      activityAbortRef.current?.abort();
      if (langStatusTimerRef.current) {
        window.clearTimeout(langStatusTimerRef.current);
      }
    };
  }, [loadActivity]);

  function buildDashboardUrl(): string {
    return `${BACKEND_ORIGIN}/dashboard?theme=${encodeURIComponent(
      theme
    )}&lang=${encodeURIComponent(selectedLang)}`;
  }

  function handleBackToDashboard(e: MouseEvent<HTMLAnchorElement>) {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) {
      return;
    }
    e.preventDefault();
    window.location.href = buildDashboardUrl();
  }

  function formatTime(iso?: string) {
    if (!iso) return "";
    try {
      const parsed = new Date(iso);
      if (Number.isNaN(parsed.getTime())) return iso;
      return parsed.toLocaleString([], {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
    } catch {
      return iso;
    }
  }

  return (
    <>
      <header className="topbar">
        <a href="/" className="brand">
          <span className="brand-dot">C</span>
          <span>CircleFeed</span>
        </a>

        <div className="topbar-actions">
          <ThemeToggle />
          <a
            href={buildDashboardUrl()}
            onClick={handleBackToDashboard}
            className="icon-pill"
            style={{ textDecoration: "none" }}
          >
            <span>← {t("Profile Dashboard")}</span>
          </a>
          <a
            href="/"
            className="btn-publish"
            style={{
              textDecoration: "none",
              display: "inline-flex",
              alignItems: "center",
            }}
          >
            {t("Social Feed")}
          </a>
        </div>
      </header>

      <div className="feed-shell" style={{ maxWidth: 820 }}>
        {isOffline && (
          <div
            className="alert-err"
            style={{
              background: "rgba(245, 158, 11, 0.14)",
              color: "#d97706",
              borderColor: "rgba(245, 158, 11, 0.35)",
            }}
          >
            {t(
              "Offline mode: connect to the internet to manage active devices or load recent activity."
            )}
          </div>
        )}

        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            marginBottom: 16,
            flexWrap: "wrap",
            gap: 10,
          }}
        >
          <div>
            <h1 style={{ margin: 0, fontSize: 22 }}>{t("Settings")}</h1>
            <p className="meta" style={{ margin: "4px 0 0" }}>
              {t(
                "Manage your appearance, language preferences, active devices, and account activity."
              )}
            </p>
          </div>
        </div>

        <div className="card">
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
            }}
          >
            <div>
              <h2 style={{ margin: 0, fontSize: 17 }}>{t("Appearance")}</h2>
              <div className="meta" style={{ marginTop: 2 }}>
                {t("Switch between light and dark mode across your session")}
              </div>
            </div>

            <ThemeToggle />
          </div>
        </div>

        <div className="card">
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 12,
            }}
          >
            <div>
              <h2 style={{ margin: 0, fontSize: 17 }}>
                {t("Website Language")}
              </h2>
              <div className="meta" style={{ marginTop: 2 }}>
                {t("Applies across the entire website on demand")}
              </div>
            </div>

            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                flexWrap: "wrap",
              }}
            >
              <select
                aria-label={t("Website Language")}
                className="icon-pill"
                style={{
                  height: 36,
                  padding: "0 12px",
                  fontSize: 13.5,
                  fontWeight: 600,
                  cursor: "pointer",
                  minWidth: 175,
                }}
                value={customLangMode ? "custom" : selectedLang}
                onChange={(e) => {
                  const val = e.target.value;
                  if (val === "custom") {
                    setCustomLangMode(true);
                    return;
                  }
                  setCustomLangMode(false);
                  persistLanguagePreference(val);
                }}
              >
                {PRESET_LANGUAGES.map((lang) => (
                  <option key={lang.code} value={lang.code}>
                    {lang.label}
                  </option>
                ))}
                <option value="custom">{t("Other language code...")}</option>
              </select>

              {customLangMode && (
                <>
                  <input
                    type="text"
                    className="url-pill"
                    placeholder="e.g. ar, ko"
                    value={customLangInput}
                    onChange={(e) => setCustomLangInput(e.target.value)}
                    style={{ width: 96, height: 36 }}
                  />
                  <button
                    type="button"
                    className="btn-publish"
                    style={{ height: 36, cursor: "pointer" }}
                    onClick={() => {
                      if (!customLangInput.trim()) return;
                      persistLanguagePreference(customLangInput);
                    }}
                  >
                    {t("Change Language")}
                  </button>
                </>
              )}

              {langStatus && (
                <span
                  className="meta"
                  style={{ color: "#059669", fontWeight: 600 }}
                >
                  {langStatus}
                </span>
              )}
            </div>
          </div>
        </div>

        {!isOffline ? (
          <LoggedInDevicesCard
            apiBaseUrl={API_BASE_URL}
            onCurrentSessionRevoked={() => {
              window.location.href = "/";
            }}
          />
        ) : (
          <div className="card">
            <h2 style={{ marginTop: 0, fontSize: 17 }}>
              {t("Logged-In Devices")}
            </h2>
            <div className="meta">
              {t("Active sessions require an internet connection.")}
            </div>
          </div>
        )}

        <div className="card">
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: 8,
              marginBottom: 6,
            }}
          >
            <h2 style={{ margin: 0, fontSize: 17 }}>
              {t("Account Activity")} ({activityCount})
            </h2>
            <button
              type="button"
              className="btn-mini subtle"
              disabled={loadingActivity || isOffline}
              onClick={() => loadActivity(0, false)}
            >
              {t("Refresh")}
            </button>
          </div>

          <p className="meta" style={{ margin: "0 0 6px" }}>
            {t("Posts")}: <strong>{totalPosts}</strong> &bull;{" "}
            {t("Comments")}: <strong>{totalComments}</strong> &bull;{" "}
            {t("Reactions")}: <strong>{totalReactions}</strong>
          </p>
          <p className="meta" style={{ margin: "0 0 14px" }}>
            {t("Recent posts, reactions, and replies recorded on your account.")}
          </p>

          {activityErrorType && (
            <div className="alert-err" style={{ marginBottom: 12 }}>
              {activityErrorType === "timeout"
                ? t("Loading account activity timed out. Click Refresh to try again.")
                : t("Could not load your account activity.")}
            </div>
          )}

          {isOffline ? (
            <div className="meta">
              {t("Activity log requires an internet connection.")}
            </div>
          ) : loadingActivity ? (
            <div className="meta">{t("Loading your recent activity...")}</div>
          ) : activityItems.length === 0 ? (
            <div className="meta">{t("No account activity recorded yet.")}</div>
          ) : (
            <div>
              {activityItems.map((item) => (
                <div key={item.id} className="friend-row">
                  <div style={{ fontSize: 13.5, fontWeight: 500 }}>
                    {item.summary || item.action}
                  </div>
                  <div className="meta" style={{ whiteSpace: "nowrap" }}>
                    {formatTime(item.created_at)}
                  </div>
                </div>
              ))}
            </div>
          )}

          {hasMoreActivity && !isOffline && (
            <div style={{ marginTop: 14, textAlign: "center" }}>
              <button
                type="button"
                className="btn-mini subtle"
                disabled={loadingMoreActivity}
                onClick={() => loadActivity(activityItems.length, true)}
              >
                {loadingMoreActivity
                  ? t("Loading...")
                  : t("Show older activity")}
              </button>
            </div>
          )}
        </div>
      </div>
    </>
  );
}