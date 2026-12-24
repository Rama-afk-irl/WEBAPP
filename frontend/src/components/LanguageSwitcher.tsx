"use client";

import React, { useState } from "react";
import { useLanguage } from "@/i18n/LanguageContext";

const COMMON_LANGUAGES = [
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

export function LanguageSwitcher() {
  const { language, setLanguage, translating } = useLanguage();
  const [customOpen, setCustomOpen] = useState(false);
  const [customCode, setCustomCode] = useState("");

  const isPreset = COMMON_LANGUAGES.some((l) => l.code === language);

  return (
    <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
      <select
        aria-label="Language"
        value={isPreset ? language : "custom"}
        onChange={(e) => {
          if (e.target.value === "custom") {
            setCustomOpen(true);
          } else {
            setCustomOpen(false);
            setLanguage(e.target.value);
          }
        }}
        className="icon-pill"
        style={{
          height: 34,
          padding: "0 10px",
          fontSize: 12.5,
          fontWeight: 600,
          cursor: "pointer",
        }}
      >
        {COMMON_LANGUAGES.map((lang) => (
          <option key={lang.code} value={lang.code}>
            🌐 {lang.label}
          </option>
        ))}
        <option value="custom">
          {!isPreset ? `🌐 Custom (${language})` : "🌐 Other language code..."}
        </option>
      </select>

      {(customOpen || !isPreset) && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (customCode.trim()) {
              setLanguage(customCode.trim().toLowerCase());
              setCustomCode("");
              setCustomOpen(false);
            }
          }}
          style={{ display: "inline-flex", alignItems: "center", gap: 4 }}
        >
          <input
            type="text"
            value={customCode}
            onChange={(e) => setCustomCode(e.target.value)}
            placeholder="e.g. ar, ko"
            className="comment-input"
            style={{ width: 84, height: 32, padding: "0 8px", fontSize: 12 }}
          />
          <button type="submit" className="btn-mini">
            Apply
          </button>
        </form>
      )}

      {translating && <span className="meta">...</span>}
    </div>
  );
}
