"use client";

import {
  ChangeEvent,
  FormEvent,
  MouseEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  API_BASE_URL,
  ApiError,
  AppNotification,
  authApi,
  BACKEND_ORIGIN,
  clearAuthToken,
  consumeAuthTokenFromHash,
  FriendSearchResult,
  friendsApi,
  getAuthToken,
  getWebSocketBaseUrl,
  messagesApi,
  notificationsApi,
  POST_REACTIONS,
  PostItem,
  PostReactionType,
  postsApi,
  PostVisibility,
  setAuthToken,
  withAuthHeaders,
} from "@/lib/api";
import {
  DetailedUserProfile,
  fetchBootstrapWithCache,
  fetchFriendsWithCache,
  fetchUserProfileWithCache,
  isWebNetworkError,
  readCachedFriend,
} from "@/services/offlineCache";
import { useLanguage } from "@/i18n/LanguageContext";
import { PrivateMessagesModal } from "@/components/PrivateMessagesModal";
import {
  clearLogUserContext,
  createTraceId,
  getSessionId,
  logEvent,
  setLogContext,
} from "@/utils/logger";

type FeedNavTab =
  | "for_you"
  | "friends_only"
  | "network"
  | "celebrations"
  | "profile"
  | "settings";

interface CurrentUserInfo {
  id: number;
  username: string;
  full_name: string;
  avatar_url: string;
  email?: string;
  phone?: string;
  city?: string;
  bio?: string;
  date_of_birth?: string;
  anniversary_date?: string;
  favorite_food?: string;
  hobbies?: string;
}

interface CelebrationNotification {
  username: string;
  display_name: string;
  avatar_url: string;
  event_type: string;
  days_left: number;
  event_date: string;
}

type UnifiedFeedNotification =
  | {
      kind: "activity";
      id: string;
      sortTime: number;
      item: AppNotification;
    }
  | {
      kind: "celebration";
      id: string;
      sortTime: number;
      item: CelebrationNotification;
    };

interface CrossOriginSyncPayload {
  user?: CurrentUserInfo | null;
  friends?: FriendSearchResult[];
}

const PAGE_SIZE = 10;
const SECONDARY_TIMEOUT_MS = 12000;
const NAVIGATION_FALLBACK_MS = 25000;
const DIRECT_USER_CACHE_KEY = "circlefeed_web_cache:v1:current_user";
const DIRECT_FRIENDS_CACHE_KEY = "circlefeed_web_cache:v1:friends";
const SYNC_HASH_PREFIX = "#cf_sync=";

function saveCurrentUserOffline(user: CurrentUserInfo | null) {
  try {
    if (typeof window === "undefined" || !window.localStorage || !user) return;
    window.localStorage.setItem(DIRECT_USER_CACHE_KEY, JSON.stringify(user));
  } catch {
    // Ignore storage quota or restricted storage errors
  }
}

function readCurrentUserOffline(): CurrentUserInfo | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null;
    const raw = window.localStorage.getItem(DIRECT_USER_CACHE_KEY);
    if (raw) {
      return JSON.parse(raw) as CurrentUserInfo;
    }
    const bootRaw = window.localStorage.getItem(
      "circlefeed_web_cache:v1:bootstrap"
    );
    if (bootRaw) {
      const parsed = JSON.parse(bootRaw) as
        | { user?: CurrentUserInfo }
        | CurrentUserInfo;
      if (
        parsed &&
        typeof parsed === "object" &&
        "user" in parsed &&
        parsed.user
      ) {
        return parsed.user;
      }
      if (parsed && typeof parsed === "object" && "username" in parsed) {
        return parsed as CurrentUserInfo;
      }
    }
    return null;
  } catch {
    return null;
  }
}

function normalizeFriendsArray(raw: unknown): FriendSearchResult[] {
  if (Array.isArray(raw)) {
    return raw as FriendSearchResult[];
  }
  if (raw && typeof raw === "object") {
    const obj = raw as { results?: unknown; friends?: unknown };
    if (Array.isArray(obj.results)) return obj.results as FriendSearchResult[];
    if (Array.isArray(obj.friends)) return obj.friends as FriendSearchResult[];
  }
  return [];
}

function saveFriendsOffline(friends: FriendSearchResult[]) {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    if (!Array.isArray(friends) || friends.length === 0) return;
    window.localStorage.setItem(
      DIRECT_FRIENDS_CACHE_KEY,
      JSON.stringify({ results: friends })
    );
    friends.forEach((fr) => {
      if (!fr || !fr.username) return;
      const key = `circlefeed_web_cache:v1:friend:${String(fr.username).toLowerCase()}`;
      try {
        const existingRaw = window.localStorage.getItem(key);
        const existing = existingRaw
          ? (JSON.parse(existingRaw) as Record<string, unknown>)
          : {};
        window.localStorage.setItem(
          key,
          JSON.stringify({
            ...existing,
            id: fr.id ?? existing.id ?? 0,
            username: fr.username,
            full_name: fr.full_name || existing.full_name || fr.username,
            avatar_url: fr.avatar_url || existing.avatar_url || "",
            city: fr.city || existing.city || "",
          })
        );
      } catch {
        // Ignore individual friend cache write failures
      }
    });
  } catch {
    // Ignore storage quota or restricted storage errors
  }
}

function readFriendsOffline(): FriendSearchResult[] {
  try {
    if (typeof window === "undefined" || !window.localStorage) return [];
    const directRaw = window.localStorage.getItem(DIRECT_FRIENDS_CACHE_KEY);
    if (directRaw) {
      const parsed = normalizeFriendsArray(JSON.parse(directRaw));
      if (parsed.length > 0) return parsed;
    }
    const altRaw = window.localStorage.getItem(
      "circlefeed_web_cache:v1:friends_list"
    );
    if (altRaw) {
      const parsed = normalizeFriendsArray(JSON.parse(altRaw));
      if (parsed.length > 0) return parsed;
    }
    return [];
  } catch {
    return [];
  }
}

function encodeSyncHash(payload: CrossOriginSyncPayload): string {
  try {
    const jsonStr = JSON.stringify(payload);
    if (!jsonStr || jsonStr.length > 60000) return "";
    const bytes = new TextEncoder().encode(jsonStr);
    let bin = "";
    for (let i = 0; i < bytes.length; i += 1) {
      bin += String.fromCharCode(bytes[i]);
    }
    return `${SYNC_HASH_PREFIX}${encodeURIComponent(btoa(bin))}`;
  } catch {
    return "";
  }
}

function consumeSyncHash(): CrossOriginSyncPayload | null {
  try {
    if (typeof window === "undefined") return null;
    const hash = window.location.hash || "";
    if (!hash.startsWith(SYNC_HASH_PREFIX)) return null;
    const encoded = hash.slice(SYNC_HASH_PREFIX.length);
    const bin = atob(decodeURIComponent(encoded));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i += 1) {
      bytes[i] = bin.charCodeAt(i);
    }
    const jsonStr = new TextDecoder().decode(bytes);
    const parsed = JSON.parse(jsonStr) as CrossOriginSyncPayload;

    if (window.history && typeof window.history.replaceState === "function") {
      window.history.replaceState(
        null,
        "",
        `${window.location.pathname}${window.location.search}`
      );
    }

    if (parsed?.user && parsed.user.username) {
      saveCurrentUserOffline(parsed.user);
    }
    if (Array.isArray(parsed?.friends) && parsed.friends.length > 0) {
      saveFriendsOffline(parsed.friends);
    }
    return parsed;
  } catch {
    return null;
  }
}

function withTimeout<T>(
  promise: Promise<T>,
  ms = SECONDARY_TIMEOUT_MS
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("Request timed out"));
    }, ms);

    promise
      .then((val) => {
        clearTimeout(timer);
        resolve(val);
      })
      .catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
  });
}

function isBrowserOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

export default function SocialFeedPage() {
  const { t, language, setLanguage } = useLanguage();
  const [activeTab, setActiveTab] = useState<FeedNavTab>("for_you");

  const [themeMode, setThemeMode] = useState<"light" | "dark">("light");
  const [expandCommentsByDefault, setExpandCommentsByDefault] = useState(true);
  const [showUtcTimestamps, setShowUtcTimestamps] = useState(true);
  const [settingsNotice, setSettingsNotice] = useState("");

  const [currentUser, setCurrentUser] = useState<CurrentUserInfo | null>(null);
  const currentUserRef = useRef<CurrentUserInfo | null>(null);
  const [celebrations, setCelebrations] = useState<CelebrationNotification[]>(
    []
  );

  const [notifications, setNotifications] = useState<AppNotification[]>([]);
  const [unreadNotificationsCount, setUnreadNotificationsCount] = useState(0);
  const [notificationsMenuOpen, setNotificationsMenuOpen] = useState(false);
  const notificationsMenuRef = useRef<HTMLDivElement | null>(null);

  const [dmModalOpen, setDmModalOpen] = useState(false);
  const [dmTargetUsername, setDmTargetUsername] = useState<string | null>(null);
  const [unreadDmCount, setUnreadDmCount] = useState(0);
  const [latestDmEvent, setLatestDmEvent] = useState<Record<
    string,
    unknown
  > | null>(null);
  const dmModalOpenRef = useRef(false);

  const [selectedFriend, setSelectedFriend] = useState<FriendSearchResult | null>(
    null
  );
  const [selectedFriendDetails, setSelectedFriendDetails] =
    useState<DetailedUserProfile | null>(null);
  const [loadingFriendDetails, setLoadingFriendDetails] = useState(false);
  const [offlineProfileOpen, setOfflineProfileOpen] = useState(false);

  const [profileForm, setProfileForm] = useState({
    full_name: "",
    email: "",
    phone: "",
    date_of_birth: "",
    anniversary_date: "",
    city: "",
    favorite_food: "",
    hobbies: "",
    bio: "",
  });
  const [profileAvatarFile, setProfileAvatarFile] = useState<File | null>(null);
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileStatusMsg, setProfileStatusMsg] = useState("");
  const [profileErrorMsg, setProfileErrorMsg] = useState("");

  useEffect(() => {
    if (typeof document === "undefined") return;
    const attr = document.documentElement.getAttribute("data-theme");
    if (attr === "dark" || attr === "light") {
      setThemeMode(attr);
    } else {
      try {
        const saved = window.localStorage.getItem("circlefeed_theme");
        if (saved === "dark" || saved === "light") {
          setThemeMode(saved);
          document.documentElement.setAttribute("data-theme", saved);
        }
      } catch {
        // Ignore storage errors
      }
    }
  }, []);

  useEffect(() => {
    if (!currentUser) return;
    setProfileForm({
      full_name: currentUser.full_name || "",
      email: currentUser.email || "",
      phone: currentUser.phone || "",
      date_of_birth: currentUser.date_of_birth || "",
      anniversary_date: currentUser.anniversary_date || "",
      city: currentUser.city || "",
      favorite_food: currentUser.favorite_food || "",
      hobbies: currentUser.hobbies || "",
      bio: currentUser.bio || "",
    });
  }, [currentUser]);

  const [posts, setPosts] = useState<PostItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [authRequired, setAuthRequired] = useState(false);
  const [authMode, setAuthMode] = useState<"login" | "register">("login");
  const [authUsername, setAuthUsername] = useState("");
  const [authPassword, setAuthPassword] = useState("");
  const [authFullName, setAuthFullName] = useState("");
  const [authSubmitting, setAuthSubmitting] = useState(false);
  const [authError, setAuthError] = useState("");
  const [googleOAuthEnabled, setGoogleOAuthEnabled] = useState(true);
  const [error, setError] = useState("");
  const [navigatingPath, setNavigatingPath] = useState<string | null>(null);
  const [isOffline, setIsOffline] = useState<boolean>(false);
  const [cachedFriends, setCachedFriends] = useState<FriendSearchResult[]>([]);
  const cachedFriendsRef = useRef<FriendSearchResult[]>([]);

  const [page, setPage] = useState(1);
  const [totalCount, setTotalCount] = useState(0);
  const [hasNext, setHasNext] = useState(false);
  const loadMoreSentinelRef = useRef<HTMLDivElement | null>(null);

  const [composerOpen, setComposerOpen] = useState(false);
  const [newContent, setNewContent] = useState("");
  const [newImageUrl, setNewImageUrl] = useState("");
  const [newVisibility, setNewVisibility] = useState<PostVisibility>("public");
  const [uploadingImage, setUploadingImage] = useState(false);
  const [submittingPost, setSubmittingPost] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [editingPostId, setEditingPostId] = useState<number | null>(null);
  const [editPostContent, setEditPostContent] = useState("");
  const [editPostVisibility, setEditPostVisibility] =
    useState<PostVisibility>("public");
  const [savingPostId, setSavingPostId] = useState<number | null>(null);
  const [deletingPostId, setDeletingPostId] = useState<number | null>(null);

  const [openComments, setOpenComments] = useState<Record<number, boolean>>({});
  const [commentDrafts, setCommentDrafts] = useState<Record<number, string>>({});
  const [submittingComments, setSubmittingComments] = useState<
    Record<number, boolean>
  >({});
  const [reactingPosts, setReactingPosts] = useState<Record<number, boolean>>({});
  const reactingLocksRef = useRef<Record<number, boolean>>({});
  const commentInputRefs = useRef<Record<number, HTMLInputElement | null>>({});

  const [editingCommentId, setEditingCommentId] = useState<number | null>(null);
  const [editCommentBody, setEditCommentBody] = useState("");
  const [savingCommentId, setSavingCommentId] = useState<number | null>(null);
  const [deletingCommentId, setDeletingCommentId] = useState<number | null>(
    null
  );

  const [incomingRequests, setIncomingRequests] = useState<FriendSearchResult[]>(
    []
  );
  const [suggestedPeople, setSuggestedPeople] = useState<FriendSearchResult[]>(
    []
  );
  const [loadingSuggestions, setLoadingSuggestions] = useState(false);

  const [friendQuery, setFriendQuery] = useState("");
  const [searchResults, setSearchResults] = useState<FriendSearchResult[]>([]);
  const [searchingFriends, setSearchingFriends] = useState(false);
  const [searchDropdownOpen, setSearchDropdownOpen] = useState(false);
  const [searchError, setSearchError] = useState("");
  const searchContainerRef = useRef<HTMLDivElement | null>(null);

  const [sendingRequest, setSendingRequest] = useState<Record<number, boolean>>(
    {}
  );
  const [respondingRequest, setRespondingRequest] = useState<
    Record<number, boolean>
  >({});

  useEffect(() => {
    dmModalOpenRef.current = dmModalOpen;
  }, [dmModalOpen]);

  const openMessagesWith = useCallback((username: string | null = null) => {
    setNotificationsMenuOpen(false);
    setSelectedFriend(null);
    setDmTargetUsername(username);
    setDmModalOpen(true);
  }, []);

  const loadUnreadDmCount = useCallback(async () => {
    if (isBrowserOffline()) return;
    try {
      const res = await withTimeout(messagesApi.threads());
      setUnreadDmCount(res.total_unread ?? 0);
    } catch {
      // Ignore network/endpoint errors
    }
  }, []);

  function handleLanguageChange(nextLang: string) {
    const normalized = (nextLang || "en").trim().toLowerCase();
    if (typeof setLanguage === "function") {
      setLanguage(normalized as never);
    }
    try {
      document.documentElement.setAttribute("lang", normalized);
      window.localStorage.setItem("circlefeed_language", normalized);
      document.cookie = `circlefeed_lang=${encodeURIComponent(
        normalized
      )}; path=/; max-age=31536000; SameSite=Lax`;
    } catch {
      // Ignore storage errors
    }
    setSettingsNotice(t("Language preference saved."));
  }

  function handleThemeChange(nextTheme: "light" | "dark") {
    setThemeMode(nextTheme);
    try {
      document.documentElement.setAttribute("data-theme", nextTheme);
      window.localStorage.setItem("circlefeed_theme", nextTheme);
    } catch {
      // Ignore storage errors
    }
    setSettingsNotice(t("Theme preference saved."));
  }

  function handleClearOfflineCache() {
    try {
      const keysToRemove: string[] = [];
      for (let i = 0; i < window.localStorage.length; i += 1) {
        const key = window.localStorage.key(i);
        if (key && key.startsWith("circlefeed_web_cache:")) {
          keysToRemove.push(key);
        }
      }
      keysToRemove.forEach((k) => window.localStorage.removeItem(k));
      window.localStorage.removeItem(DIRECT_USER_CACHE_KEY);
      window.localStorage.removeItem(DIRECT_FRIENDS_CACHE_KEY);
      setCachedFriends([]);
      cachedFriendsRef.current = [];
      setSettingsNotice(t("Cached offline data cleared."));
    } catch {
      setSettingsNotice(t("Could not clear cached data."));
    }
  }

  useEffect(() => {
    consumeAuthTokenFromHash();
    const synced = consumeSyncHash();
    const cachedUser = synced?.user || readCurrentUserOffline();
    if (cachedUser) {
      setCurrentUser((prev) => prev ?? cachedUser);
      currentUserRef.current = currentUserRef.current ?? cachedUser;
      saveCurrentUserOffline(cachedUser);
      setLogContext({
        userId: cachedUser.id,
        username: cachedUser.username,
      });
    }

    const syncedFriends = normalizeFriendsArray(synced?.friends);
    const localFriends =
      syncedFriends.length > 0 ? syncedFriends : readFriendsOffline();
    if (localFriends.length > 0) {
      setCachedFriends((prev) => (prev.length > 0 ? prev : localFriends));
      cachedFriendsRef.current =
        cachedFriendsRef.current.length > 0
          ? cachedFriendsRef.current
          : localFriends;
      saveFriendsOffline(localFriends);
    }
  }, []);

  useEffect(() => {
    currentUserRef.current = currentUser;
    if (currentUser) {
      saveCurrentUserOffline(currentUser);
      setLogContext({
        userId: currentUser.id,
        username: currentUser.username,
      });
    }
  }, [currentUser]);

  useEffect(() => {
    if (cachedFriends.length > 0) {
      cachedFriendsRef.current = cachedFriends;
      saveFriendsOffline(cachedFriends);
    }
  }, [cachedFriends]);

  async function handleSaveProfile(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (savingProfile || isOffline) return;
    setSavingProfile(true);
    setProfileStatusMsg("");
    setProfileErrorMsg("");
    const startedAt = Date.now();
    const traceId = createTraceId("profile");
    try {
      const fd = new FormData();
      fd.append("full_name", profileForm.full_name);
      fd.append("email", profileForm.email);
      fd.append("phone", profileForm.phone);
      fd.append("date_of_birth", profileForm.date_of_birth);
      fd.append("anniversary_date", profileForm.anniversary_date);
      fd.append("city", profileForm.city);
      fd.append("favorite_food", profileForm.favorite_food);
      fd.append("hobbies", profileForm.hobbies);
      fd.append("bio", profileForm.bio);
      if (profileAvatarFile) {
        fd.append("avatar", profileAvatarFile);
      }

      const res = await fetch(`${BACKEND_ORIGIN}/profile/update`, {
        method: "POST",
        credentials: "include",
        headers: withAuthHeaders({
          Accept: "application/json",
          "X-Request-Id": traceId,
          "X-Session-Id": getSessionId(),
        }),
        body: fd,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(
          typeof data?.detail === "string"
            ? data.detail
            : `Failed to save profile (${res.status})`
        );
      }
      if (data?.user && typeof data.user === "object") {
        const baseUser =
          currentUserRef.current ?? (data.user as CurrentUserInfo);
        const updatedUser: CurrentUserInfo = {
          ...baseUser,
          ...(data.user as Partial<CurrentUserInfo>),
        };
        setCurrentUser(updatedUser);
        currentUserRef.current = updatedUser;
        saveCurrentUserOffline(updatedUser);
        setLogContext({
          userId: updatedUser.id,
          username: updatedUser.username,
        });
      }
      setProfileAvatarFile(null);
      setProfileStatusMsg(t("Profile details saved successfully"));
      logEvent(
        "info",
        "profile_updated",
        { has_avatar: Boolean(profileAvatarFile) },
        {
          traceId,
          durationMs: Date.now() - startedAt,
          action: "update_profile",
          intent: "Save profile details",
          outcome: "succeeded",
        }
      );
    } catch (err) {
      const message =
        err instanceof Error ? err.message : t("Failed to save profile");
      setProfileErrorMsg(message);
      logEvent("error", "profile_update_failed", undefined, {
        traceId,
        durationMs: Date.now() - startedAt,
        action: "update_profile",
        intent: "Save profile details",
        outcome: "failed",
        error: err,
      });
    } finally {
      setSavingProfile(false);
    }
  }

  useEffect(() => {
    if (!selectedFriend) {
      setSelectedFriendDetails(null);
      setLoadingFriendDetails(false);
      return;
    }

    let cancelled = false;
    const directCached = readCachedFriend(
      selectedFriend.username
    ) as DetailedUserProfile | null;
    const fallbackFromFriendsList =
      cachedFriendsRef.current.find(
        (fr) =>
          (selectedFriend.username &&
            fr.username?.toLowerCase() ===
              selectedFriend.username.toLowerCase()) ||
          (selectedFriend.id && fr.id === selectedFriend.id)
      ) || null;

    const mergedInitial: DetailedUserProfile | null =
      directCached || fallbackFromFriendsList
        ? ({
            ...(fallbackFromFriendsList || {}),
            ...(directCached || {}),
            username:
              (directCached && directCached.username) ||
              (fallbackFromFriendsList && fallbackFromFriendsList.username) ||
              selectedFriend.username,
            full_name:
              (directCached && directCached.full_name) ||
              (fallbackFromFriendsList && fallbackFromFriendsList.full_name) ||
              selectedFriend.full_name ||
              selectedFriend.username,
            avatar_url:
              (directCached && directCached.avatar_url) ||
              (fallbackFromFriendsList && fallbackFromFriendsList.avatar_url) ||
              selectedFriend.avatar_url ||
              "",
            city:
              (directCached && directCached.city) ||
              (fallbackFromFriendsList && fallbackFromFriendsList.city) ||
              selectedFriend.city ||
              "",
          } as DetailedUserProfile)
        : null;

    setSelectedFriendDetails(mergedInitial);

    if (isBrowserOffline()) {
      setLoadingFriendDetails(false);
      return;
    }

    setLoadingFriendDetails(true);
    withTimeout(fetchUserProfileWithCache(selectedFriend.username), 6000)
      .then((res) => {
        const liveProfile = res.profile;
        if (!cancelled && liveProfile) {
          setSelectedFriendDetails((prev) => ({
            ...(prev ?? {}),
            ...liveProfile,
            username:
              liveProfile.username ||
              prev?.username ||
              selectedFriend.username,
          }));
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) {
          setLoadingFriendDetails(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [selectedFriend]);

  function buildThemedBackendUrl(path: string): string {
    const currentTheme =
      typeof document !== "undefined" &&
      document.documentElement.getAttribute("data-theme") === "dark"
        ? "dark"
        : "light";
    const activeLang =
      language ||
      (typeof document !== "undefined"
        ? document.documentElement.getAttribute("lang") || "en"
        : "en");
    const separator = path.includes("?") ? "&" : "?";
    const syncHash = encodeSyncHash({
      user: currentUserRef.current || readCurrentUserOffline(),
      friends:
        cachedFriendsRef.current.length > 0
          ? cachedFriendsRef.current
          : readFriendsOffline(),
    });
    return `${BACKEND_ORIGIN}${path}${separator}theme=${encodeURIComponent(
      currentTheme
    )}&lang=${encodeURIComponent(activeLang)}${syncHash}`;
  }

  function handleBackendNav(e: MouseEvent<HTMLAnchorElement>, path: string) {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) {
      return;
    }
    e.preventDefault();
    if (isBrowserOffline() || isOffline) {
      setIsOffline(true);
      if (path === "/dashboard") {
        if (!currentUserRef.current) {
          const fallbackUser = readCurrentUserOffline();
          if (fallbackUser) {
            setCurrentUser(fallbackUser);
            currentUserRef.current = fallbackUser;
          }
        }
        if (cachedFriendsRef.current.length === 0) {
          const fallbackFriends = readFriendsOffline();
          if (fallbackFriends.length > 0) {
            setCachedFriends(fallbackFriends);
            cachedFriendsRef.current = fallbackFriends;
          }
        }
        setOfflineProfileOpen(true);
      } else {
        setError(
          "You are offline. Connect to the internet to open the full backend page."
        );
      }
      return;
    }

    setNavigatingPath(path);
    const targetUrl = buildThemedBackendUrl(path);

    const fallbackTimer = window.setTimeout(() => {
      setNavigatingPath((current) => (current === path ? null : current));
      setError("The server took too long to respond. Please try again.");
    }, NAVIGATION_FALLBACK_MS);

    window.addEventListener(
      "pagehide",
      () => {
        window.clearTimeout(fallbackTimer);
      },
      { once: true }
    );

    window.location.href = targetUrl;
  }

  function openFriendFromCelebration(item: CelebrationNotification) {
    const pool =
      cachedFriendsRef.current.length > 0
        ? cachedFriendsRef.current
        : readFriendsOffline();
    const matched =
      pool.find(
        (f) => f.username?.toLowerCase() === item.username?.toLowerCase()
      ) ||
      suggestedPeople.find(
        (f) => f.username?.toLowerCase() === item.username?.toLowerCase()
      ) ||
      incomingRequests.find(
        (f) => f.username?.toLowerCase() === item.username?.toLowerCase()
      );

    setNotificationsMenuOpen(false);
    setSelectedFriend(
      matched || {
        id: 0,
        username: item.username,
        full_name: item.display_name || item.username,
        avatar_url: item.avatar_url || "",
        city: "",
        relation: "friends",
        request_id: null,
        suggestion_reason: `${item.event_type} · ${item.event_date}`,
      }
    );
  }

  const loadNotifications = useCallback(async () => {
    if (isBrowserOffline()) return;
    try {
      const res = await withTimeout(notificationsApi.list(30));
      setNotifications(res.notifications);
      setUnreadNotificationsCount(res.unread_count);
    } catch {}
  }, []);

  async function handleMarkAllNotificationsRead() {
    setNotifications((prev) => prev.map((n) => ({ ...n, is_read: true })));
    setUnreadNotificationsCount(0);

    if (isOffline || isBrowserOffline()) return;
    try {
      await notificationsApi.markRead({ all: true });
    } catch {}
  }

  async function handleNotificationClick(item: AppNotification) {
    if (!item.is_read) {
      setNotifications((prev) => {
        const next = prev.map((n) =>
          n.id === item.id ? { ...n, is_read: true } : n
        );
        setUnreadNotificationsCount(next.filter((n) => !n.is_read).length);
        return next;
      });
      if (!isOffline && !isBrowserOffline()) {
        notificationsApi.markRead({ ids: [item.id] }).catch(() => {});
      }
    }

    setNotificationsMenuOpen(false);

    if (
      (item.type === "post_reaction" || item.type === "post_comment") &&
      item.entity_id
    ) {
      setActiveTab("for_you");
      if (item.type === "post_comment") {
        setOpenComments((prev) => ({ ...prev, [item.entity_id!]: true }));
      }
      requestAnimationFrame(() => {
        document
          .getElementById(`post-${item.entity_id}`)
          ?.scrollIntoView({ behavior: "smooth", block: "center" });
      });
    } else if (item.type === "friend_request") {
      setActiveTab("network");
    } else if (item.type === "friend_accepted") {
      setActiveTab("network");
      setSelectedFriend({
        id: item.actor.id,
        username: item.actor.username,
        full_name: item.actor.full_name,
        avatar_url: item.actor.avatar_url,
        city: "",
        relation: "friends",
        request_id: null,
      });
    }
  }

  function renderNotificationCopy(item: AppNotification): {
    icon: string;
    headline: string;
    detail?: string;
  } {
    const actorName = item.actor.full_name || item.actor.username;
    const rawSnippet =
      typeof item.metadata?.post_snippet === "string"
        ? item.metadata.post_snippet
        : "";
    const snippet = rawSnippet
      ? `“${rawSnippet}${rawSnippet.length >= 60 ? "…" : ""}”`
      : undefined;

    switch (item.type) {
      case "post_reaction":
        return {
          icon: item.body || "❤️",
          headline: `${actorName} ${t("reacted")} ${item.body || "❤️"} ${t(
            "to your post"
          )}`,
          detail: snippet,
        };
      case "post_comment":
        return {
          icon: "💬",
          headline: `${actorName} ${t("commented on your post")}`,
          detail: item.body ? `“${item.body}”` : snippet,
        };
      case "friend_request":
        return {
          icon: "👋",
          headline: `${actorName} ${t("sent you a friend request")}`,
          detail: `@${item.actor.username}`,
        };
      case "friend_accepted":
        return {
          icon: "🤝",
          headline: `${actorName} ${t("accepted your friend request")}`,
          detail: `@${item.actor.username}`,
        };
      default:
        return {
          icon:
            typeof item.metadata?.icon === "string" ? item.metadata.icon : "✨",
          headline: `${actorName} ${item.type.replace(/_/g, " ")}`,
          detail: item.body || snippet,
        };
    }
  }

  const loadBootstrapAndFriends = useCallback(async () => {
    const browserOffline = isBrowserOffline();

    try {
      const data = await withTimeout(fetchBootstrapWithCache());
      const resolvedUser = data.user || readCurrentUserOffline();
      if (resolvedUser) {
        setCurrentUser(resolvedUser);
        currentUserRef.current = resolvedUser;
        saveCurrentUserOffline(resolvedUser);
        setLogContext({
          userId: resolvedUser.id,
          username: resolvedUser.username,
        });
      }
      const items: CelebrationNotification[] =
        !data._offline && !browserOffline && Array.isArray(data.notifications)
          ? data.notifications
          : [];
      setCelebrations(items);
      if (!data._offline && data.show_celebration_popup && items.length > 0) {
        setNotificationsMenuOpen(true);
      }
      if (data._offline && browserOffline) {
        setIsOffline(true);
        setError("");
      }
    } catch {
      const fallbackUser = readCurrentUserOffline();
      if (fallbackUser) {
        setCurrentUser(fallbackUser);
        currentUserRef.current = fallbackUser;
        setLogContext({
          userId: fallbackUser.id,
          username: fallbackUser.username,
        });
      }
      if (browserOffline) {
        setIsOffline(true);
        setError("");
      }
    }

    try {
      const fr = await withTimeout(fetchFriendsWithCache());
      const fetchedList = normalizeFriendsArray(fr?.results ?? fr);
      const fallbackList = readFriendsOffline();
      const friendsList = fetchedList.length > 0 ? fetchedList : fallbackList;

      if (friendsList.length > 0) {
        setCachedFriends(friendsList);
        cachedFriendsRef.current = friendsList;
        saveFriendsOffline(friendsList);
      }

      if (!fr._offline && !browserOffline && friendsList.length > 0) {
        void Promise.allSettled(
          friendsList
            .slice(0, 15)
            .map((friend) => fetchUserProfileWithCache(friend.username))
        );
      }

      if (fr._offline && browserOffline) {
        setIsOffline(true);
        setError("");
      }
    } catch {
      const fallbackList = readFriendsOffline();
      if (fallbackList.length > 0) {
        setCachedFriends(fallbackList);
        cachedFriendsRef.current = fallbackList;
      }
      if (browserOffline) {
        setIsOffline(true);
        setError("");
      }
    }
  }, []);

  const loadIncomingRequests = useCallback(async () => {
    if (isBrowserOffline()) return;
    try {
      const res = await withTimeout(friendsApi.incomingRequests());
      setIncomingRequests(res.results);
    } catch {}
  }, []);

  const loadSuggestions = useCallback(async () => {
    if (isBrowserOffline()) return;
    setLoadingSuggestions(true);
    try {
      const res = await withTimeout(friendsApi.suggestions());
      setSuggestedPeople(
        res.results.filter((person) => person.relation !== "friends")
      );
    } catch {} finally {
      setLoadingSuggestions(false);
    }
  }, []);

  const loadFeed = useCallback(
    async (targetPage = 1, { append = false }: { append?: boolean } = {}) => {
      if (isBrowserOffline()) {
        setIsOffline(true);
        setPosts([]);
        setHasNext(false);
        setError("");
        setLoading(false);
        setLoadingMore(false);
        return;
      }

      if (append) {
        setLoadingMore(true);
      } else {
        setLoading(true);
      }
      setError("");
      const startedAt = Date.now();

      try {
        const data = await postsApi.listPosts(targetPage, PAGE_SIZE);
        const resolvedPage = data.page ?? targetPage;
        const resolvedTotalPages = data.total_pages ?? 1;

        setIsOffline(false);
        setError("");
        setPosts((prev) => {
          if (!append) return data.posts;
          const existingIds = new Set(prev.map((item) => item.id));
          const freshPosts = data.posts.filter(
            (item) => !existingIds.has(item.id)
          );
          return [...prev, ...freshPosts];
        });

        setPage(resolvedPage);
        setTotalCount(data.total_count ?? data.posts.length);
        setHasNext(data.has_next ?? resolvedPage < resolvedTotalPages);
        setAuthRequired(false);
        logEvent(
          "info",
          "feed_loaded",
          {
            page: resolvedPage,
            count: data.posts.length,
            append,
          },
          {
            durationMs: Date.now() - startedAt,
            action: "load_posts",
            intent: append ? "Load more feed posts" : "Load feed posts",
            outcome: "succeeded",
          }
        );
      } catch (err) {
        if (err instanceof ApiError && err.status === 401) {
          clearAuthToken();
          setAuthRequired(true);
          setCurrentUser(null);
          currentUserRef.current = null;
          clearLogUserContext();
          void authApi
            .providers()
            .then((p) => setGoogleOAuthEnabled(Boolean(p.google)))
            .catch(() => {});
          logEvent("warn", "session_unauthorized", undefined, {
            durationMs: Date.now() - startedAt,
            action: "session_auth",
            intent: "Authenticate feed session",
            outcome: "failed",
            error: err,
          });
        } else if (isBrowserOffline() || isWebNetworkError(err)) {
          setIsOffline(true);
          setPosts([]);
          setHasNext(false);
          setError("");
        } else {
          const message =
            err instanceof Error ? err.message : "Failed to load feed";
          setError(message);
          logEvent(
            "error",
            "feed_load_failed",
            { page: targetPage, append },
            {
              durationMs: Date.now() - startedAt,
              action: "load_posts",
              intent: append ? "Load more feed posts" : "Load feed posts",
              outcome: "failed",
              error: err,
            }
          );
        }
      } finally {
        if (append) {
          setLoadingMore(false);
        } else {
          setLoading(false);
        }
      }
    },
    []
  );

  useEffect(() => {
    consumeAuthTokenFromHash();
    const initiallyOffline = isBrowserOffline();
    if (initiallyOffline) {
      setIsOffline(true);
      setLoading(false);
      const fallbackUser = readCurrentUserOffline();
      if (fallbackUser) {
        setCurrentUser(fallbackUser);
        currentUserRef.current = fallbackUser;
        setLogContext({
          userId: fallbackUser.id,
          username: fallbackUser.username,
        });
      }
      const fallbackFriends = readFriendsOffline();
      if (fallbackFriends.length > 0) {
        setCachedFriends(fallbackFriends);
        cachedFriendsRef.current = fallbackFriends;
      }
    }
    void loadFeed(1, { append: false });
    void loadBootstrapAndFriends();
    void loadNotifications();
    void loadUnreadDmCount();
    void loadIncomingRequests();
    void loadSuggestions();

    function handleBrowserOffline() {
      setIsOffline(true);
      setLoading(false);
      setLoadingMore(false);
      setError("");
      setNotifications([]);
      setUnreadNotificationsCount(0);
      setCelebrations([]);
      const fallbackFriends = readFriendsOffline();
      if (fallbackFriends.length > 0) {
        setCachedFriends((prev) => (prev.length > 0 ? prev : fallbackFriends));
        cachedFriendsRef.current =
          cachedFriendsRef.current.length > 0
            ? cachedFriendsRef.current
            : fallbackFriends;
      }
    }
    function handleBrowserOnline() {
      setIsOffline(false);
      setError("");
      void loadFeed(1, { append: false });
      void loadBootstrapAndFriends();
      void loadNotifications();
      void loadUnreadDmCount();
      void loadIncomingRequests();
      void loadSuggestions();
    }

    window.addEventListener("offline", handleBrowserOffline);
    window.addEventListener("online", handleBrowserOnline);
    return () => {
      window.removeEventListener("offline", handleBrowserOffline);
      window.removeEventListener("online", handleBrowserOnline);
    };
  }, [
    loadFeed,
    loadBootstrapAndFriends,
    loadNotifications,
    loadUnreadDmCount,
    loadIncomingRequests,
    loadSuggestions,
  ]);

  useEffect(() => {
    if (authRequired || isOffline) return;

    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let connectTimer: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;

    const wsBase = getWebSocketBaseUrl();
    const wsToken = getAuthToken();
    const wsUrl = wsToken
      ? `${wsBase}/ws/feed?token=${encodeURIComponent(wsToken)}`
      : `${wsBase}/ws/feed`;

    function connect() {
      if (disposed) return;
      const socket = new WebSocket(wsUrl);
      ws = socket;

      socket.onopen = () => {
        if (disposed || ws !== socket) return;
        logEvent(
          "info",
          "ws_connected",
          { url: wsUrl },
          {
            action: "feed_ws",
            intent: "Connect real-time feed socket",
            outcome: "succeeded",
          }
        );
      };

      socket.onmessage = (event) => {
        if (disposed || ws !== socket) return;
        try {
          const msg = JSON.parse(event.data);

          if (
            msg.type === "post_created" &&
            msg.post &&
            typeof msg.post.id === "number"
          ) {
            const incomingPost = msg.post as PostItem;
            let added = false;
            setPosts((prev) => {
              if (prev.some((p) => p.id === incomingPost.id)) return prev;
              added = true;
              return [incomingPost, ...prev];
            });
            if (added) {
              setTotalCount((c) => c + 1);
            }
          } else if (msg.type === "post_updated" && typeof msg.id === "number") {
            setPosts((prev) =>
              prev.map((post) =>
                post.id === msg.id
                  ? {
                      ...post,
                      content:
                        typeof msg.content === "string"
                          ? msg.content
                          : post.content,
                      visibility:
                        msg.visibility === "private" || msg.visibility === "public"
                          ? msg.visibility
                          : post.visibility,
                    }
                  : post
              )
            );
          } else if (
            msg.type === "post_deleted" &&
            typeof msg.post_id === "number"
          ) {
            let removed = false;
            setPosts((prev) => {
              const existed = prev.some((post) => post.id === msg.post_id);
              if (!existed) return prev;
              removed = true;
              return prev.filter((post) => post.id !== msg.post_id);
            });
            if (removed) {
              setTotalCount((c) => Math.max(0, c - 1));
            }
          } else if (
            msg.type === "post_comment_added" &&
            typeof msg.post_id === "number" &&
            msg.comment
          ) {
            const incomingComment = msg.comment;
            setPosts((prev) =>
              prev.map((post) => {
                if (post.id !== msg.post_id) return post;
                if (post.comments.some((c) => c.id === incomingComment.id))
                  return post;
                return {
                  ...post,
                  comments: [...post.comments, incomingComment],
                };
              })
            );
          } else if (
            msg.type === "post_comment_updated" &&
            typeof msg.post_id === "number" &&
            typeof msg.comment_id === "number"
          ) {
            setPosts((prev) =>
              prev.map((post) =>
                post.id === msg.post_id
                  ? {
                      ...post,
                      comments: post.comments.map((c) =>
                        c.id === msg.comment_id && typeof msg.body === "string"
                          ? { ...c, body: msg.body }
                          : c
                      ),
                    }
                  : post
              )
            );
          } else if (
            msg.type === "post_comment_deleted" &&
            typeof msg.post_id === "number" &&
            typeof msg.comment_id === "number"
          ) {
            setPosts((prev) =>
              prev.map((post) =>
                post.id === msg.post_id
                  ? {
                      ...post,
                      comments: post.comments.filter(
                        (c) => c.id !== msg.comment_id
                      ),
                    }
                  : post
              )
            );
          } else if (
            msg.type === "post_reaction_updated" &&
            typeof msg.post_id === "number"
          ) {
            const nextReactions: Record<string, number> =
              msg.reactions && typeof msg.reactions === "object"
                ? msg.reactions
                : {};
            const nextLikesCount =
              typeof msg.likes_count === "number"
                ? msg.likes_count
                : Object.values(nextReactions).reduce(
                    (acc, n) => acc + (Number(n) || 0),
                    0
                  );
            const activeUserId = currentUserRef.current?.id;
            const isCurrentUserEvent =
              typeof activeUserId === "number" &&
              typeof msg.user_id === "number" &&
              msg.user_id === activeUserId;

            setPosts((prev) =>
              prev.map((post) => {
                if (post.id !== msg.post_id) return post;
                const nextMyReaction = isCurrentUserEvent
                  ? ((msg.my_reaction as PostReactionType | null | undefined) ??
                    null)
                  : post.my_reaction;
                return {
                  ...post,
                  reactions: nextReactions,
                  likes_count: nextLikesCount,
                  my_reaction: nextMyReaction,
                  liked_by_me: Boolean(nextMyReaction),
                };
              })
            );
          } else if (
            msg.type === "notification_created" &&
            msg.notification &&
            currentUserRef.current &&
            msg.recipient_id === currentUserRef.current.id
          ) {
            const incomingNotif = msg.notification as AppNotification;
            setNotifications((prev) => {
              if (prev.some((n) => n.id === incomingNotif.id)) return prev;
              const next = [incomingNotif, ...prev].slice(0, 40);
              setUnreadNotificationsCount(next.filter((n) => !n.is_read).length);
              return next;
            });

            if (incomingNotif.type === "friend_request") {
              void loadIncomingRequests();
            } else if (incomingNotif.type === "friend_accepted") {
              void loadBootstrapAndFriends();
            }
          } else if (
            (msg.type === "dm_created" || msg.type === "dm_read") &&
            currentUserRef.current
          ) {
            setLatestDmEvent(msg as Record<string, unknown>);
            if (
              msg.type === "dm_created" &&
              Number(msg.recipient_id) === currentUserRef.current.id &&
              !dmModalOpenRef.current
            ) {
              setUnreadDmCount((prev) => prev + 1);
            }
          }
        } catch {}
      };

      socket.onclose = (ev) => {
        if (disposed || ws !== socket) return;
        logEvent(
          "info",
          "ws_closed",
          {
            disposed,
            code: ev.code,
            reason: ev.reason,
          },
          {
            action: "feed_ws",
            intent: "Maintain real-time feed socket",
          }
        );
        if (ev.code === 4401) {
          return;
        }
        reconnectTimer = setTimeout(connect, 2000);
      };

      socket.onerror = () => {
        if (disposed || ws !== socket) return;
        if (socket.readyState !== WebSocket.CLOSED) {
          logEvent(
            "error",
            "ws_error",
            {
              url: wsUrl,
              readyState: socket.readyState,
            },
            {
              action: "feed_ws",
              intent: "Connect real-time feed socket",
              outcome: "failed",
            }
          );
        }
      };
    }

    connectTimer = setTimeout(connect, 150);

    return () => {
      disposed = true;
      if (connectTimer) clearTimeout(connectTimer);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (ws) {
        const current = ws;
        ws = null;
        current.onopen = null;
        current.onmessage = null;
        current.onerror = null;
        current.onclose = null;
        if (
          current.readyState === WebSocket.OPEN ||
          current.readyState === WebSocket.CONNECTING
        ) {
          current.close();
        }
      }
    };
  }, [authRequired, isOffline, loadIncomingRequests, loadBootstrapAndFriends]);

  useEffect(() => {
    const sentinel = loadMoreSentinelRef.current;
    const isTimelineTab = activeTab === "for_you" || activeTab === "friends_only";
    if (
      !sentinel ||
      !isTimelineTab ||
      authRequired ||
      isOffline ||
      loading ||
      loadingMore ||
      !hasNext
    ) {
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        const firstEntry = entries[0];
        if (
          firstEntry &&
          firstEntry.isIntersecting &&
          hasNext &&
          !loading &&
          !loadingMore
        ) {
          void loadFeed(page + 1, { append: true });
        }
      },
      { rootMargin: "240px 0px" }
    );

    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [
    activeTab,
    authRequired,
    isOffline,
    loading,
    loadingMore,
    hasNext,
    page,
    loadFeed,
  ]);

  useEffect(() => {
    function handleClickOutside(event: globalThis.MouseEvent) {
      if (
        searchContainerRef.current &&
        !searchContainerRef.current.contains(event.target as Node)
      ) {
        setSearchDropdownOpen(false);
      }
      if (
        notificationsMenuRef.current &&
        !notificationsMenuRef.current.contains(event.target as Node)
      ) {
        setNotificationsMenuOpen(false);
      }
    }
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setSearchDropdownOpen(false);
        setNotificationsMenuOpen(false);
        setDmModalOpen(false);
        setEditingPostId(null);
        setEditingCommentId(null);
        setSelectedFriend(null);
        setOfflineProfileOpen(false);
      }
    }
    document.addEventListener("mousedown", handleClickOutside);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("mousedown", handleClickOutside);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, []);

  useEffect(() => {
    const trimmed = friendQuery.trim();
    if (authRequired || isOffline || !trimmed) {
      setSearchResults([]);
      setSearchError("");
      setSearchingFriends(false);
      return;
    }

    let cancelled = false;
    setSearchDropdownOpen(true);

    const timer = setTimeout(async () => {
      setSearchingFriends(true);
      setSearchError("");
      try {
        const res = await friendsApi.search(trimmed);
        if (!cancelled) {
          setSearchResults(res.results);
        }
      } catch (err) {
        if (!cancelled && !isWebNetworkError(err)) {
          setSearchError(
            err instanceof Error ? err.message : "Failed to search people"
          );
        }
      } finally {
        if (!cancelled) {
          setSearchingFriends(false);
        }
      }
    }, 220);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [friendQuery, authRequired, isOffline]);

  async function handleSendFriendRequest(targetId: number) {
    if (sendingRequest[targetId] || isOffline) return;
    setSendingRequest((prev) => ({ ...prev, [targetId]: true }));
    const startedAt = Date.now();
    try {
      await friendsApi.sendRequest(targetId);
      setSuggestedPeople((prev) =>
        prev.map((person) =>
          person.id === targetId
            ? { ...person, relation: "outgoing_pending" }
            : person
        )
      );
      setSearchResults((prev) =>
        prev.map((person) =>
          person.id === targetId
            ? { ...person, relation: "outgoing_pending" }
            : person
        )
      );
      setSelectedFriend((prev) =>
        prev && prev.id === targetId
          ? { ...prev, relation: "outgoing_pending" }
          : prev
      );
      logEvent(
        "info",
        "friend_request_sent",
        { target_id: targetId },
        {
          durationMs: Date.now() - startedAt,
          action: "send_friend_request",
          intent: `Send friend request to user ${targetId}`,
          outcome: "succeeded",
        }
      );
    } catch (err) {
      if (isBrowserOffline() || isWebNetworkError(err)) {
        setIsOffline(true);
      } else {
        setError(
          err instanceof Error ? err.message : "Could not send friend request"
        );
        logEvent(
          "error",
          "friend_request_send_failed",
          { target_id: targetId },
          {
            durationMs: Date.now() - startedAt,
            action: "send_friend_request",
            intent: `Send friend request to user ${targetId}`,
            outcome: "failed",
            error: err,
          }
        );
      }
    } finally {
      setSendingRequest((prev) => ({ ...prev, [targetId]: false }));
    }
  }

  async function handleAcceptFriendRequest(person: FriendSearchResult) {
    if (!person.request_id || respondingRequest[person.id] || isOffline) return;
    setRespondingRequest((prev) => ({ ...prev, [person.id]: true }));
    setError("");
    const startedAt = Date.now();
    try {
      await friendsApi.acceptRequest(person.request_id);
      setIncomingRequests((prev) =>
        prev.filter((item) => item.id !== person.id)
      );
      setSuggestedPeople((prev) =>
        prev.filter((item) => item.id !== person.id)
      );
      setSearchResults((prev) =>
        prev.map((item) =>
          item.id === person.id
            ? { ...item, relation: "friends", request_id: null }
            : item
        )
      );
      setSelectedFriend((prev) =>
        prev && prev.id === person.id
          ? { ...prev, relation: "friends", request_id: null }
          : prev
      );
      await Promise.all([
        loadSuggestions(),
        loadBootstrapAndFriends(),
        loadFeed(1, { append: false }),
      ]);
      logEvent(
        "info",
        "friend_request_accepted",
        { target_id: person.id },
        {
          durationMs: Date.now() - startedAt,
          action: "accept_friend_request",
          intent: `Accept friend request from user ${person.id}`,
          outcome: "succeeded",
        }
      );
    } catch (err) {
      if (isBrowserOffline() || isWebNetworkError(err)) {
        setIsOffline(true);
      } else {
        setError(
          err instanceof Error ? err.message : "Could not accept friend request"
        );
        logEvent(
          "error",
          "friend_request_respond_failed",
          { action: "accept", target_id: person.id },
          {
            durationMs: Date.now() - startedAt,
            action: "accept_friend_request",
            intent: `Accept friend request from user ${person.id}`,
            outcome: "failed",
            error: err,
          }
        );
      }
    } finally {
      setRespondingRequest((prev) => ({ ...prev, [person.id]: false }));
    }
  }

  async function handleDeclineFriendRequest(person: FriendSearchResult) {
    if (!person.request_id || respondingRequest[person.id] || isOffline) return;
    setRespondingRequest((prev) => ({ ...prev, [person.id]: true }));
    setError("");
    const startedAt = Date.now();
    try {
      await friendsApi.declineRequest(person.request_id);
      setIncomingRequests((prev) =>
        prev.filter((item) => item.id !== person.id)
      );
      const resetPerson = (item: FriendSearchResult): FriendSearchResult =>
        item.id === person.id
          ? { ...item, relation: "none", request_id: null }
          : item;
      setSuggestedPeople((prev) => prev.map(resetPerson));
      setSearchResults((prev) => prev.map(resetPerson));
      setSelectedFriend((prev) =>
        prev && prev.id === person.id ? resetPerson(prev) : prev
      );
      logEvent(
        "info",
        "friend_request_declined",
        { target_id: person.id },
        {
          durationMs: Date.now() - startedAt,
          action: "decline_friend_request",
          intent: `Decline friend request from user ${person.id}`,
          outcome: "succeeded",
        }
      );
    } catch (err) {
      if (isBrowserOffline() || isWebNetworkError(err)) {
        setIsOffline(true);
      } else {
        setError(
          err instanceof Error ? err.message : "Could not decline friend request"
        );
        logEvent(
          "error",
          "friend_request_respond_failed",
          { action: "decline", target_id: person.id },
          {
            durationMs: Date.now() - startedAt,
            action: "decline_friend_request",
            intent: `Decline friend request from user ${person.id}`,
            outcome: "failed",
            error: err,
          }
        );
      }
    } finally {
      setRespondingRequest((prev) => ({ ...prev, [person.id]: false }));
    }
  }

  async function handlePhotoFileChange(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || uploadingImage || isOffline) return;

    setUploadingImage(true);
    setError("");
    const startedAt = Date.now();
    const traceId = createTraceId("upload");
    try {
      const formData = new FormData();
      formData.append("file", file);

      const res = await fetch(`${API_BASE_URL}/api/uploads/image`, {
        method: "POST",
        body: formData,
        credentials: "include",
        headers: withAuthHeaders({
          "X-Request-Id": traceId,
          "X-Session-Id": getSessionId(),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.url) {
        throw new Error(data.detail || data.error || "Could not upload photo");
      }
      setNewImageUrl(data.url);
      logEvent("info", "photo_upload_succeeded", undefined, {
        traceId,
        durationMs: Date.now() - startedAt,
        action: "upload_photo",
        intent: "Upload photo for post composer",
        outcome: "succeeded",
      });
    } catch (err) {
      if (isBrowserOffline() || isWebNetworkError(err)) {
        setIsOffline(true);
      } else {
        const message =
          err instanceof Error ? err.message : "Could not upload photo";
        setError(message);
        logEvent("error", "photo_upload_failed", undefined, {
          traceId,
          durationMs: Date.now() - startedAt,
          action: "upload_photo",
          intent: "Upload photo for post composer",
          outcome: "failed",
          error: err,
        });
      }
    } finally {
      setUploadingImage(false);
    }
  }

  async function handleCreatePost(e: FormEvent) {
    e.preventDefault();
    const content = newContent.trim();
    if (!content || submittingPost || uploadingImage || isOffline) return;

    setSubmittingPost(true);
    setError("");
    const startedAt = Date.now();
    try {
      const created = await postsApi.createPost(
        content,
        newImageUrl.trim(),
        newVisibility
      );
      if (created?.post) {
        let added = false;
        setPosts((prev) => {
          if (prev.some((p) => p.id === created.post.id)) return prev;
          added = true;
          return [created.post, ...prev];
        });
        if (added) {
          setTotalCount((prev) => prev + 1);
        }
      }
      setNewContent("");
      setNewImageUrl("");
      setNewVisibility("public");
      setComposerOpen(false);
      logEvent(
        "info",
        "post_created",
        { visibility: newVisibility },
        {
          durationMs: Date.now() - startedAt,
          action: "create_post",
          intent: "Publish a new post",
          outcome: "succeeded",
        }
      );
    } catch (err) {
      if (isBrowserOffline() || isWebNetworkError(err)) {
        setIsOffline(true);
      } else {
        const message =
          err instanceof Error ? err.message : "Could not publish post";
        setError(message);
        logEvent("error", "post_create_failed", undefined, {
          durationMs: Date.now() - startedAt,
          action: "create_post",
          intent: "Publish a new post",
          outcome: "failed",
          error: err,
        });
      }
    } finally {
      setSubmittingPost(false);
    }
  }

  function startEditingPost(post: PostItem) {
    setEditingPostId(post.id);
    setEditPostContent(post.content);
    setEditPostVisibility(post.visibility || "public");
    setError("");
  }

  async function handleSavePost(e: FormEvent, postId: number) {
    e.preventDefault();
    const trimmed = editPostContent.trim();
    if (!trimmed || savingPostId === postId || isOffline) return;

    setSavingPostId(postId);
    setError("");
    const startedAt = Date.now();
    try {
      const updated = await postsApi.updatePost(postId, {
        content: trimmed,
        visibility: editPostVisibility,
      });
      setPosts((prev) =>
        prev.map((post) =>
          post.id === postId
            ? {
                ...post,
                content: updated.content,
                visibility: updated.visibility,
              }
            : post
        )
      );
      setEditingPostId(null);
      logEvent(
        "info",
        "post_updated",
        { post_id: postId },
        {
          durationMs: Date.now() - startedAt,
          action: "update_post",
          intent: `Edit post ${postId}`,
          outcome: "succeeded",
        }
      );
    } catch (err) {
      if (isBrowserOffline() || isWebNetworkError(err)) {
        setIsOffline(true);
      } else {
        const message =
          err instanceof Error ? err.message : "Could not update post";
        setError(message);
        logEvent(
          "error",
          "post_update_failed",
          { post_id: postId },
          {
            durationMs: Date.now() - startedAt,
            action: "update_post",
            intent: `Edit post ${postId}`,
            outcome: "failed",
            error: err,
          }
        );
      }
    } finally {
      setSavingPostId(null);
    }
  }

  async function handleDeletePost(postId: number) {
    if (deletingPostId === postId || isOffline) return;
    setDeletingPostId(postId);
    setError("");
    const startedAt = Date.now();
    try {
      await postsApi.deletePost(postId);
      let removed = false;
      setPosts((prev) => {
        if (!prev.some((post) => post.id === postId)) return prev;
        removed = true;
        return prev.filter((post) => post.id !== postId);
      });
      if (removed) {
        setTotalCount((prev) => Math.max(0, prev - 1));
      }
      if (editingPostId === postId) {
        setEditingPostId(null);
      }
      logEvent(
        "info",
        "post_deleted",
        { post_id: postId },
        {
          durationMs: Date.now() - startedAt,
          action: "delete_post",
          intent: `Delete post ${postId}`,
          outcome: "succeeded",
        }
      );
    } catch (err) {
      if (isBrowserOffline() || isWebNetworkError(err)) {
        setIsOffline(true);
      } else {
        const message =
          err instanceof Error ? err.message : "Could not delete post";
        setError(message);
        logEvent(
          "error",
          "post_delete_failed",
          { post_id: postId },
          {
            durationMs: Date.now() - startedAt,
            action: "delete_post",
            intent: `Delete post ${postId}`,
            outcome: "failed",
            error: err,
          }
        );
      }
    } finally {
      setDeletingPostId(null);
    }
  }

  async function handleSelectReaction(postId: number, emoji: PostReactionType) {
    if (reactingLocksRef.current[postId] || reactingPosts[postId] || isOffline)
      return;
    reactingLocksRef.current[postId] = true;
    setReactingPosts((prev) => ({ ...prev, [postId]: true }));
    const startedAt = Date.now();

    try {
      const res = await postsApi.react(postId, emoji);
      setPosts((prev) =>
        prev.map((post) =>
          post.id === postId
            ? {
                ...post,
                reactions: res.reactions,
                my_reaction: res.my_reaction,
                likes_count: res.likes_count,
                liked_by_me: res.liked_by_me,
              }
            : post
        )
      );
    } catch (err) {
      if (isBrowserOffline() || isWebNetworkError(err)) {
        setIsOffline(true);
      } else {
        setError(
          err instanceof Error ? err.message : "Could not update reaction"
        );
        logEvent(
          "error",
          "post_react_failed",
          { post_id: postId, emoji },
          {
            durationMs: Date.now() - startedAt,
            action: "react_post",
            intent: `React ${emoji} to post ${postId}`,
            outcome: "failed",
            error: err,
          }
        );
      }
    } finally {
      reactingLocksRef.current[postId] = false;
      setReactingPosts((prev) => ({ ...prev, [postId]: false }));
    }
  }

  function handleOpenCommentBox(postId: number) {
    setOpenComments((prev) => ({ ...prev, [postId]: true }));
    setTimeout(() => {
      commentInputRefs.current[postId]?.focus();
    }, 30);
  }

  async function handleAddComment(e: FormEvent, postId: number) {
    e.preventDefault();
    const draft = (commentDrafts[postId] || "").trim();
    if (!draft || submittingComments[postId] || isOffline) return;

    setSubmittingComments((prev) => ({ ...prev, [postId]: true }));
    setError("");
    const startedAt = Date.now();
    try {
      const res = await postsApi.addComment(postId, draft);
      setPosts((prev) =>
        prev.map((post) => {
          if (post.id !== postId) return post;
          if (post.comments.some((c) => c.id === res.comment.id)) return post;
          return { ...post, comments: [...post.comments, res.comment] };
        })
      );
      setCommentDrafts((prev) => ({ ...prev, [postId]: "" }));
      setOpenComments((prev) => ({ ...prev, [postId]: true }));
    } catch (err) {
      if (isBrowserOffline() || isWebNetworkError(err)) {
        setIsOffline(true);
      } else {
        setError(err instanceof Error ? err.message : "Could not post comment");
        logEvent(
          "error",
          "comment_create_failed",
          { post_id: postId },
          {
            durationMs: Date.now() - startedAt,
            action: "add_comment",
            intent: `Reply to post ${postId}`,
            outcome: "failed",
            error: err,
          }
        );
      }
    } finally {
      setSubmittingComments((prev) => ({ ...prev, [postId]: false }));
    }
  }

  function startEditingComment(commentId: number, currentBody: string) {
    setEditingCommentId(commentId);
    setEditCommentBody(currentBody);
    setError("");
  }

  async function handleSaveComment(
    e: FormEvent,
    postId: number,
    commentId: number
  ) {
    e.preventDefault();
    const trimmed = editCommentBody.trim();
    if (!trimmed || savingCommentId === commentId || isOffline) return;

    setSavingCommentId(commentId);
    setError("");
    const startedAt = Date.now();
    try {
      const updated = await postsApi.updateComment(postId, commentId, trimmed);
      setPosts((prev) =>
        prev.map((post) =>
          post.id === postId
            ? {
                ...post,
                comments: post.comments.map((c) =>
                  c.id === commentId ? { ...c, body: updated.body } : c
                ),
              }
            : post
        )
      );
      setEditingCommentId(null);
    } catch (err) {
      if (isBrowserOffline() || isWebNetworkError(err)) {
        setIsOffline(true);
      } else {
        setError(err instanceof Error ? err.message : "Could not update reply");
        logEvent(
          "error",
          "comment_update_failed",
          { post_id: postId, comment_id: commentId },
          {
            durationMs: Date.now() - startedAt,
            action: "update_comment",
            intent: `Edit comment ${commentId} on post ${postId}`,
            outcome: "failed",
            error: err,
          }
        );
      }
    } finally {
      setSavingCommentId(null);
    }
  }

  async function handleDeleteComment(postId: number, commentId: number) {
    if (deletingCommentId === commentId || isOffline) return;
    setDeletingCommentId(commentId);
    setError("");
    const startedAt = Date.now();
    try {
      await postsApi.deleteComment(postId, commentId);
      setPosts((prev) =>
        prev.map((post) =>
          post.id === postId
            ? {
                ...post,
                comments: post.comments.filter((c) => c.id !== commentId),
              }
            : post
        )
      );
      if (editingCommentId === commentId) {
        setEditingCommentId(null);
      }
    } catch (err) {
      if (isBrowserOffline() || isWebNetworkError(err)) {
        setIsOffline(true);
      } else {
        setError(err instanceof Error ? err.message : "Could not delete reply");
        logEvent(
          "error",
          "comment_delete_failed",
          { post_id: postId, comment_id: commentId },
          {
            durationMs: Date.now() - startedAt,
            action: "delete_comment",
            intent: `Delete comment ${commentId} on post ${postId}`,
            outcome: "failed",
            error: err,
          }
        );
      }
    } finally {
      setDeletingCommentId(null);
    }
  }

  function formatTime(iso: string) {
    try {
      return new Date(iso).toLocaleString([], {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      });
    } catch {
      return iso;
    }
  }

  function formatUtcTime(iso: string) {
    try {
      const d = new Date(iso);
      if (Number.isNaN(d.getTime())) return iso;
      return (
        d.toLocaleString("en-US", {
          month: "short",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
          timeZone: "UTC",
        }) + " UTC"
      );
    } catch {
      return iso;
    }
  }

  function renderPersonRow(person: FriendSearchResult) {
    const pName = person.full_name || person.username;
    const pInit = pName.slice(0, 2).toUpperCase();
    const isBusy = !!respondingRequest[person.id];

    return (
      <div key={person.id} className="friend-row">
        <button
          type="button"
          onClick={() => setSelectedFriend(person)}
          className="friend-meta"
          style={{
            background: "none",
            border: "none",
            padding: 0,
            cursor: "pointer",
            textAlign: "left",
            color: "inherit",
          }}
        >
          {person.avatar_url ? (
            <img
              src={person.avatar_url}
              alt={person.username}
              className="avatar-sm"
            />
          ) : (
            <div className="avatar-fallback-sm">{pInit}</div>
          )}
          <div style={{ minWidth: 0 }}>
            <div className="friend-name">{pName}</div>
            <div className="meta">
              @{person.username}
              {person.city ? ` · ${person.city}` : ""}
            </div>
            {person.suggestion_reason && (
              <div className="meta" style={{ fontSize: 11.5 }}>
                {t(person.suggestion_reason)}
              </div>
            )}
          </div>
        </button>

        {person.relation === "friends" ? (
          <div style={{ display: "flex", gap: 4 }}>
            <button
              type="button"
              onClick={() => openMessagesWith(person.username)}
              className="btn-mini"
            >
              {t("Message")}
            </button>
            <button
              type="button"
              onClick={() => setSelectedFriend(person)}
              className="btn-mini subtle"
            >
              {t("View")}
            </button>
          </div>
        ) : person.relation === "outgoing_pending" ? (
          <span className="btn-mini subtle">{t("Sent")}</span>
        ) : person.relation === "incoming_pending" && person.request_id ? (
          <div style={{ display: "flex", gap: 4 }}>
            <button
              type="button"
              className="btn-mini"
              disabled={isBusy || isOffline}
              onClick={() => handleAcceptFriendRequest(person)}
            >
              {isBusy ? "..." : t("Accept")}
            </button>
            <button
              type="button"
              className="btn-mini subtle"
              disabled={isBusy || isOffline}
              onClick={() => handleDeclineFriendRequest(person)}
            >
              {t("Decline")}
            </button>
          </div>
        ) : (
          <button
            type="button"
            className="btn-mini"
            disabled={!!sendingRequest[person.id] || isOffline}
            onClick={() => handleSendFriendRequest(person.id)}
          >
            {sendingRequest[person.id] ? "..." : `+ ${t("Add")}`}
          </button>
        )}
      </div>
    );
  }

  const visiblePosts =
    activeTab === "friends_only" && currentUser
      ? posts.filter(
          (p) =>
            p.author.id === currentUser.id ||
            p.visibility === "private" ||
            !suggestedPeople.some((s) => s.id === p.author.id)
        )
      : posts;

  const currentUserLabel = currentUser
    ? currentUser.full_name || currentUser.username
    : "YOU";
  const currentUserInitials = currentUserLabel.slice(0, 2).toUpperCase();

  async function handleAuthSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (authSubmitting) return;
    const cleanUsername = authUsername.trim();
    if (!cleanUsername || !authPassword) {
      setAuthError("Please enter your username and password.");
      return;
    }

    setAuthSubmitting(true);
    setAuthError("");
    setError("");
    try {
      const res =
        authMode === "register"
          ? await authApi.register(
              cleanUsername,
              authPassword,
              authFullName.trim()
            )
          : await authApi.login(cleanUsername, authPassword);

      if (res.access_token) {
        setAuthToken(res.access_token);
      }
      if (res.user) {
        setCurrentUser(res.user);
        currentUserRef.current = res.user;
        saveCurrentUserOffline(res.user);
        setLogContext({
          userId: res.user.id,
          username: res.user.username,
        });
      }
      setAuthPassword("");
      setAuthRequired(false);
      void loadFeed(1, { append: false });
      void loadBootstrapAndFriends();
      void loadNotifications();
      void loadUnreadDmCount();
      void loadIncomingRequests();
      void loadSuggestions();
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Could not sign in right now.";
      setAuthError(message);
    } finally {
      setAuthSubmitting(false);
    }
  }

  async function handleLogout() {
    try {
      await authApi.logout();
    } catch {
      // Clear client state even if backend request fails
    }
    clearAuthToken();
    clearLogUserContext();
    try {
      if (typeof window !== "undefined" && window.localStorage) {
        window.localStorage.removeItem(DIRECT_USER_CACHE_KEY);
        window.localStorage.removeItem("circlefeed_web_cache:v1:bootstrap");
      }
    } catch {
      // Ignore storage errors
    }
    setCurrentUser(null);
    currentUserRef.current = null;
    setPosts([]);
    setNotifications([]);
    setUnreadNotificationsCount(0);
    setUnreadDmCount(0);
    setAuthRequired(true);
    setActiveTab("for_you");
  }

  function buildGoogleAuthUrl(): string {
    const currentTheme =
      typeof document !== "undefined" &&
      document.documentElement.getAttribute("data-theme") === "dark"
        ? "dark"
        : "light";
    const params = new URLSearchParams({ theme: currentTheme });
    if (typeof window !== "undefined" && window.location?.origin) {
      params.set("redirect_to", window.location.origin);
    }
    return `${BACKEND_ORIGIN}/auth/google?${params.toString()}`;
  }

  const hasSearchText = friendQuery.trim().length > 0;
  const totalBellBadgeCount = unreadNotificationsCount + celebrations.length;

  const unifiedFeedNotifications: UnifiedFeedNotification[] = [
    ...notifications.map((item) => {
      const parsed = Date.parse(item.created_at);
      return {
        kind: "activity" as const,
        id: `act-${item.id}`,
        sortTime: Number.isNaN(parsed) ? 0 : parsed,
        item,
      };
    }),
    ...celebrations.map((item, idx) => {
      const parsed = Date.parse(item.event_date);
      const fallbackTime = Date.now() - (item.days_left ?? 0) * 86400000 - idx;
      return {
        kind: "celebration" as const,
        id: `cel-${item.username}-${item.event_type}-${idx}`,
        sortTime: Number.isNaN(parsed) ? fallbackTime : parsed,
        item,
      };
    }),
  ].sort((a, b) => b.sortTime - a.sortTime);

  const isOwnSelectedProfile =
    selectedFriend !== null &&
    currentUser !== null &&
    selectedFriend.id === currentUser.id;

  const resolvedFriendName =
    selectedFriendDetails?.full_name ||
    selectedFriend?.full_name ||
    selectedFriend?.username ||
    "";
  const resolvedFriendAvatar =
    selectedFriendDetails?.avatar_url || selectedFriend?.avatar_url || "";
  const resolvedFriendCity =
    selectedFriendDetails?.city || selectedFriend?.city || "";
  const resolvedFriendBio = selectedFriendDetails?.bio || "";
  const resolvedFriendEmail = selectedFriendDetails?.email || "";
  const resolvedFriendPhone = selectedFriendDetails?.phone || "";
  const resolvedFriendBirthday = selectedFriendDetails?.birthday || "";
  const resolvedFriendAnniversary = selectedFriendDetails?.anniversary || "";

  const myPosts = currentUser
    ? posts.filter((p) => p.author.id === currentUser.id)
    : [];
  const myReplies = currentUser
    ? posts.flatMap((p) =>
        p.comments
          .filter((c) => c.author.id === currentUser.id)
          .map((c) => ({ post: p, comment: c }))
      )
    : [];

  return (
    <>
      <header className="topbar">
        <a
          href="/"
          onClick={(e) => {
            e.preventDefault();
            setActiveTab("for_you");
          }}
          className="brand"
        >
          <span className="brand-dot">C</span>
          <span>CircleFeed</span>
        </a>

        {!isOffline && (
          <div
            ref={searchContainerRef}
            className="top-search"
            style={{ position: "relative" }}
          >
            <span className="top-search-icon">🔍</span>
            <input
              type="search"
              placeholder={t("Search people by name, @username, or city...")}
              value={friendQuery}
              onFocus={() => {
                if (friendQuery.trim()) setSearchDropdownOpen(true);
              }}
              onChange={(e) => {
                setFriendQuery(e.target.value);
                if (e.target.value.trim()) {
                  setSearchDropdownOpen(true);
                } else {
                  setSearchDropdownOpen(false);
                }
              }}
              aria-label={t("Search friends")}
            />

            {!authRequired && searchDropdownOpen && hasSearchText && (
              <div
                className="card"
                style={{
                  position: "absolute",
                  top: "calc(100% + 8px)",
                  left: 0,
                  right: 0,
                  margin: 0,
                  padding: "12px 14px",
                  zIndex: 70,
                  maxHeight: 360,
                  overflowY: "auto",
                  boxShadow: "0 12px 32px rgba(0, 0, 0, 0.18)",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    marginBottom: 8,
                  }}
                >
                  <span className="rail-label" style={{ margin: 0 }}>
                    {t("Search Results")}
                  </span>
                  {searchingFriends ? (
                    <span className="meta">{t("Searching...")}</span>
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        setFriendQuery("");
                        setSearchDropdownOpen(false);
                      }}
                      className="meta"
                      style={{
                        background: "none",
                        border: "none",
                        cursor: "pointer",
                        fontSize: 12,
                      }}
                    >
                      {t("Clear")}
                    </button>
                  )}
                </div>

                {searchError && !isWebNetworkError(searchError) ? (
                  <div className="meta" style={{ color: "var(--err-text)" }}>
                    {t(searchError)}
                  </div>
                ) : searchResults.length === 0 && !searchingFriends ? (
                  <div
                    className="meta"
                    style={{ fontSize: 13, padding: "6px 0" }}
                  >
                    {t("No matching users found.")}
                  </div>
                ) : (
                  searchResults
                    .slice(0, 8)
                    .map((person) => renderPersonRow(person))
                )}
              </div>
            )}
          </div>
        )}

        <div className="topbar-actions">
          {!authRequired && (
            <>
              <button
                type="button"
                onClick={() => openMessagesWith(null)}
                className="icon-pill"
                aria-label={t("Messages")}
              >
                <span>💬</span>
                {unreadDmCount > 0 && (
                  <span style={{ fontWeight: 700, fontSize: 12 }}>
                    {unreadDmCount}
                  </span>
                )}
              </button>

              {!isOffline && (
                <div ref={notificationsMenuRef} style={{ position: "relative" }}>
                  <button
                    type="button"
                    onClick={() => setNotificationsMenuOpen((prev) => !prev)}
                    className="icon-pill"
                    aria-label={t("Notifications")}
                    aria-expanded={notificationsMenuOpen}
                  >
                    <span>🔔</span>
                    {totalBellBadgeCount > 0 && (
                      <span style={{ fontWeight: 700, fontSize: 12 }}>
                        {totalBellBadgeCount}
                      </span>
                    )}
                  </button>

                  {notificationsMenuOpen && (
                    <div
                      className="card"
                      style={{
                        position: "absolute",
                        top: "calc(100% + 8px)",
                        right: 0,
                        width: "min(380px, calc(100vw - 24px))",
                        margin: 0,
                        padding: "12px 14px",
                        zIndex: 75,
                        maxHeight: 420,
                        display: "flex",
                        flexDirection: "column",
                        boxShadow: "0 14px 34px rgba(0, 0, 0, 0.2)",
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "center",
                          gap: 8,
                          paddingBottom: 8,
                          marginBottom: 4,
                          borderBottom:
                            "1px solid var(--border-color, rgba(128,128,128,0.18))",
                        }}
                      >
                        <span className="rail-label" style={{ margin: 0 }}>
                          {t("Notifications")}
                        </span>
                        <div
                          style={{
                            display: "flex",
                            gap: 6,
                            alignItems: "center",
                          }}
                        >
                          {unreadNotificationsCount > 0 && (
                            <button
                              type="button"
                              onClick={handleMarkAllNotificationsRead}
                              className="btn-mini subtle"
                            >
                              {t("Mark all read")}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => setNotificationsMenuOpen(false)}
                            className="btn-mini subtle"
                          >
                            {t("Close")}
                          </button>
                        </div>
                      </div>

                      <div style={{ overflowY: "auto", flex: 1 }}>
                        {unifiedFeedNotifications.length === 0 ? (
                          <div
                            className="meta"
                            style={{ fontSize: 13, padding: "10px 4px" }}
                          >
                            {t(
                              "No recent notifications or celebrations right now."
                            )}
                          </div>
                        ) : (
                          unifiedFeedNotifications.map((entry) => {
                            if (entry.kind === "celebration") {
                              const cel = entry.item;
                              const whenLabel =
                                cel.days_left === 0
                                  ? t("Today")
                                  : cel.days_left === 1
                                  ? t("Tomorrow")
                                  : `${t("In")} ${cel.days_left} ${t("days")}`;
                              const celName = cel.display_name || cel.username;
                              const celInit = celName.slice(0, 2).toUpperCase();

                              return (
                                <button
                                  key={entry.id}
                                  type="button"
                                  onClick={() => openFriendFromCelebration(cel)}
                                  className="friend-row"
                                  style={{
                                    width: "100%",
                                    background: "transparent",
                                    border: "none",
                                    borderRadius: 10,
                                    padding: "9px 8px",
                                    cursor: "pointer",
                                    textAlign: "left",
                                    color: "inherit",
                                    alignItems: "flex-start",
                                    gap: 10,
                                  }}
                                >
                                  <div
                                    style={{ position: "relative", flexShrink: 0 }}
                                  >
                                    {cel.avatar_url ? (
                                      <img
                                        src={cel.avatar_url}
                                        alt={cel.username}
                                        className="avatar-sm"
                                      />
                                    ) : (
                                      <div className="avatar-fallback-sm">
                                        {celInit}
                                      </div>
                                    )}
                                    <span
                                      style={{
                                        position: "absolute",
                                        bottom: -3,
                                        right: -4,
                                        fontSize: 12,
                                        lineHeight: 1,
                                      }}
                                    >
                                      🎂
                                    </span>
                                  </div>
                                  <div style={{ minWidth: 0, flex: 1 }}>
                                    <div style={{ fontSize: 13, fontWeight: 600 }}>
                                      {celName} · {t(cel.event_type)}
                                    </div>
                                    <div
                                      className="meta"
                                      style={{ fontSize: 12, marginTop: 2 }}
                                    >
                                      {cel.event_date} · {whenLabel}
                                    </div>
                                  </div>
                                </button>
                              );
                            }

                            const act = entry.item;
                            const copy = renderNotificationCopy(act);
                            const actorName =
                              act.actor.full_name || act.actor.username;
                            const actorInit = actorName.slice(0, 2).toUpperCase();

                            return (
                              <button
                                key={entry.id}
                                type="button"
                                onClick={() => handleNotificationClick(act)}
                                className="friend-row"
                                style={{
                                  width: "100%",
                                  background: act.is_read
                                    ? "transparent"
                                    : "rgba(99, 102, 241, 0.08)",
                                  border: "none",
                                  borderRadius: 10,
                                  padding: "9px 8px",
                                  cursor: "pointer",
                                  textAlign: "left",
                                  color: "inherit",
                                  alignItems: "flex-start",
                                  gap: 10,
                                }}
                              >
                                <div
                                  style={{ position: "relative", flexShrink: 0 }}
                                >
                                  {act.actor.avatar_url ? (
                                    <img
                                      src={act.actor.avatar_url}
                                      alt={act.actor.username}
                                      className="avatar-sm"
                                    />
                                  ) : (
                                    <div className="avatar-fallback-sm">
                                      {actorInit}
                                    </div>
                                  )}
                                  <span
                                    style={{
                                      position: "absolute",
                                      bottom: -3,
                                      right: -4,
                                      fontSize: 12,
                                      lineHeight: 1,
                                    }}
                                  >
                                    {copy.icon}
                                  </span>
                                </div>

                                <div style={{ minWidth: 0, flex: 1 }}>
                                  <div
                                    style={{
                                      fontSize: 13,
                                      fontWeight: act.is_read ? 500 : 700,
                                    }}
                                  >
                                    {copy.headline}
                                  </div>
                                  {copy.detail && (
                                    <div
                                      className="meta"
                                      style={{
                                        fontSize: 12,
                                        marginTop: 2,
                                        whiteSpace: "nowrap",
                                        overflow: "hidden",
                                        textOverflow: "ellipsis",
                                      }}
                                    >
                                      {copy.detail}
                                    </div>
                                  )}
                                  <div
                                    className="meta"
                                    style={{ fontSize: 11.5, marginTop: 2 }}
                                  >
                                    {formatTime(act.created_at)}
                                  </div>
                                </div>

                                {!act.is_read && (
                                  <span
                                    style={{
                                      width: 8,
                                      height: 8,
                                      borderRadius: 999,
                                      background: "#6366f1",
                                      flexShrink: 0,
                                      marginTop: 6,
                                    }}
                                  />
                                )}
                              </button>
                            );
                          })
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
          {!authRequired && (
            <button
              type="button"
              onClick={() => setActiveTab("profile")}
              className={`icon-pill${activeTab === "profile" ? " active" : ""}`}
              style={{
                cursor: "pointer",
                background:
                  activeTab === "profile" ? "var(--accent-soft)" : undefined,
                color: activeTab === "profile" ? "var(--accent)" : undefined,
                borderColor:
                  activeTab === "profile" ? "var(--accent)" : undefined,
              }}
            >
              <span>{t("Profile")}</span>
            </button>
          )}
        </div>
      </header>

      <div className="feed-shell">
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
              "Offline mode: posts require internet. You can open your Profile, view cached Friends details, and queue messages to send when reconnected."
            )}
          </div>
        )}

        {error && !isOffline && !isWebNetworkError(error) && (
          <div className="alert-err">{t(error)}</div>
        )}

        {authRequired ? (
          <div
            className="card"
            style={{ maxWidth: 420, margin: "32px auto", padding: 26 }}
          >
            <h2 style={{ marginTop: 0, marginBottom: 6, textAlign: "center" }}>
              {t("Welcome to CircleFeed")}
            </h2>
            <p
              className="meta"
              style={{ fontSize: 13.5, marginBottom: 18, textAlign: "center" }}
            >
              {t(
                "Sign in to share updates, connect with friends, and react to posts."
              )}
            </p>

            <div
              style={{
                display: "grid",
                gridTemplateColumns: "1fr 1fr",
                gap: 8,
                marginBottom: 16,
              }}
            >
              <button
                type="button"
                onClick={() => {
                  setAuthMode("login");
                  setAuthError("");
                }}
                className={`btn-mini${authMode === "login" ? "" : " subtle"}`}
                style={{ padding: "9px 12px", fontSize: 13.5 }}
              >
                {t("Login")}
              </button>
              <button
                type="button"
                onClick={() => {
                  setAuthMode("register");
                  setAuthError("");
                }}
                className={`btn-mini${authMode === "register" ? "" : " subtle"}`}
                style={{ padding: "9px 12px", fontSize: 13.5 }}
              >
                {t("Register")}
              </button>
            </div>

            {authError && (
              <div className="alert-err" style={{ marginBottom: 14 }}>
                {authError}
              </div>
            )}

            <form
              onSubmit={handleAuthSubmit}
              style={{ display: "grid", gap: 12 }}
            >
              <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
                <span className="meta">{t("Username")}</span>
                <input
                  type="text"
                  className="url-pill"
                  value={authUsername}
                  onChange={(e) => setAuthUsername(e.target.value)}
                  autoComplete="username"
                  required
                />
              </label>

              {authMode === "register" && (
                <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
                  <span className="meta">{t("Full Name")}</span>
                  <input
                    type="text"
                    className="url-pill"
                    value={authFullName}
                    onChange={(e) => setAuthFullName(e.target.value)}
                    autoComplete="name"
                    placeholder={t("Optional")}
                  />
                </label>
              )}

              <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
                <span className="meta">
                  {authMode === "register"
                    ? t("Password (min 6 chars)")
                    : t("Password")}
                </span>
                <input
                  type="password"
                  className="url-pill"
                  value={authPassword}
                  onChange={(e) => setAuthPassword(e.target.value)}
                  autoComplete={
                    authMode === "register" ? "new-password" : "current-password"
                  }
                  minLength={authMode === "register" ? 6 : undefined}
                  required
                />
              </label>

              <button
                type="submit"
                className="btn-publish"
                disabled={authSubmitting}
                style={{ width: "100%", padding: "10px 14px", marginTop: 2 }}
              >
                {authSubmitting
                  ? t("Signing in...")
                  : authMode === "register"
                  ? t("Create Account")
                  : t("Sign In")}
              </button>
            </form>

            {googleOAuthEnabled && (
              <>
                <div
                  className="meta"
                  style={{
                    textAlign: "center",
                    margin: "14px 0",
                    fontSize: 12.5,
                  }}
                >
                  {t("or continue with")}
                </div>
                <a
                  href={buildGoogleAuthUrl()}
                  className="btn-mini subtle"
                  style={{
                    display: "flex",
                    justifyContent: "center",
                    alignItems: "center",
                    width: "100%",
                    padding: "9px 14px",
                    textDecoration: "none",
                    fontSize: 13.5,
                  }}
                >
                  {t("Continue with Google")}
                </a>
              </>
            )}
          </div>
        ) : (
          <div className="feed-grid">
            <aside className="rail-sticky hide-mobile">
              <div className="card" style={{ padding: 12 }}>
                <p className="rail-label">{t("Explore")}</p>
                <button
                  type="button"
                  onClick={() => setActiveTab("for_you")}
                  className={`nav-item${activeTab === "for_you" ? " active" : ""}`}
                  style={{
                    width: "100%",
                    border: "none",
                    background:
                      activeTab === "for_you" ? undefined : "transparent",
                    cursor: "pointer",
                    textAlign: "left",
                  }}
                >
                  <span>✨</span>
                  <span>{t("For You Feed")}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab("friends_only")}
                  className={`nav-item${
                    activeTab === "friends_only" ? " active" : ""
                  }`}
                  style={{
                    width: "100%",
                    border: "none",
                    background:
                      activeTab === "friends_only" ? undefined : "transparent",
                    cursor: "pointer",
                    textAlign: "left",
                  }}
                >
                  <span>👥</span>
                  <span>{t("Friends Only")}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab("network")}
                  className={`nav-item${activeTab === "network" ? " active" : ""}`}
                  style={{
                    width: "100%",
                    border: "none",
                    background:
                      activeTab === "network" ? undefined : "transparent",
                    cursor: "pointer",
                    textAlign: "left",
                    justifyContent: "space-between",
                  }}
                >
                  <span
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 10,
                    }}
                  >
                    <span>🤝</span>
                    <span>{t("Requests & Circle")}</span>
                  </span>
                  {!isOffline && incomingRequests.length > 0 && (
                    <span
                      className="btn-mini"
                      style={{ padding: "1px 7px", fontSize: 11 }}
                    >
                      {incomingRequests.length}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => openMessagesWith(null)}
                  className="nav-item"
                  style={{
                    width: "100%",
                    border: "none",
                    background: "transparent",
                    cursor: "pointer",
                    textAlign: "left",
                    justifyContent: "space-between",
                  }}
                >
                  <span
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 10,
                    }}
                  >
                    <span>💬</span>
                    <span>{t("Messages")}</span>
                  </span>
                  {unreadDmCount > 0 && (
                    <span
                      className="btn-mini"
                      style={{ padding: "1px 7px", fontSize: 11 }}
                    >
                      {unreadDmCount}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab("celebrations")}
                  className={`nav-item${
                    activeTab === "celebrations" ? " active" : ""
                  }`}
                  style={{
                    width: "100%",
                    border: "none",
                    background:
                      activeTab === "celebrations" ? undefined : "transparent",
                    cursor: "pointer",
                    textAlign: "left",
                  }}
                >
                  <span>🎂</span>
                  <span>{t("Celebrations")}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab("profile")}
                  className={`nav-item${
                    activeTab === "profile" ? " active" : ""
                  }`}
                  style={{
                    width: "100%",
                    border: "none",
                    background:
                      activeTab === "profile" ? undefined : "transparent",
                    cursor: "pointer",
                    textAlign: "left",
                  }}
                >
                  <span>👤</span>
                  <span>{t("Profile")}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setSettingsNotice("");
                    setActiveTab("settings");
                  }}
                  className={`nav-item${
                    activeTab === "settings" ? " active" : ""
                  }`}
                  style={{
                    width: "100%",
                    border: "none",
                    background:
                      activeTab === "settings" ? undefined : "transparent",
                    cursor: "pointer",
                    textAlign: "left",
                  }}
                >
                  <span>⚙️</span>
                  <span>{t("Settings")}</span>
                </button>
              </div>
            </aside>

            <main>
              {activeTab === "profile" ? (
                <div className="card">
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: 10,
                      marginBottom: 14,
                      flexWrap: "wrap",
                    }}
                  >
                    <h2 style={{ margin: 0, fontSize: 18 }}>
                      {t("Your Profile")}
                    </h2>
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                      <a
                        href={`${BACKEND_ORIGIN}/dashboard`}
                        onClick={(e) => handleBackendNav(e, "/dashboard")}
                        className="btn-mini subtle"
                        style={{ textDecoration: "none" }}
                      >
                        {navigatingPath === "/dashboard"
                          ? t("Opening...")
                          : t("Full Dashboard")}
                      </a>
                      <button
                        type="button"
                        onClick={handleLogout}
                        className="btn-mini subtle"
                        style={{ cursor: "pointer" }}
                      >
                        {t("Log out")}
                      </button>
                    </div>
                  </div>

                  {currentUser && (
                    <div
                      className="friend-row"
                      style={{ marginBottom: 18, paddingBottom: 14 }}
                    >
                      <div className="friend-meta">
                        {currentUser.avatar_url ? (
                          <img
                            src={currentUser.avatar_url}
                            alt={currentUser.username}
                            className="avatar"
                            style={{ width: 56, height: 56 }}
                          />
                        ) : (
                          <div
                            className="avatar-fallback"
                            style={{ width: 56, height: 56, fontSize: 18 }}
                          >
                            {currentUserInitials}
                          </div>
                        )}
                        <div>
                          <div className="friend-name" style={{ fontSize: 16 }}>
                            {currentUserLabel}
                          </div>
                          <div className="meta">
                            @{currentUser.username}
                            {currentUser.city ? ` · ${currentUser.city}` : ""}
                          </div>
                          {currentUser.bio && (
                            <div
                              style={{
                                fontSize: 13.5,
                                marginTop: 4,
                                color: "var(--text-secondary)",
                              }}
                            >
                              {currentUser.bio}
                            </div>
                          )}
                        </div>
                      </div>
                      <div className="meta" style={{ textAlign: "right" }}>
                        <div>
                          <strong>{cachedFriends.length}</strong> {t("Friends")}
                        </div>
                        <div>
                          <strong>{myPosts.length}</strong> {t("Posts")} ·{" "}
                          <strong>{myReplies.length}</strong> {t("Replies")}
                        </div>
                      </div>
                    </div>
                  )}

                  {profileErrorMsg && (
                    <div className="alert-err" style={{ marginBottom: 12 }}>
                      {profileErrorMsg}
                    </div>
                  )}
                  {profileStatusMsg && (
                    <div
                      style={{
                        padding: "10px 14px",
                        borderRadius: 12,
                        marginBottom: 12,
                        background: "rgba(16, 185, 129, 0.12)",
                        color: "#059669",
                        fontSize: 13.5,
                        fontWeight: 600,
                      }}
                    >
                      {profileStatusMsg}
                    </div>
                  )}

                  <form
                    onSubmit={handleSaveProfile}
                    style={{ display: "grid", gap: 12 }}
                  >
                    <div
                      style={{
                        display: "grid",
                        gridTemplateColumns:
                          "repeat(auto-fit, minmax(210px, 1fr))",
                        gap: 12,
                      }}
                    >
                      <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
                        <span className="meta">{t("Full Name")}</span>
                        <input
                          className="url-pill"
                          value={profileForm.full_name}
                          onChange={(e) =>
                            setProfileForm((p) => ({
                              ...p,
                              full_name: e.target.value,
                            }))
                          }
                          placeholder={t("Your full name")}
                        />
                      </label>
                      <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
                        <span className="meta">{t("City")}</span>
                        <input
                          className="url-pill"
                          value={profileForm.city}
                          onChange={(e) =>
                            setProfileForm((p) => ({
                              ...p,
                              city: e.target.value,
                            }))
                          }
                          placeholder={t("Where you live")}
                        />
                      </label>
                      <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
                        <span className="meta">{t("Email")}</span>
                        <input
                          type="email"
                          className="url-pill"
                          value={profileForm.email}
                          onChange={(e) =>
                            setProfileForm((p) => ({
                              ...p,
                              email: e.target.value,
                            }))
                          }
                          placeholder="name@example.com"
                        />
                      </label>
                      <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
                        <span className="meta">{t("Phone")}</span>
                        <input
                          className="url-pill"
                          value={profileForm.phone}
                          onChange={(e) =>
                            setProfileForm((p) => ({
                              ...p,
                              phone: e.target.value,
                            }))
                          }
                          placeholder="+1 555 0100"
                        />
                      </label>
                      <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
                        <span className="meta">{t("Birthday")}</span>
                        <input
                          type="date"
                          className="url-pill"
                          value={profileForm.date_of_birth}
                          onChange={(e) =>
                            setProfileForm((p) => ({
                              ...p,
                              date_of_birth: e.target.value,
                            }))
                          }
                        />
                      </label>
                      <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
                        <span className="meta">{t("Anniversary")}</span>
                        <input
                          type="date"
                          className="url-pill"
                          value={profileForm.anniversary_date}
                          onChange={(e) =>
                            setProfileForm((p) => ({
                              ...p,
                              anniversary_date: e.target.value,
                            }))
                          }
                        />
                      </label>
                      <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
                        <span className="meta">{t("Favorite Food")}</span>
                        <input
                          className="url-pill"
                          value={profileForm.favorite_food}
                          onChange={(e) =>
                            setProfileForm((p) => ({
                              ...p,
                              favorite_food: e.target.value,
                            }))
                          }
                        />
                      </label>
                      <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
                        <span className="meta">{t("Hobbies")}</span>
                        <input
                          className="url-pill"
                          value={profileForm.hobbies}
                          onChange={(e) =>
                            setProfileForm((p) => ({
                              ...p,
                              hobbies: e.target.value,
                            }))
                          }
                        />
                      </label>
                    </div>

                    <label style={{ display: "grid", gap: 4, fontSize: 13 }}>
                      <span className="meta">{t("Bio")}</span>
                      <textarea
                        className="composer-textarea"
                        rows={2}
                        value={profileForm.bio}
                        onChange={(e) =>
                          setProfileForm((p) => ({
                            ...p,
                            bio: e.target.value,
                          }))
                        }
                        placeholder={t("Tell your circle about yourself...")}
                      />
                    </label>

                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        gap: 10,
                        flexWrap: "wrap",
                      }}
                    >
                      <label
                        className="btn-mini subtle"
                        style={{ cursor: "pointer" }}
                      >
                        <span>
                          {profileAvatarFile
                            ? profileAvatarFile.name
                            : t("Change Avatar")}
                        </span>
                        <input
                          type="file"
                          accept="image/*"
                          style={{ display: "none" }}
                          onChange={(e) =>
                            setProfileAvatarFile(e.target.files?.[0] ?? null)
                          }
                        />
                      </label>

                      <button
                        type="submit"
                        disabled={savingProfile || isOffline}
                        className="btn-publish"
                        style={{ cursor: "pointer" }}
                      >
                        {savingProfile ? t("Saving...") : t("Save Profile")}
                      </button>
                    </div>
                  </form>
                </div>
              ) : activeTab === "settings" ? (
                <div className="card">
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: 10,
                      marginBottom: 14,
                      flexWrap: "wrap",
                    }}
                  >
                    <div>
                      <h2 style={{ margin: 0, fontSize: 18 }}>
                        {t("Settings")}
                      </h2>
                      <div className="meta" style={{ fontSize: 12.5 }}>
                        {currentUser
                          ? `@${currentUser.username}`
                          : t("Feed preferences")}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setActiveTab("for_you")}
                      className="btn-mini subtle"
                    >
                      {t("Back to Feed")}
                    </button>
                  </div>

                  {settingsNotice && (
                    <div
                      style={{
                        padding: "10px 14px",
                        borderRadius: 12,
                        marginBottom: 14,
                        background: "rgba(16, 185, 129, 0.12)",
                        color: "#059669",
                        fontSize: 13.5,
                        fontWeight: 600,
                      }}
                    >
                      {settingsNotice}
                    </div>
                  )}

                  <div style={{ display: "grid", gap: 16 }}>
                    <div className="friend-row" style={{ padding: "10px 0" }}>
                      <div>
                        <div className="friend-name">
                          {t("Interface Language")}
                        </div>
                        <div className="meta" style={{ fontSize: 12.5 }}>
                          {t("Choose the display language for CircleFeed.")}
                        </div>
                      </div>
                      <select
                        aria-label={t("Interface Language")}
                        value={language || "en"}
                        onChange={(e) => handleLanguageChange(e.target.value)}
                        className="icon-pill"
                        style={{ height: 36, padding: "0 12px", fontSize: 13 }}
                      >
                        <option value="en">English</option>
                        <option value="ta">Tamil (தமிழ்)</option>
                        <option value="ml">Malayalam (മലയാളം)</option>
                        <option value="hi">Hindi (हिन्दी)</option>
                        <option value="es">Spanish</option>
                        <option value="fr">French</option>
                      </select>
                    </div>

                    <div className="friend-row" style={{ padding: "10px 0" }}>
                      <div>
                        <div className="friend-name">{t("Appearance")}</div>
                        <div className="meta" style={{ fontSize: 12.5 }}>
                          {t("Switch between light and dark themes.")}
                        </div>
                      </div>
                      <div style={{ display: "flex", gap: 6 }}>
                        <button
                          type="button"
                          onClick={() => handleThemeChange("light")}
                          className={`btn-mini${
                            themeMode === "light" ? "" : " subtle"
                          }`}
                        >
                          {t("Light")}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleThemeChange("dark")}
                          className={`btn-mini${
                            themeMode === "dark" ? "" : " subtle"
                          }`}
                        >
                          {t("Dark")}
                        </button>
                      </div>
                    </div>

                    <div className="friend-row" style={{ padding: "10px 0" }}>
                      <div>
                        <div className="friend-name">
                          {t("Expand Replies by Default")}
                        </div>
                        <div className="meta" style={{ fontSize: 12.5 }}>
                          {t("Show existing comments on posts automatically.")}
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        checked={expandCommentsByDefault}
                        onChange={(e) => {
                          setExpandCommentsByDefault(e.target.checked);
                          setSettingsNotice(t("Reply display updated."));
                        }}
                      />
                    </div>

                    <div className="friend-row" style={{ padding: "10px 0" }}>
                      <div>
                        <div className="friend-name">
                          {t("Show UTC Timestamps")}
                        </div>
                        <div className="meta" style={{ fontSize: 12.5 }}>
                          {t("Display UTC time beside local post timestamps.")}
                        </div>
                      </div>
                      <input
                        type="checkbox"
                        checked={showUtcTimestamps}
                        onChange={(e) => {
                          setShowUtcTimestamps(e.target.checked);
                          setSettingsNotice(t("Timestamp format updated."));
                        }}
                      />
                    </div>

                    <div
                      className="friend-row"
                      style={{
                        padding: "12px 0",
                        borderTop:
                          "1px solid var(--border-color, rgba(128,128,128,0.18))",
                      }}
                    >
                      <div>
                        <div className="friend-name">
                          {t("Offline Cache & Session")}
                        </div>
                        <div className="meta" style={{ fontSize: 12.5 }}>
                          {t(
                            "Clear cached profile/friends data or sign out of this browser."
                          )}
                        </div>
                      </div>
                      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                        <button
                          type="button"
                          onClick={handleClearOfflineCache}
                          className="btn-mini subtle"
                        >
                          {t("Clear Cache")}
                        </button>
                        <button
                          type="button"
                          onClick={handleLogout}
                          className="btn-mini subtle"
                        >
                          {t("Log out")}
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              ) : activeTab === "network" ? (
                <div className="card">
                  <h2 style={{ marginTop: 0, fontSize: 18 }}>
                    {t("Requests & Connections")}
                  </h2>
                  <p className="meta" style={{ marginBottom: 14 }}>
                    {isOffline
                      ? t(
                          "Viewing cached friends offline. Connect to manage requests."
                        )
                      : t(
                          "Respond to incoming friend requests or discover people to add."
                        )}
                  </p>

                  {!isOffline && (
                    <>
                      <p className="rail-label">
                        {t("Incoming Requests")} ({incomingRequests.length})
                      </p>
                      {incomingRequests.length === 0 ? (
                        <div className="meta" style={{ marginBottom: 16 }}>
                          {t("No pending incoming requests right now.")}
                        </div>
                      ) : (
                        <div style={{ marginBottom: 18 }}>
                          {incomingRequests.map((person) =>
                            renderPersonRow(person)
                          )}
                        </div>
                      )}
                    </>
                  )}

                  <p className="rail-label">
                    {t("My Friends")} ({cachedFriends.length})
                  </p>
                  {cachedFriends.length === 0 ? (
                    <div className="meta" style={{ marginBottom: 16 }}>
                      {t("No cached friends available.")}
                    </div>
                  ) : (
                    <div style={{ marginBottom: 18 }}>
                      {cachedFriends.map((person) => renderPersonRow(person))}
                    </div>
                  )}

                  {!isOffline && (
                    <>
                      <p className="rail-label">{t("People You May Know")}</p>
                      {suggestedPeople.length === 0 ? (
                        <div className="meta">
                          {t("No additional suggestions right now.")}
                        </div>
                      ) : (
                        suggestedPeople.map((person) => renderPersonRow(person))
                      )}
                    </>
                  )}
                </div>
              ) : activeTab === "celebrations" ? (
                <div className="card">
                  <h2 style={{ marginTop: 0, fontSize: 18 }}>
                    {t("Upcoming Celebrations")}
                  </h2>
                  <p className="meta" style={{ marginBottom: 14 }}>
                    {t("Birthdays and anniversaries coming up in your circle.")}
                  </p>

                  {celebrations.length === 0 ? (
                    <div className="meta">
                      {t(
                        "No upcoming friend birthdays or anniversaries in the next 7 days."
                      )}
                    </div>
                  ) : (
                    celebrations.map((item) => {
                      const whenLabel =
                        item.days_left === 0
                          ? t("Today")
                          : item.days_left === 1
                          ? t("Tomorrow")
                          : `${t("In")} ${item.days_left} ${t("days")}`;
                      return (
                        <div
                          key={`${item.username}-${item.event_type}`}
                          className="friend-row"
                        >
                          <div>
                            <div className="friend-name">
                              {item.display_name || item.username}
                            </div>
                            <div className="meta">
                              {t(item.event_type)} · {item.event_date} ·{" "}
                              {whenLabel}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => openFriendFromCelebration(item)}
                            className="btn-mini"
                          >
                            {t("View")}
                          </button>
                        </div>
                      );
                    })
                  )}
                </div>
              ) : isOffline ? (
                <div
                  className="card"
                  style={{ textAlign: "center", padding: "32px 20px" }}
                >
                  <h2 style={{ marginTop: 0, fontSize: 18 }}>
                    {t("Posts require an internet connection")}
                  </h2>
                  <p className="meta" style={{ fontSize: 14, marginBottom: 18 }}>
                    {t(
                      "You are currently offline. You can still view your own profile details or your cached friends list."
                    )}
                  </p>
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "center",
                      gap: 10,
                      flexWrap: "wrap",
                    }}
                  >
                    <button
                      type="button"
                      onClick={() => setOfflineProfileOpen(true)}
                      className="btn-publish"
                      style={{ cursor: "pointer" }}
                    >
                      {t("My Profile Details")}
                    </button>
                    <button
                      type="button"
                      onClick={() => setActiveTab("network")}
                      className="icon-pill"
                      style={{ height: 38, padding: "0 16px", cursor: "pointer" }}
                    >
                      {t("Friends List")} ({cachedFriends.length})
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  {cachedFriends.length > 0 && (
                    <div
                      className="card"
                      style={{ padding: "4px 6px", marginBottom: 16 }}
                    >
                      <div className="circle-strip">
                        {cachedFriends.slice(0, 15).map((friend) => {
                          const fName = friend.full_name || friend.username;
                          const fInitials = fName.slice(0, 2).toUpperCase();
                          return (
                            <button
                              key={friend.id}
                              type="button"
                              onClick={() => setSelectedFriend(friend)}
                              className="circle-story"
                              style={{
                                background: "none",
                                border: "none",
                                padding: 0,
                                cursor: "pointer",
                              }}
                            >
                              <div className="circle-ring">
                                <div className="circle-ring-inner">
                                  {friend.avatar_url ? (
                                    <img
                                      src={friend.avatar_url}
                                      alt={friend.username}
                                      className="avatar"
                                      style={{ width: 48, height: 48 }}
                                    />
                                  ) : (
                                    <div
                                      className="avatar-fallback"
                                      style={{
                                        width: 48,
                                        height: 48,
                                        fontSize: 15,
                                      }}
                                    >
                                      {fInitials}
                                    </div>
                                  )}
                                </div>
                              </div>
                              <span className="circle-story-name">{fName}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  <div className="card">
                    <form onSubmit={handleCreatePost}>
                      <div className="composer-row">
                        {currentUser?.avatar_url ? (
                          <img
                            src={currentUser.avatar_url}
                            alt={currentUser.username}
                            className="avatar"
                          />
                        ) : (
                          <div className="avatar-fallback">
                            {currentUserInitials}
                          </div>
                        )}
                        <div className="composer-input-wrap">
                          <textarea
                            className="composer-textarea"
                            rows={composerOpen || newContent ? 3 : 1}
                            placeholder={
                              activeTab === "friends_only"
                                ? t("Share an update with your friends...")
                                : t("Share something with your circle...")
                            }
                            value={newContent}
                            onFocus={() => setComposerOpen(true)}
                            onChange={(e) => setNewContent(e.target.value)}
                            maxLength={2000}
                          />
                        </div>
                      </div>

                      {newImageUrl.trim() && (
                        <img
                          src={newImageUrl.trim()}
                          alt={t("Preview")}
                          className="post-img"
                          style={{
                            marginTop: 12,
                            marginBottom: 0,
                            maxHeight: 240,
                          }}
                        />
                      )}

                      {(composerOpen ||
                        newContent.trim() ||
                        newImageUrl.trim()) && (
                        <div
                          className="composer-extras"
                          style={{ flexWrap: "wrap", gap: 8 }}
                        >
                          <input
                            ref={fileInputRef}
                            type="file"
                            accept="image/jpeg,image/png,image/webp,image/gif"
                            onChange={handlePhotoFileChange}
                            style={{ display: "none" }}
                          />

                          <input
                            type="url"
                            className="url-pill"
                            placeholder={t("🖼️ Optional photo URL (https://...)")}
                            value={newImageUrl}
                            onChange={(e) => setNewImageUrl(e.target.value)}
                          />

                          <button
                            type="button"
                            className="icon-pill"
                            disabled={uploadingImage || submittingPost}
                            onClick={() => fileInputRef.current?.click()}
                            style={{
                              height: 36,
                              padding: "0 12px",
                              fontSize: 13,
                              fontWeight: 600,
                              cursor: "pointer",
                            }}
                          >
                            {uploadingImage
                              ? t("Uploading...")
                              : `📁 ${t("Upload Photo")}`}
                          </button>

                          <select
                            aria-label={t("Post visibility")}
                            value={newVisibility}
                            onChange={(e) =>
                              setNewVisibility(e.target.value as PostVisibility)
                            }
                            className="icon-pill"
                            style={{
                              height: 36,
                              padding: "0 12px",
                              fontSize: 13,
                              fontWeight: 600,
                              cursor: "pointer",
                            }}
                          >
                            <option value="public">
                              🌍 {t("Public (Everyone)")}
                            </option>
                            <option value="private">
                              🔒 {t("Private (Friends only)")}
                            </option>
                          </select>

                          <button
                            type="submit"
                            className="btn-publish"
                            disabled={
                              submittingPost ||
                              uploadingImage ||
                              !newContent.trim()
                            }
                          >
                            {submittingPost ? t("Sharing...") : t("Share Post")}
                          </button>
                        </div>
                      )}
                    </form>
                  </div>

                  {loading ? (
                    <div className="card">
                      <span className="meta" style={{ fontSize: 14 }}>
                        {t("Loading latest posts...")}
                      </span>
                    </div>
                  ) : visiblePosts.length === 0 ? (
                    <div
                      className="card"
                      style={{ textAlign: "center", padding: "32px 18px" }}
                    >
                      <div style={{ fontWeight: 700, marginBottom: 4 }}>
                        {activeTab === "friends_only"
                          ? t("No friends-circle posts here yet")
                          : t("Your feed is quiet")}
                      </div>
                      <div className="meta">
                        {activeTab === "friends_only"
                          ? t(
                              "Switch to For You Feed or connect with more friends."
                            )
                          : t("Write the first post above to kick things off.")}
                      </div>
                    </div>
                  ) : (
                    <>
                      {visiblePosts.map((post) => {
                        const displayName =
                          post.author.full_name || post.author.username;
                        const initials = displayName.slice(0, 2).toUpperCase();
                        const showComments =
                          openComments[post.id] ??
                          (expandCommentsByDefault && post.comments.length > 0);
                        const isPrivate = post.visibility === "private";
                        const isOwnPost =
                          currentUser !== null &&
                          post.author.id === currentUser.id;
                        const isEditingPost = editingPostId === post.id;

                        return (
                          <article
                            key={post.id}
                            id={`post-${post.id}`}
                            className="card post-card"
                          >
                            <div
                              className="post-top"
                              style={{
                                display: "flex",
                                justifyContent: "space-between",
                                alignItems: "flex-start",
                                gap: 8,
                              }}
                            >
                              <button
                                type="button"
                                onClick={() =>
                                  setSelectedFriend({
                                    id: post.author.id,
                                    username: post.author.username,
                                    full_name: post.author.full_name || "",
                                    avatar_url: post.author.avatar_url || "",
                                    city: "",
                                    relation: "friends",
                                    request_id: null,
                                  })
                                }
                                className="post-author"
                                style={{
                                  background: "none",
                                  border: "none",
                                  padding: 0,
                                  cursor: "pointer",
                                  textAlign: "left",
                                }}
                              >
                                {post.author.avatar_url ? (
                                  <img
                                    src={post.author.avatar_url}
                                    alt={post.author.username}
                                    className="avatar"
                                  />
                                ) : (
                                  <div className="avatar-fallback">
                                    {initials}
                                  </div>
                                )}
                                <div>
                                  <div className="author-title">
                                    {displayName}
                                  </div>
                                  <div
                                    className="meta"
                                    style={{
                                      display: "flex",
                                      alignItems: "center",
                                      gap: 6,
                                      flexWrap: "wrap",
                                    }}
                                  >
                                    <span>
                                      @{post.author.username} ·{" "}
                                      {formatTime(post.created_at)}
                                      {showUtcTimestamps
                                        ? ` (${formatUtcTime(post.created_at)})`
                                        : ""}
                                    </span>
                                    {isPrivate ? (
                                      <span
                                        style={{
                                          display: "inline-flex",
                                          alignItems: "center",
                                          gap: 3,
                                          padding: "1px 8px",
                                          borderRadius: 999,
                                          fontSize: 11,
                                          fontWeight: 600,
                                          background:
                                            "rgba(245, 158, 11, 0.14)",
                                          color: "#d97706",
                                        }}
                                      >
                                        🔒 {t("Friends only")}
                                      </span>
                                    ) : (
                                      <span className="meta">
                                        · 🌍 {t("Public")}
                                      </span>
                                    )}
                                  </div>
                                </div>
                              </button>

                              {isOwnPost && !isEditingPost && (
                                <div style={{ display: "flex", gap: 6 }}>
                                  <button
                                    type="button"
                                    className="btn-mini subtle"
                                    onClick={() => startEditingPost(post)}
                                  >
                                    {t("Edit")}
                                  </button>
                                  <button
                                    type="button"
                                    className="btn-mini subtle"
                                    disabled={deletingPostId === post.id}
                                    onClick={() => handleDeletePost(post.id)}
                                  >
                                    {deletingPostId === post.id
                                      ? "..."
                                      : t("Delete")}
                                  </button>
                                </div>
                              )}
                            </div>

                            {isEditingPost ? (
                              <form
                                onSubmit={(e) => handleSavePost(e, post.id)}
                                style={{ marginTop: 10 }}
                              >
                                <textarea
                                  className="composer-textarea"
                                  rows={3}
                                  value={editPostContent}
                                  onChange={(e) =>
                                    setEditPostContent(e.target.value)
                                  }
                                  maxLength={2000}
                                  style={{ width: "100%" }}
                                />
                                <div
                                  style={{
                                    display: "flex",
                                    justifyContent: "space-between",
                                    alignItems: "center",
                                    gap: 8,
                                    marginTop: 8,
                                    flexWrap: "wrap",
                                  }}
                                >
                                  <select
                                    aria-label={t("Edit post visibility")}
                                    value={editPostVisibility}
                                    onChange={(e) =>
                                      setEditPostVisibility(
                                        e.target.value as PostVisibility
                                      )
                                    }
                                    className="icon-pill"
                                    style={{
                                      height: 32,
                                      padding: "0 10px",
                                      fontSize: 12.5,
                                      fontWeight: 600,
                                    }}
                                  >
                                    <option value="public">
                                      🌍 {t("Public")}
                                    </option>
                                    <option value="private">
                                      🔒 {t("Friends only")}
                                    </option>
                                  </select>
                                  <div style={{ display: "flex", gap: 6 }}>
                                    <button
                                      type="button"
                                      className="btn-mini subtle"
                                      onClick={() => setEditingPostId(null)}
                                    >
                                      {t("Cancel")}
                                    </button>
                                    <button
                                      type="submit"
                                      className="btn-mini"
                                      disabled={
                                        savingPostId === post.id ||
                                        !editPostContent.trim()
                                      }
                                    >
                                      {savingPostId === post.id
                                        ? t("Saving...")
                                        : t("Save")}
                                    </button>
                                  </div>
                                </div>
                              </form>
                            ) : (
                              <p className="post-text">{t(post.content)}</p>
                            )}

                            {post.image_url && (
                              <img
                                src={post.image_url}
                                alt={t("Post attachment")}
                                className="post-img"
                              />
                            )}

                            <div className="post-footer-bar">
                              <div
                                className="reaction-group"
                                style={{ gap: 6, flexWrap: "wrap" }}
                              >
                                {POST_REACTIONS.map((emoji) => {
                                  const count = post.reactions?.[emoji] ?? 0;
                                  const isSelected = post.my_reaction === emoji;

                                  return (
                                    <button
                                      key={emoji}
                                      type="button"
                                      onClick={() =>
                                        handleSelectReaction(post.id, emoji)
                                      }
                                      disabled={!!reactingPosts[post.id]}
                                      className={`react-chip${
                                        isSelected ? " liked" : ""
                                      }`}
                                      title={`${t("React with")} ${emoji}`}
                                    >
                                      <span>{emoji}</span>
                                      {count > 0 && <span>{count}</span>}
                                    </button>
                                  );
                                })}

                                <button
                                  type="button"
                                  onClick={() => handleOpenCommentBox(post.id)}
                                  className="react-chip"
                                >
                                  <span>💬</span>
                                  <span>{post.comments.length}</span>
                                </button>
                              </div>

                              <button
                                type="button"
                                onClick={() =>
                                  setOpenComments((prev) => ({
                                    ...prev,
                                    [post.id]: !showComments,
                                  }))
                                }
                                className="meta"
                                style={{
                                  background: "none",
                                  border: "none",
                                  cursor: "pointer",
                                }}
                              >
                                {showComments
                                  ? t("Hide replies")
                                  : t("Add reply")}
                              </button>
                            </div>

                            {showComments && (
                              <div className="comments-box">
                                {post.comments.map((comment) => {
                                  const cName =
                                    comment.author.full_name ||
                                    comment.author.username;
                                  const cInit = cName.slice(0, 2).toUpperCase();
                                  const isOwnComment =
                                    currentUser !== null &&
                                    comment.author.id === currentUser.id;
                                  const isEditingComment =
                                    editingCommentId === comment.id;

                                  return (
                                    <div key={comment.id} className="comment-item">
                                      <button
                                        type="button"
                                        onClick={() =>
                                          setSelectedFriend({
                                            id: comment.author.id,
                                            username: comment.author.username,
                                            full_name:
                                              comment.author.full_name || "",
                                            avatar_url:
                                              comment.author.avatar_url || "",
                                            city: "",
                                            relation: "friends",
                                            request_id: null,
                                          })
                                        }
                                        style={{
                                          background: "none",
                                          border: "none",
                                          padding: 0,
                                          cursor: "pointer",
                                          flexShrink: 0,
                                        }}
                                      >
                                        {comment.author.avatar_url ? (
                                          <img
                                            src={comment.author.avatar_url}
                                            alt={comment.author.username}
                                            className="avatar-sm"
                                          />
                                        ) : (
                                          <div className="avatar-fallback-sm">
                                            {cInit}
                                          </div>
                                        )}
                                      </button>
                                      <div
                                        className="comment-pill"
                                        style={{ flex: 1 }}
                                      >
                                        <div
                                          style={{
                                            display: "flex",
                                            justifyContent: "space-between",
                                            alignItems: "center",
                                            gap: 8,
                                          }}
                                        >
                                          <div>
                                            <button
                                              type="button"
                                              onClick={() =>
                                                setSelectedFriend({
                                                  id: comment.author.id,
                                                  username:
                                                    comment.author.username,
                                                  full_name:
                                                    comment.author.full_name ||
                                                    "",
                                                  avatar_url:
                                                    comment.author.avatar_url ||
                                                    "",
                                                  city: "",
                                                  relation: "friends",
                                                  request_id: null,
                                                })
                                              }
                                              style={{
                                                background: "none",
                                                border: "none",
                                                padding: 0,
                                                cursor: "pointer",
                                                color: "inherit",
                                              }}
                                            >
                                              <strong style={{ fontSize: 13 }}>
                                                {cName}
                                              </strong>
                                            </button>{" "}
                                            <span className="meta">
                                              @{comment.author.username} ·{" "}
                                              {formatUtcTime(comment.created_at)}
                                            </span>
                                          </div>

                                          {isOwnComment && !isEditingComment && (
                                            <div
                                              style={{ display: "flex", gap: 4 }}
                                            >
                                              <button
                                                type="button"
                                                className="btn-mini subtle"
                                                style={{
                                                  padding: "1px 6px",
                                                  fontSize: 11,
                                                }}
                                                onClick={() =>
                                                  startEditingComment(
                                                    comment.id,
                                                    comment.body
                                                  )
                                                }
                                              >
                                                {t("Edit")}
                                              </button>
                                              <button
                                                type="button"
                                                className="btn-mini subtle"
                                                style={{
                                                  padding: "1px 6px",
                                                  fontSize: 11,
                                                }}
                                                disabled={
                                                  deletingCommentId === comment.id
                                                }
                                                onClick={() =>
                                                  handleDeleteComment(
                                                    post.id,
                                                    comment.id
                                                  )
                                                }
                                              >
                                                {deletingCommentId === comment.id
                                                  ? "..."
                                                  : t("Delete")}
                                              </button>
                                            </div>
                                          )}
                                        </div>

                                        {isEditingComment ? (
                                          <form
                                            onSubmit={(e) =>
                                              handleSaveComment(
                                                e,
                                                post.id,
                                                comment.id
                                              )
                                            }
                                            style={{
                                              display: "flex",
                                              gap: 6,
                                              marginTop: 6,
                                            }}
                                          >
                                            <input
                                              type="text"
                                              className="comment-input"
                                              value={editCommentBody}
                                              onChange={(e) =>
                                                setEditCommentBody(e.target.value)
                                              }
                                              maxLength={1000}
                                              style={{ flex: 1 }}
                                            />
                                            <button
                                              type="button"
                                              className="btn-mini subtle"
                                              onClick={() =>
                                                setEditingCommentId(null)
                                              }
                                            >
                                              {t("Cancel")}
                                            </button>
                                            <button
                                              type="submit"
                                              className="btn-mini"
                                              disabled={
                                                savingCommentId === comment.id ||
                                                !editCommentBody.trim()
                                              }
                                            >
                                              {savingCommentId === comment.id
                                                ? "..."
                                                : t("Save")}
                                            </button>
                                          </form>
                                        ) : (
                                          <div style={{ marginTop: 2 }}>
                                            {t(comment.body)}
                                          </div>
                                        )}
                                      </div>
                                    </div>
                                  );
                                })}

                                <form
                                  className="comment-form"
                                  onSubmit={(e) => handleAddComment(e, post.id)}
                                >
                                  <input
                                    ref={(el) => {
                                      commentInputRefs.current[post.id] = el;
                                    }}
                                    type="text"
                                    className="comment-input"
                                    placeholder={t("Write a reply...")}
                                    value={commentDrafts[post.id] || ""}
                                    onChange={(e) =>
                                      setCommentDrafts((prev) => ({
                                        ...prev,
                                        [post.id]: e.target.value,
                                      }))
                                    }
                                    maxLength={1000}
                                  />
                                  <button
                                    type="submit"
                                    className="btn-publish"
                                    style={{
                                      height: 34,
                                      padding: "0 14px",
                                      fontSize: 13,
                                    }}
                                    disabled={
                                      !!submittingComments[post.id] ||
                                      !(commentDrafts[post.id] || "").trim()
                                    }
                                  >
                                    {submittingComments[post.id]
                                      ? "..."
                                      : t("Reply")}
                                  </button>
                                </form>
                              </div>
                            )}
                          </article>
                        );
                      })}

                      <div
                        ref={loadMoreSentinelRef}
                        style={{
                          textAlign: "center",
                          padding: "14px 12px 24px",
                        }}
                      >
                        {loadingMore ? (
                          <span className="meta" style={{ fontSize: 13.5 }}>
                            {t("Loading more posts...")}
                          </span>
                        ) : hasNext ? (
                          <button
                            type="button"
                            onClick={() =>
                              void loadFeed(page + 1, { append: true })
                            }
                            className="btn-mini subtle"
                          >
                            {t("Load more posts")} ({posts.length} / {totalCount})
                          </button>
                        ) : (
                          <span className="meta" style={{ fontSize: 13 }}>
                            {t("You're all caught up")} ({totalCount})
                          </span>
                        )}
                      </div>
                    </>
                  )}
                </>
              )}
            </main>

            {!isOffline && (
              <aside className="rail-sticky">
                {incomingRequests.length > 0 && (
                  <div className="card" style={{ marginBottom: 16 }}>
                    <div
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        marginBottom: 10,
                      }}
                    >
                      <p className="rail-label" style={{ margin: 0 }}>
                        {t("Friend Requests")} ({incomingRequests.length})
                      </p>
                    </div>
                    {incomingRequests.map((person) => renderPersonRow(person))}
                  </div>
                )}

                <div className="card">
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      marginBottom: 10,
                    }}
                  >
                    <p className="rail-label" style={{ margin: 0 }}>
                      {t("People You May Know")}
                    </p>
                    {loadingSuggestions && <span className="meta">...</span>}
                  </div>

                  {suggestedPeople.length === 0 ? (
                    <div className="meta" style={{ fontSize: 13 }}>
                      {t("No new friend suggestions right now.")}
                    </div>
                  ) : (
                    suggestedPeople
                      .slice(0, 6)
                      .map((person) => renderPersonRow(person))
                  )}
                </div>
              </aside>
            )}
          </div>
        )}
      </div>

      <PrivateMessagesModal
        open={dmModalOpen}
        onClose={() => setDmModalOpen(false)}
        currentUserId={currentUser?.id ?? null}
        friends={cachedFriends}
        initialUsername={dmTargetUsername}
        isOffline={isOffline}
        latestWsEvent={latestDmEvent}
        onUnreadCountChange={setUnreadDmCount}
      />

      {selectedFriend && (
        <div
          onClick={(e) => {
            if (e.target === e.currentTarget) setSelectedFriend(null);
          }}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(0, 0, 0, 0.52)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 16,
            zIndex: 65,
          }}
        >
          <div
            className="card"
            style={{ width: "100%", maxWidth: 440, margin: 0 }}
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                marginBottom: 14,
              }}
            >
              <h3 style={{ margin: 0, fontSize: 17 }}>
                {isOffline ? t("Friend Details (Cached)") : t("Friend Details")}
              </h3>
              <button
                type="button"
                onClick={() => setSelectedFriend(null)}
                className="btn-mini subtle"
              >
                {t("Close")}
              </button>
            </div>

            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: 12,
                marginBottom: 14,
              }}
            >
              {resolvedFriendAvatar ? (
                <img
                  src={resolvedFriendAvatar}
                  alt={selectedFriend.username}
                  className="avatar"
                />
              ) : (
                <div className="avatar-fallback">
                  {resolvedFriendName.slice(0, 2).toUpperCase()}
                </div>
              )}
              <div>
                <div style={{ fontWeight: 700, fontSize: 16 }}>
                  {resolvedFriendName}
                </div>
                <div className="meta">@{selectedFriend.username}</div>
                {resolvedFriendCity && (
                  <div className="meta">📍 {resolvedFriendCity}</div>
                )}
              </div>
            </div>

            {loadingFriendDetails && !selectedFriendDetails && (
              <div className="meta" style={{ marginBottom: 10 }}>
                {t("Loading profile details...")}
              </div>
            )}

            {resolvedFriendBio && (
              <div style={{ fontSize: 14, marginBottom: 12 }}>
                {resolvedFriendBio}
              </div>
            )}

            <div
              style={{
                display: "grid",
                gap: 6,
                marginBottom: 14,
                fontSize: 13.5,
              }}
            >
              <div>
                <span className="meta">{t("Status")}: </span>
                <strong>
                  {isOwnSelectedProfile
                    ? t("Your Profile")
                    : selectedFriend.relation === "friends"
                    ? t("Connected Friend")
                    : selectedFriend.relation === "outgoing_pending"
                    ? t("Request Sent")
                    : selectedFriend.relation === "incoming_pending"
                    ? t("Incoming Request")
                    : t("Not Connected")}
                </strong>
              </div>

              {resolvedFriendEmail && (
                <div>
                  <span className="meta">{t("Email")}: </span>
                  <span>{resolvedFriendEmail}</span>
                </div>
              )}

              {resolvedFriendPhone && (
                <div>
                  <span className="meta">{t("Phone")}: </span>
                  <span>{resolvedFriendPhone}</span>
                </div>
              )}

              {resolvedFriendBirthday && (
                <div>
                  <span className="meta">{t("Birthday")}: </span>
                  <span>{resolvedFriendBirthday}</span>
                </div>
              )}

              {resolvedFriendAnniversary && (
                <div>
                  <span className="meta">{t("Anniversary")}: </span>
                  <span>{resolvedFriendAnniversary}</span>
                </div>
              )}

              {selectedFriend.suggestion_reason && (
                <div className="meta">
                  {t(selectedFriend.suggestion_reason)}
                </div>
              )}
            </div>

            {isOffline && !selectedFriendDetails && (
              <div className="meta" style={{ marginBottom: 14, fontSize: 12.5 }}>
                {t(
                  "Extra profile details were not cached yet for this user. Connect to the internet to load full details."
                )}
              </div>
            )}

            <div
              style={{
                display: "flex",
                justifyContent: "flex-end",
                gap: 8,
                flexWrap: "wrap",
              }}
            >
              {!isOwnSelectedProfile && selectedFriend.relation === "friends" && (
                <button
                  type="button"
                  onClick={() => openMessagesWith(selectedFriend.username)}
                  className="btn-publish"
                  style={{ cursor: "pointer" }}
                >
                  {t("Message")}
                </button>
              )}

              {!isOffline && (
                <a
                  href={`${BACKEND_ORIGIN}/${
                    isOwnSelectedProfile
                      ? "dashboard"
                      : `friend/${selectedFriend.username}`
                  }`}
                  onClick={(e) =>
                    handleBackendNav(
                      e,
                      isOwnSelectedProfile
                        ? "/dashboard"
                        : `/friend/${selectedFriend.username}`
                    )
                  }
                  className="btn-mini subtle"
                  style={{
                    textDecoration: "none",
                    display: "inline-flex",
                    alignItems: "center",
                    padding: "8px 14px",
                  }}
                >
                  {navigatingPath ===
                  (isOwnSelectedProfile
                    ? "/dashboard"
                    : `/friend/${selectedFriend.username}`)
                    ? t("Opening...")
                    : t("Open Full Profile Page")}
                </a>
              )}
            </div>
          </div>
        </div>
      )}

      {offlineProfileOpen && (
        <div
          onClick={(e) => {
            if (e.target === e.currentTarget) setOfflineProfileOpen(false);
          }}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(0, 0, 0, 0.52)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: 16,
            zIndex: 65,
          }}
        >
          <div
            className="card"
            style={{ width: "100%", maxWidth: 440, margin: 0 }}
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                marginBottom: 14,
              }}
            >
              <h3 style={{ margin: 0, fontSize: 17 }}>
                {t("My Profile (Offline Cache)")}
              </h3>
              <button
                type="button"
                onClick={() => setOfflineProfileOpen(false)}
                className="btn-mini subtle"
              >
                {t("Close")}
              </button>
            </div>

            {currentUser ? (
              <>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 12,
                    marginBottom: 14,
                  }}
                >
                  {currentUser.avatar_url ? (
                    <img
                      src={currentUser.avatar_url}
                      alt={currentUser.username}
                      className="avatar"
                    />
                  ) : (
                    <div className="avatar-fallback">{currentUserInitials}</div>
                  )}
                  <div>
                    <div style={{ fontWeight: 700, fontSize: 16 }}>
                      {currentUserLabel}
                    </div>
                    <div className="meta">@{currentUser.username}</div>
                    {currentUser.city && (
                      <div className="meta">📍 {currentUser.city}</div>
                    )}
                  </div>
                </div>

                {currentUser.bio && (
                  <div style={{ fontSize: 14, marginBottom: 12 }}>
                    {currentUser.bio}
                  </div>
                )}

                <div
                  style={{
                    display: "grid",
                    gap: 6,
                    marginBottom: 14,
                    fontSize: 13.5,
                  }}
                >
                  {currentUser.email && (
                    <div>
                      <span className="meta">{t("Email")}: </span>
                      <span>{currentUser.email}</span>
                    </div>
                  )}
                  {currentUser.phone && (
                    <div>
                      <span className="meta">{t("Phone")}: </span>
                      <span>{currentUser.phone}</span>
                    </div>
                  )}
                  <div>
                    <span className="meta">{t("Friends")}: </span>
                    <strong>{cachedFriends.length}</strong>
                  </div>
                </div>
              </>
            ) : (
              <div className="meta" style={{ marginBottom: 14 }}>
                {t(
                  "No cached profile details found yet. Connect once to save your profile for offline viewing."
                )}
              </div>
            )}

            <div className="meta" style={{ fontSize: 12.5 }}>
              {t(
                "You are currently offline. Reconnect to edit profile settings or open the full dashboard."
              )}
            </div>
          </div>
        </div>
      )}
    </>
  );
}