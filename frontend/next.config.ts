import type { NextConfig } from "next";

const isProd = process.env.NODE_ENV === "production";
const defaultApiOrigin = isProd
  ? "https://webapp-o7g2.onrender.com"
  : "http://localhost:8000";

const rawApiUrl = process.env.NEXT_PUBLIC_API_URL;
const apiOrigin = (
  rawApiUrl !== undefined ? rawApiUrl : defaultApiOrigin
).replace(/\/$/, "");

const backendProxyOrigin = (
  process.env.BACKEND_PROXY_URL ||
  (apiOrigin.startsWith("http") ? apiOrigin : "https://webapp-o7g2.onrender.com")
).replace(/\/$/, "");

const wsOrigin = backendProxyOrigin
  .replace(/^https:\/\//i, "wss://")
  .replace(/^http:\/\//i, "ws://");

const supabaseOrigin = (process.env.NEXT_PUBLIC_SUPABASE_URL || "").replace(
  /\/$/,
  ""
);

const connectSrc = [
  "'self'",
  apiOrigin,
  backendProxyOrigin,
  wsOrigin,
  supabaseOrigin,
  "https://accounts.google.com",
  "https://oauth2.googleapis.com",
]
  .filter(Boolean)
  .join(" ");

const imgSrc = [
  "'self'",
  "data:",
  "blob:",
  apiOrigin,
  backendProxyOrigin,
  supabaseOrigin,
  "https://*.supabase.co",
  "https://lh3.googleusercontent.com",
]
  .filter(Boolean)
  .join(" ");

const csp = [
  "default-src 'self'",
  "base-uri 'self'",
  "form-action 'self' https://accounts.google.com",
  "frame-ancestors 'none'",
  "object-src 'none'",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  `img-src ${imgSrc}`,
  "font-src 'self' data:",
  `connect-src ${connectSrc}`,
  "media-src 'self' blob:",
].join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: csp },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  {
    key: "Permissions-Policy",
    value: "camera=(), microphone=(), geolocation=()",
  },
  ...(isProd
    ? [
        {
          key: "Strict-Transport-Security",
          value: "max-age=31536000; includeSubDomains",
        },
      ]
    : []),
];

const nextConfig: NextConfig = {
  allowedDevOrigins: [
    "localhost",
    "127.0.0.1",
    "localhost:3000",
    "127.0.0.1:3000",
  ],
  async rewrites() {
    return [
      {
        source: "/api/:path*",
        destination: `${backendProxyOrigin}/api/:path*`,
      },
    ];
  },
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: securityHeaders,
      },
    ];
  },
};

export default nextConfig;