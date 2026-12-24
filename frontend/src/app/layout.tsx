import type { Metadata } from "next";
import "./globals.css";
import { LanguageProvider } from "@/i18n/LanguageContext";
import { ClientTelemetryInit } from "@/components/ClientTelemetryInit";

export const metadata: Metadata = {
  title: "Social Feed",
  description: "Friends, celebrations, and social feed",
};

const themeInitScript = `
(function () {
  try {
    var params = new URLSearchParams(window.location.search);
    var urlTheme = params.get("theme");
    if (urlTheme === "light" || urlTheme === "dark") {
      localStorage.setItem("theme", urlTheme);
      params.delete("theme");
      var qs = params.toString();
      var cleanUrl = window.location.pathname + (qs ? "?" + qs : "") + window.location.hash;
      window.history.replaceState({}, "", cleanUrl);
    }
  } catch (e) {}

  var saved = null;
  try {
    saved = localStorage.getItem("theme");
  } catch (e) {}
  var prefersDark = window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches;
  var initial = (saved === "light" || saved === "dark") ? saved : (prefersDark ? "dark" : "light");
  document.documentElement.setAttribute("data-theme", initial);
})();
`;

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head />
      <body suppressHydrationWarning>
        <script
          id="theme-init"
          suppressHydrationWarning
          dangerouslySetInnerHTML={{ __html: themeInitScript }}
        />
        <LanguageProvider>
          <ClientTelemetryInit />
          {children}
        </LanguageProvider>
      </body>
    </html>
  );
}