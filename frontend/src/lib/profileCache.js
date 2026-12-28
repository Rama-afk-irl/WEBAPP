const CACHE_PREFIX = "circlefeed_profile_v1:";

export function getCachedProfile(username) {
  if (!username) return null;
  try {
    const raw = localStorage.getItem(`${CACHE_PREFIX}${username.toLowerCase()}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function setCachedProfile(username, profileData) {
  if (!username || !profileData) return;
  try {
    localStorage.setItem(
      `${CACHE_PREFIX}${username.toLowerCase()}`,
      JSON.stringify({
        data: profileData,
        savedAt: Date.now(),
      })
    );
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

/**
 * Fetches /api/users/<username> with a timeout and falls back to localStorage
 * if the network is offline, fails, or times out.
 */
export async function loadProfileWithFallback(
  username,
  { apiBaseUrl = "", timeoutMs = 4500 } = {}
) {
  const cleanUser = encodeURIComponent(String(username || "").trim());
  const cached = getCachedProfile(username);

  // If browser already reports offline, return cache immediately if available
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    if (cached) {
      return {
        profile: cached.data,
        fromCache: true,
        offline: true,
        savedAt: cached.savedAt,
        error: null,
      };
    }
    return {
      profile: null,
      fromCache: false,
      offline: true,
      savedAt: null,
      error: "You are offline and no saved profile is cached yet.",
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let token = null;
    try {
      token = localStorage.getItem("circlefeed_web_auth_token");
    } catch {}
    const headers = { Accept: "application/json" };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const res = await fetch(`${apiBaseUrl}/api/users/${cleanUser}`, {
      credentials: "include",
      signal: controller.signal,
      headers,
    });

    if (!res.ok) {
      throw new Error(`Request failed with status ${res.status}`);
    }

    const profile = await res.json();
    setCachedProfile(username, profile);

    return {
      profile,
      fromCache: false,
      offline: false,
      savedAt: Date.now(),
      error: null,
    };
  } catch (err) {
    if (cached) {
      return {
        profile: cached.data,
        fromCache: true,
        offline: true,
        savedAt: cached.savedAt,
        error: null,
      };
    }

    const isTimeout = err && err.name === "AbortError";
    return {
      profile: null,
      fromCache: false,
      offline: true,
      savedAt: null,
      error: isTimeout
        ? "Profile request timed out while offline."
        : "Unable to load profile while offline.",
    };
  } finally {
    clearTimeout(timer);
  }
}
