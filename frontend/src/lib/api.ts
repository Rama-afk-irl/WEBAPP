import {
  clearLogUserContext,
  createTraceId,
  getSessionId,
  logEvent,
} from "@/utils/logger";

const isProd = process.env.NODE_ENV === "production";
const PROD_BACKEND_URL = "https://webapp-o7g2.onrender.com";
const DEV_BACKEND_URL = "http://127.0.0.1:8000";

const rawEnvApiUrl = process.env.NEXT_PUBLIC_API_URL;

// Option A: In production, default to "" (same-origin) so /api/* hits the
// Next.js rewrite in next.config.ts and avoids cross-site cookie blocking.
export const API_BASE_URL = (
  rawEnvApiUrl !== undefined ? rawEnvApiUrl : isProd ? "" : DEV_BACKEND_URL
).replace(/\/+$/, "");

// Always keep an explicit absolute backend origin for OAuth redirects & WebSockets.
export const BACKEND_ORIGIN = (
  rawEnvApiUrl && rawEnvApiUrl.startsWith("http")
    ? rawEnvApiUrl
    : isProd
      ? PROD_BACKEND_URL
      : DEV_BACKEND_URL
).replace(/\/+$/, "");

export function getWebSocketBaseUrl(): string {
  const wsSource = (
    process.env.NEXT_PUBLIC_WS_URL || BACKEND_ORIGIN
  ).replace(/\/+$/, "");
  return wsSource.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
}

export const AUTH_TOKEN_STORAGE_KEY = "circlefeed_web_auth_token";
const TOKEN_HASH_PARAM = "cf_token";

export function setAuthToken(token: string): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    if (token) {
      window.localStorage.setItem(AUTH_TOKEN_STORAGE_KEY, token);
    }
  } catch {
    // Ignore restricted storage errors
  }
}

export function clearAuthToken(): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.removeItem(AUTH_TOKEN_STORAGE_KEY);
  } catch {
    // Ignore restricted storage errors
  }
}

export function consumeAuthTokenFromHash(): string | null {
  try {
    if (typeof window === "undefined") return null;
    const rawHash = window.location.hash || "";
    if (!rawHash || !rawHash.includes(`${TOKEN_HASH_PARAM}=`)) return null;

    const hashBody = rawHash.startsWith("#") ? rawHash.slice(1) : rawHash;
    const params = new URLSearchParams(hashBody);
    const token = params.get(TOKEN_HASH_PARAM);
    if (!token) return null;

    setAuthToken(token);
    params.delete(TOKEN_HASH_PARAM);
    const nextHash = params.toString();
    if (window.history && typeof window.history.replaceState === "function") {
      window.history.replaceState(
        null,
        "",
        `${window.location.pathname}${window.location.search}${nextHash ? `#${nextHash}` : ""}`
      );
    }
    return token;
  } catch {
    return null;
  }
}

export function getAuthToken(): string | null {
  const fromHash = consumeAuthTokenFromHash();
  if (fromHash) return fromHash;
  try {
    if (typeof window === "undefined" || !window.localStorage) return null;
    return window.localStorage.getItem(AUTH_TOKEN_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function withAuthHeaders(init?: HeadersInit): Headers {
  const headers = new Headers(init || {});
  const token = getAuthToken();
  if (token && !headers.has("Authorization")) {
    headers.set("Authorization", `Bearer ${token}`);
  }
  return headers;
}

export type UnauthorizedHandler = () => void | Promise<void>;

let unauthorizedHandler: UnauthorizedHandler | null = null;

export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
  unauthorizedHandler = handler;
}

export type PostVisibility = "public" | "private";

export interface PostAuthor {
  id: number;
  username: string;
  full_name: string;
  avatar_url: string;
}

export interface PostComment {
  id: number;
  post_id: number;
  body: string;
  created_at: string;
  author: PostAuthor;
}

export interface PostItem {
  id: number;
  content: string;
  image_url: string;
  visibility?: PostVisibility;
  created_at: string;
  author: PostAuthor;
  likes_count: number;
  liked_by_me: boolean;
  comments: PostComment[];
  reactions?: Record<string, number>;
  my_reaction?: PostReactionType | null;
}

export interface PostsListResponse {
  posts: PostItem[];
  page?: number;
  page_size?: number;
  total_count?: number;
  total_pages?: number;
  has_next?: boolean;
  has_prev?: boolean;
}

export type NotificationType =
  | "post_reaction"
  | "post_comment"
  | "friend_request"
  | "friend_accepted"
  | (string & {});

export interface NotificationActor {
  id: number;
  username: string;
  full_name: string;
  avatar_url: string;
}

export interface AppNotification {
  id: number;
  recipient_id?: number;
  type: NotificationType;
  entity_type?: string;
  entity_id?: number | null;
  body?: string;
  metadata?: Record<string, unknown>;
  is_read: boolean;
  created_at: string;
  actor: NotificationActor;
}

export interface NotificationsResponse {
  notifications: AppNotification[];
  unread_count: number;
}

export interface DirectMessageItem {
  id: number;
  sender_id: number;
  recipient_id: number;
  body: string;
  is_read: boolean;
  created_at: string;
  _pending?: boolean;
}

export interface MessageThreadFriend {
  id: number;
  username: string;
  full_name: string;
  city?: string;
  avatar_url: string;
}

export interface MessageThreadItem {
  friend: MessageThreadFriend;
  last_message: string;
  last_message_sender_id: number | null;
  last_message_at: string | null;
  unread_count: number;
}

export interface ConversationHistoryResponse {
  partner: MessageThreadFriend;
  messages: DirectMessageItem[];
  has_more: boolean;
}

export interface MessageThreadsResponse {
  threads: MessageThreadItem[];
  total_unread: number;
}

export class ApiError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function apiFetch<T>(
  path: string,
  options: RequestInit = {}
): Promise<T> {
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  const url = `${API_BASE_URL}${normalizedPath}`;
  const headers = withAuthHeaders(options.headers);
  const method = (options.method || "GET").toUpperCase();
  const startedAt = Date.now();
  const traceId = createTraceId("api");

  if (
    options.body &&
    !(options.body instanceof FormData) &&
    !headers.has("Content-Type")
  ) {
    headers.set("Content-Type", "application/json");
  }
  headers.set("X-Request-Id", traceId);
  headers.set("X-Session-Id", getSessionId());

  const controller = options.signal ? null : new AbortController();
  const timeoutId = controller
    ? setTimeout(() => controller.abort(), 25000)
    : null;

  let response: Response;
  try {
    response = await fetch(url, {
      ...options,
      headers,
      credentials: "include",
      signal: options.signal ?? controller?.signal,
    });
  } catch (err) {
    if (timeoutId) clearTimeout(timeoutId);
    const wrappedErr =
      err instanceof Error && err.name === "AbortError"
        ? new Error("Request timed out")
        : err;
    logEvent(
      "error",
      "api_request_failed",
      { method, path: normalizedPath },
      {
        traceId,
        durationMs: Date.now() - startedAt,
        action: "api_fetch",
        intent: `${method} ${normalizedPath}`,
        outcome: "failed",
        error: wrappedErr,
      }
    );
    throw wrappedErr;
  }
  if (timeoutId) clearTimeout(timeoutId);

  const isJson = response.headers
    .get("content-type")
    ?.includes("application/json");
  const data = isJson ? await response.json().catch(() => null) : null;

  if (!response.ok) {
    const message =
      (data && (data.detail || data.message)) ||
      `Request failed with status ${response.status}`;
    const apiErr = new ApiError(response.status, message);

    if (response.status === 401) {
      clearAuthToken();
      clearLogUserContext();
      if (unauthorizedHandler) {
        void Promise.resolve(unauthorizedHandler()).catch(() => {});
      }
    }

    logEvent(
      response.status >= 500 ? "error" : "warn",
      "api_response_error",
      { method, path: normalizedPath, status: response.status },
      {
        traceId,
        durationMs: Date.now() - startedAt,
        action: "api_fetch",
        intent: `${method} ${normalizedPath}`,
        outcome: "failed",
        error: apiErr,
      }
    );
    throw apiErr;
  }

  return data as T;
}

export interface AuthSessionUser {
  id: number;
  username: string;
  full_name: string;
  avatar_url: string;
}

export interface AuthSessionResponse {
  ok: boolean;
  access_token: string;
  user: AuthSessionUser;
}

export const authApi = {
  login: (username: string, password: string) =>
    apiFetch<AuthSessionResponse>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ username, password }),
    }),
  register: (username: string, password: string, full_name = "") =>
    apiFetch<AuthSessionResponse>("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({ username, password, full_name }),
    }),
  logout: () =>
    apiFetch<{ ok: boolean }>("/api/auth/logout", {
      method: "POST",
    }),
  providers: () =>
    apiFetch<{ local: boolean; google: boolean }>("/api/auth/providers"),
};

export const postsApi = {
  listPosts: (page = 1, pageSize = 10) =>
    apiFetch<PostsListResponse>(`/api/posts?page=${page}&page_size=${pageSize}`),
  createPost: (
    content: string,
    image_url = "",
    visibility: PostVisibility = "public"
  ) =>
    apiFetch<{ post: PostItem }>("/api/posts", {
      method: "POST",
      body: JSON.stringify({ content, image_url, visibility }),
    }),
  toggleLike: (postId: number) =>
    apiFetch<{ post_id: number; liked_by_me: boolean; likes_count: number }>(
      `/api/posts/${postId}/like`,
      { method: "POST" }
    ),
  addComment: (postId: number, body: string) =>
    apiFetch<{ comment: PostComment }>(`/api/posts/${postId}/comments`, {
      method: "POST",
      body: JSON.stringify({ body }),
    }),
  react: (postId: number, reaction_type: PostReactionType) =>
    apiFetch<{
      post_id: number;
      reactions: Record<string, number>;
      my_reaction: PostReactionType | null;
      likes_count: number;
      liked_by_me: boolean;
    }>(`/api/posts/${postId}/react`, {
      method: "POST",
      body: JSON.stringify({ reaction_type }),
    }),
  updatePost: (
    postId: number,
    updates: { content?: string; visibility?: PostVisibility }
  ) =>
    apiFetch<{ id: number; content: string; visibility: PostVisibility }>(
      `/api/posts/${postId}`,
      {
        method: "PATCH",
        body: JSON.stringify(updates),
      }
    ),
  deletePost: (postId: number) =>
    apiFetch<{ deleted: boolean; post_id: number }>(`/api/posts/${postId}`, {
      method: "DELETE",
    }),
  updateComment: (postId: number, commentId: number, body: string) =>
    apiFetch<{ id: number; post_id: number; body: string }>(
      `/api/posts/${postId}/comments/${commentId}`,
      {
        method: "PATCH",
        body: JSON.stringify({ body }),
      }
    ),
  deleteComment: (postId: number, commentId: number) =>
    apiFetch<{ deleted: boolean; post_id: number; comment_id: number }>(
      `/api/posts/${postId}/comments/${commentId}`,
      {
        method: "DELETE",
      }
    ),
};

export interface FriendSearchResult {
  id: number;
  username: string;
  full_name: string;
  city: string;
  avatar_url: string;
  relation: "friends" | "outgoing_pending" | "incoming_pending" | "none";
  request_id: number | null;
  suggestion_reason?: string;
  suggestion_score?: number;
}

export const friendsApi = {
  search: (q: string) =>
    apiFetch<{ results: FriendSearchResult[] }>(
      `/api/friends/search?q=${encodeURIComponent(q)}`
    ),
  suggestions: () =>
    apiFetch<{ results: FriendSearchResult[] }>("/api/friends/suggestions"),
  sendRequest: (targetId: number) =>
    apiFetch<{ status: string }>(`/api/friends/request/${targetId}`, {
      method: "POST",
    }),
  acceptRequest: (requestId: number) =>
    apiFetch<{ status: string }>(`/api/friends/accept/${requestId}`, {
      method: "POST",
    }),
  declineRequest: (requestId: number) =>
    apiFetch<{ status: string }>(`/api/friends/decline/${requestId}`, {
      method: "POST",
    }),
  incomingRequests: () =>
    apiFetch<{ results: FriendSearchResult[] }>(
      "/api/friends/requests/incoming"
    ),
};

export const notificationsApi = {
  list: (limit = 30) =>
    apiFetch<NotificationsResponse>(`/api/notifications?limit=${limit}`),
  markRead: (payload: { ids?: number[]; all?: boolean }) =>
    apiFetch<{ unread_count: number }>("/api/notifications/read", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
};

export const messagesApi = {
  threads: () => apiFetch<MessageThreadsResponse>("/api/messages/threads"),
  history: (username: string, limit = 30, beforeId?: number) => {
    const params = new URLSearchParams({ limit: String(limit) });
    if (typeof beforeId === "number") {
      params.set("before_id", String(beforeId));
    }
    return apiFetch<ConversationHistoryResponse>(
      `/api/messages/${encodeURIComponent(username)}?${params.toString()}`
    );
  },
  send: (username: string, body: string) =>
    apiFetch<{ message: DirectMessageItem }>(
      `/api/messages/${encodeURIComponent(username)}`,
      {
        method: "POST",
        body: JSON.stringify({ body }),
      }
    ),
  markRead: (payload: { username?: string; all?: boolean }) =>
    apiFetch<{ marked_read: number }>("/api/messages/read", {
      method: "POST",
      body: JSON.stringify(payload),
    }),
};

export const POST_REACTIONS = ["❤️", "😂", "😮", "👏", "🔥"] as const;
export type PostReactionType = (typeof POST_REACTIONS)[number];