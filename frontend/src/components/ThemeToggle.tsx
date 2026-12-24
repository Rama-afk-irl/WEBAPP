"use client";

import { useEffect, useState } from "react";
import { applyTheme, readSavedTheme, ThemeMode, THEME_STORAGE_KEY } from "@/lib/theme";

export function ThemeToggle() {
  const [theme, setTheme] = useState<ThemeMode>("light");
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);

    const syncTheme = () => {
      const latest = readSavedTheme();
      applyTheme(latest, false);
      setTheme(latest);
    };

    syncTheme();

    const handleStorage = (event: StorageEvent) => {
      if (event.key === THEME_STORAGE_KEY || event.key === null) {
        syncTheme();
      }
    };

    const handleVisibility = () => {
      if (document.visibilityState === "visible") {
        syncTheme();
      }
    };

    window.addEventListener("storage", handleStorage);
    window.addEventListener("focus", syncTheme);
    document.addEventListener("visibilitychange", handleVisibility);

    return () => {
      window.removeEventListener("storage", handleStorage);
      window.removeEventListener("focus", syncTheme);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, []);

  function handleToggle() {
    const next: ThemeMode = theme === "dark" ? "light" : "dark";
    applyTheme(next, true);
    setTheme(next);
  }

  const label = !mounted
    ? "🌙 Dark"
    : theme === "dark"
      ? "☀️ Light"
      : "🌙 Dark";

  return (
    <button
      type="button"
      onClick={handleToggle}
      className="pill-btn"
      aria-label="Toggle color theme"
      suppressHydrationWarning
    >
      {label}
    </button>
  );
}