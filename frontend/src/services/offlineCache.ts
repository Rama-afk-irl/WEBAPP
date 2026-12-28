import {
  API_BASE_URL,
  ApiError,
  FriendSearchResult,
  friendsApi,
  withAuthHeaders,
} from "@/lib/api";

const CACHE_PREFIX = "circlefeed_web_cache:v1:";

export interface SessionBootstrapResponse {
  user?: {
    id: number;
    username: string;
    full_name: string;
    avatar_url: string;
    email?: string;
    phone?: string;
    city?: string;
    bio?: string;
  };
  notifications?: Array<{
    username: string;
    display_name: string;
    avatar_url: string;
    event_type: string;
    days_left: number;
    event_date: string;
  }>;
  show_celebration_popup?: boolean;
  _offline?: boolean;
}

export interface CachedFriendsResponse {
  results: FriendSearchResult[];
  _offline?: boolean;
}

export function isWebNetworkError(err: unknown): boolean {
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return true;
  }
  if (err instanceof TypeError) return true;
  const msg =
    typeof err === "string"
      ? err.toLowerCase()
      : err instanceof Error
        ? err.message.toLowerCase()
        : String(err).toLowerCase();
  return (
    msg.includes("failed to fetch") ||
    msg.includes("networkerror") ||
    msg.includes("network request failed") ||
    msg.includes("err_internet_disconnected") ||
    msg.includes("err_connection_refused") ||
    msg.includes("err_name_not_resolved") ||
    msg.includes("load failed") ||
    msg.includes("timeout")
  );
}

export function readOfflineCache<T>(key: string): T | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null;
    const raw = window.localStorage.getItem(`${CACHE_PREFIX}${key}`);
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function writeOfflineCache<T>(key: string, value: T): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(`${CACHE_PREFIX}${key}`, JSON.stringify(value));
  } catch {
    // Ignore storage quota or restricted storage errors
  }
}

export async function fetchBootstrapWithCache(): Promise<SessionBootstrapResponse> {
  try {
    const res = await fetch(`${API_BASE_URL}/api/me/session-bootstrap`, {
      credentials: "include",
      headers: withAuthHeaders({ Accept: "application/json" }),
    });
    if (res.status === 401) {
      throw new ApiError(401, "Unauthorized");
    }
    if (!res.ok) {
      throw new ApiError(res.status, `Failed to load bootstrap (${res.status})`);
    }
    const data = (await res.json()) as SessionBootstrapResponse;
    writeOfflineCache("bootstrap", data);
    return { ...data, _offline: false };
  } catch (err) {
    if (isWebNetworkError(err)) {
      const cached = readOfflineCache<SessionBootstrapResponse>("bootstrap");
      if (cached) {
        return { ...cached, _offline: true };
      }
      return { _offline: true };
    }
    throw err;
  }
}

export async function fetchFriendsWithCache(): Promise<CachedFriendsResponse> {
  try {
    // Uses friendsApi.search("") so it goes through your real API_BASE_URL & cookies
    const data = await friendsApi.search("");
    const friendsOnly = (data.results || []).filter((p) => p.relation === "friends");
    const payload: CachedFriendsResponse = { results: friendsOnly };
    writeOfflineCache("friends", payload);
    return { ...payload, _offline: false };
  } catch (err) {
    if (isWebNetworkError(err)) {
      const cached = readOfflineCache<CachedFriendsResponse>("friends");
      if (cached) {
        return { results: cached.results ?? [], _offline: true };
      }
      return { results: [], _offline: true };
    }
    throw err;
  }
}

export function cacheViewedFriend(friend: Record<string, unknown>) {
  const username = typeof friend.username === "string" ? friend.username.toLowerCase() : "";
  if (!username) return;
  writeOfflineCache(`friend:${username}`, friend);
}

export function readCachedFriend(username: string): Record<string, unknown> | null {
  return readOfflineCache<Record<string, unknown>>(`friend:${username.toLowerCase()}`);
}
export interface DetailedUserProfile {
  id?: number;
  username: string;
  full_name?: string;
  avatar_url?: string;
  email?: string;
  phone?: string;
  city?: string;
  bio?: string;
  birthday?: string;
  anniversary?: string;
  friends_count?: number;
  posts_count?: number;
  [key: string]: unknown;
}

export async function fetchUserProfileWithCache(
  username: string
): Promise<{ profile: DetailedUserProfile | null; _offline: boolean }> {
  const clean = String(username || "").trim();
  if (!clean) return { profile: null, _offline: false };

  const cached = readCachedFriend(clean) as DetailedUserProfile | null;

  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    return { profile: cached, _offline: true };
  }

  try {
    const res = await fetch(
      `${API_BASE_URL}/api/users/${encodeURIComponent(clean)}`,
      {
        credentials: "include",
        headers: withAuthHeaders({ Accept: "application/json" }),
      }
    );
    if (!res.ok) {
      throw new ApiError(res.status, `Failed to load profile (${res.status})`);
    }
    const profile = (await res.json()) as DetailedUserProfile;
    cacheViewedFriend(profile);
    return { profile, _offline: false };
  } catch (err) {
    if (isWebNetworkError(err)) {
      return { profile: cached, _offline: true };
    }
    if (cached) {
      return { profile: cached, _offline: true };
    }
    throw err;
  }
}