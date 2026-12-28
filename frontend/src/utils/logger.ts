import { API_BASE_URL } from "@/lib/api";

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogPlatform = "mobile" | "web";
export type LogOutcome = "started" | "succeeded" | "failed" | "crashed";

export interface LogErrorInfo {
  name: string;
  message: string;
  stack?: string;
  status?: number;
  fatal?: boolean;
}

export interface LogContext {
  userId?: number | string | null;
  username?: string | null;
  route?: string;
  release?: string;
}

export interface LogOptions {
  traceId?: string;
  durationMs?: number;
  userId?: number | string | null;
  username?: string | null;
  route?: string;
  action?: string;
  intent?: string;
  outcome?: LogOutcome;
  error?: unknown;
  fatal?: boolean;
}

export interface LogEntry {
  ts: string;
  local_ts: string;
  app: "circlefeed";
  platform: LogPlatform;
  env: "development" | "production";
  release?: string;
  session_id: string;
  trace_id?: string;
  user_id: number | string | null;
  username?: string | null;
  route?: string;
  action: string;
  intent?: string;
  outcome?: LogOutcome;
  level: LogLevel;
  event: string;
  duration_ms?: number;
  error?: LogErrorInfo;
  meta?: Record<string, unknown>;
}

const REDACTED_KEY_PATTERN =
  /^(token|password|authorization|cookie|set-cookie|secret|api_?key|access_?token|refresh_?token|body)$/i;
const MAX_DEV_BUFFER = 200;
const MAX_SHIP_QUEUE = 100;
const FLUSH_INTERVAL_MS = 3000;
const FLUSH_BATCH_SIZE = 20;

const isDev =
  typeof process !== "undefined" && process.env.NODE_ENV !== "production";

const SESSION_ID = `web_${Date.now().toString(36)}_${Math.random()
  .toString(36)
  .slice(2, 7)}`;

let currentUserId: number | string | null = null;
let currentUsername: string | null = null;
let currentRoute: string | undefined;
let currentRelease: string | undefined =
  typeof process !== "undefined" && process.env?.NEXT_PUBLIC_APP_VERSION
    ? process.env.NEXT_PUBLIC_APP_VERSION
    : undefined;

let devLogBuffer: LogEntry[] = [];
let shipQueue: LogEntry[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let flushing = false;
let unloadHookAttached = false;
let crashHooksAttached = false;

function formatLocalTimestamp(date: Date): string {
  try {
    return date.toLocaleString();
  } catch {
    return date.toISOString();
  }
}

function normalizeError(err: unknown, fatal = false): LogErrorInfo | undefined {
  if (err === null || err === undefined) return undefined;

  if (err instanceof Error) {
    const status =
      "status" in err && typeof (err as { status?: unknown }).status === "number"
        ? (err as { status: number }).status
        : undefined;
    return {
      name: err.name || "Error",
      message: err.message,
      ...(err.stack ? { stack: err.stack.slice(0, 2500) } : {}),
      ...(typeof status === "number" ? { status } : {}),
      ...(fatal ? { fatal: true } : {}),
    };
  }

  if (typeof err === "object") {
    const obj = err as Record<string, unknown>;
    return {
      name: typeof obj.name === "string" ? obj.name : "Error",
      message:
        typeof obj.message === "string" ? obj.message : JSON.stringify(obj),
      ...(typeof obj.stack === "string"
        ? { stack: obj.stack.slice(0, 2500) }
        : {}),
      ...(typeof obj.status === "number" ? { status: obj.status } : {}),
      ...(fatal ? { fatal: true } : {}),
    };
  }

  return {
    name: "Error",
    message: String(err),
    ...(fatal ? { fatal: true } : {}),
  };
}

function sanitizeValue(
  value: unknown,
  depth = 0,
  seen = new WeakSet<object>()
): unknown {
  if (value === null || value === undefined) return value;
  if (depth > 4) return "[MAX_DEPTH]";

  if (value instanceof Error) {
    return { name: value.name, message: value.message };
  }

  if (typeof value !== "object") return value;
  if (seen.has(value)) return "[CIRCULAR]";
  seen.add(value);

  if (Array.isArray(value)) {
    return value
      .slice(0, 25)
      .map((item) => sanitizeValue(item, depth + 1, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = REDACTED_KEY_PATTERN.test(k.trim())
      ? "[REDACTED]"
      : sanitizeValue(v, depth + 1, seen);
  }
  return out;
}

function sanitizeMeta(
  meta?: Record<string, unknown>
): Record<string, unknown> | undefined {
  if (!meta) return undefined;
  return sanitizeValue(meta) as Record<string, unknown>;
}

function getCurrentRoute(): string {
  if (currentRoute) return currentRoute;
  if (typeof window !== "undefined" && window.location?.pathname) {
    return window.location.pathname;
  }
  return "ssr";
}

export function getSessionId(): string {
  return SESSION_ID;
}

export function setLogContext(ctx: LogContext): void {
  if (ctx.userId !== undefined) currentUserId = ctx.userId;
  if (ctx.username !== undefined) currentUsername = ctx.username;
  if (ctx.route !== undefined) currentRoute = ctx.route;
  if (ctx.release !== undefined) currentRelease = ctx.release;
}

export function clearLogUserContext(): void {
  currentUserId = null;
  currentUsername = null;
}

export function createTraceId(prefix = "req"): string {
  return `${prefix}_${Date.now().toString(36)}_${Math.random()
    .toString(36)
    .slice(2, 7)}`;
}

async function flushShipQueue() {
  if (flushing || shipQueue.length === 0 || typeof fetch === "undefined") return;
  flushing = true;
  const batch = shipQueue.splice(0, FLUSH_BATCH_SIZE);

  try {
    let authToken: string | null = null;
    try {
      authToken =
        typeof window !== "undefined" && window.localStorage
          ? window.localStorage.getItem("circlefeed_web_auth_token")
          : null;
    } catch {}
    const res = await fetch(`${API_BASE_URL}/api/logs`, {
      method: "POST",
      credentials: "include",
      keepalive: true,
      headers: {
        "Content-Type": "application/json",
        "X-Client-Platform": "web",
        "X-Session-Id": SESSION_ID,
        ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
      },
      body: JSON.stringify({ entries: batch }),
    });
    if (!res.ok && res.status >= 500) {
      shipQueue = [...batch, ...shipQueue].slice(-MAX_SHIP_QUEUE);
    }
  } catch {
    shipQueue = [...batch, ...shipQueue].slice(-MAX_SHIP_QUEUE);
  } finally {
    flushing = false;
    if (shipQueue.length > 0) {
      scheduleFlush();
    }
  }
}

function scheduleFlush() {
  if (flushTimer !== null || typeof setTimeout === "undefined") return;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushShipQueue();
  }, FLUSH_INTERVAL_MS);
}

function sendBeaconBatch(entries: LogEntry[]): void {
  if (entries.length === 0) return;
  const payload = JSON.stringify({ entries });
  if (
    typeof navigator !== "undefined" &&
    typeof navigator.sendBeacon === "function"
  ) {
    const blob = new Blob([payload], { type: "application/json" });
    navigator.sendBeacon(`${API_BASE_URL}/api/logs`, blob);
  } else {
    shipQueue = [...entries, ...shipQueue].slice(-MAX_SHIP_QUEUE);
    void flushShipQueue();
  }
}

function attachUnloadFlush() {
  if (unloadHookAttached || typeof window === "undefined") return;
  unloadHookAttached = true;
  window.addEventListener("pagehide", () => {
    if (shipQueue.length === 0) return;
    sendBeaconBatch(shipQueue.splice(0, FLUSH_BATCH_SIZE));
  });
}

export function installCrashHandlers(): void {
  if (crashHooksAttached || typeof window === "undefined") return;
  crashHooksAttached = true;

  window.addEventListener("error", (event) => {
    logEvent(
      "error",
      "window_error",
      {
        filename: event.filename,
        lineno: event.lineno,
        colno: event.colno,
      },
      {
        action: "page_runtime",
        intent: "Keep web app running without crashing",
        outcome: "crashed",
        error: event.error ?? event.message,
        fatal: true,
      }
    );
    if (shipQueue.length > 0) {
      sendBeaconBatch(shipQueue.splice(0, FLUSH_BATCH_SIZE));
    }
  });

  window.addEventListener("unhandledrejection", (event) => {
    logEvent(
      "error",
      "unhandled_promise_rejection",
      undefined,
      {
        action: "async_operation",
        intent: "Complete pending background request",
        outcome: "failed",
        error: event.reason,
        fatal: false,
      }
    );
  });
}

function formatConsoleLine(entry: LogEntry): string {
  const userLabel =
    entry.user_id !== null
      ? entry.username
        ? `${entry.user_id}(@${entry.username})`
        : String(entry.user_id)
      : "anon";

  const parts = [
    `[${entry.app}:${entry.platform}]`,
    entry.level.toUpperCase(),
    `at=${entry.local_ts}`,
    `user=${userLabel}`,
    `action=${entry.action}`,
    ...(entry.outcome ? [`outcome=${entry.outcome}`] : []),
    `event=${entry.event}`,
    `route=${entry.route ?? "-"}`,
    `sess=${entry.session_id}`,
  ];
  if (entry.trace_id) parts.push(`trace=${entry.trace_id}`);
  if (typeof entry.duration_ms === "number") {
    parts.push(`dur=${entry.duration_ms}ms`);
  }
  if (entry.error) {
    parts.push(`err=${entry.error.name}:${entry.error.message}`);
  }
  const metaJson = entry.meta ? ` ${JSON.stringify(entry.meta)}` : "";
  const stackLine = entry.error?.stack ? `\n${entry.error.stack}` : "";
  return `${parts.join(" ")}${metaJson}${stackLine}`;
}

export function logEvent(
  level: LogLevel,
  event: string,
  meta?: Record<string, unknown>,
  opts?: LogOptions
) {
  if (!isDev && level === "debug") return;

  attachUnloadFlush();
  installCrashHandlers();

  const now = new Date();
  const resolvedUserId =
    opts?.userId !== undefined ? opts.userId : currentUserId;
  const resolvedUsername =
    opts?.username !== undefined ? opts.username : currentUsername;
  const resolvedRoute =
    opts?.route !== undefined ? opts.route : getCurrentRoute();
  const errorInfo = normalizeError(opts?.error, opts?.fatal);

  const entry: LogEntry = {
    ts: now.toISOString(),
    local_ts: formatLocalTimestamp(now),
    app: "circlefeed",
    platform: "web",
    env: isDev ? "development" : "production",
    ...(currentRelease ? { release: currentRelease } : {}),
    session_id: SESSION_ID,
    ...(opts?.traceId ? { trace_id: opts.traceId } : {}),
    user_id: resolvedUserId,
    ...(resolvedUsername !== undefined ? { username: resolvedUsername } : {}),
    route: resolvedRoute,
    action: opts?.action ?? event,
    ...(opts?.intent ? { intent: opts.intent } : {}),
    outcome:
      opts?.outcome ??
      (errorInfo ? (errorInfo.fatal ? "crashed" : "failed") : undefined),
    level,
    event,
    ...(typeof opts?.durationMs === "number"
      ? { duration_ms: opts.durationMs }
      : {}),
    ...(errorInfo ? { error: errorInfo } : {}),
    ...(meta ? { meta: sanitizeMeta(meta) } : {}),
  };

  if (isDev) {
    devLogBuffer = [...devLogBuffer.slice(-(MAX_DEV_BUFFER - 1)), entry];
    const line = formatConsoleLine(entry);
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.log(line);
  }

  shipQueue = [...shipQueue.slice(-(MAX_SHIP_QUEUE - 1)), entry];
  if (shipQueue.length >= FLUSH_BATCH_SIZE || level === "error") {
    void flushShipQueue();
  } else {
    scheduleFlush();
  }
}

export function getDevLogs(): LogEntry[] {
  if (!isDev) return [];
  return [...devLogBuffer];
}

/** Dev-only helper: call from DevTools console (e.g. copy(getDevLogsJson())) */
export function getDevLogsJson(): string {
  if (!isDev) return "[]";
  return JSON.stringify(devLogBuffer, null, 2);
}

export function clearDevLogs(): void {
  if (!isDev) return;
  devLogBuffer = [];
}
if (typeof window !== "undefined" && process.env.NODE_ENV !== "production") {
  (window as unknown as Record<string, unknown>).__cfLogs = {
    getDevLogs,
    getDevLogsJson,
    clearDevLogs,
  };
}