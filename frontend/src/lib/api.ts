import {
  clearLogUserContext,
  createTraceId,
  getSessionId,
  logEvent,
} from "@/utils/logger";

export const API_BASE_URL = (
  process.env.NEXT_PUBLIC_API_URL || "http://127.0.0.1:8000"
).replace(/\/+$/, "");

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
  const headers = new Headers(options.headers || {});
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

  let response: Response;
  try {
    response = await fetch(url, {
      ...options,
      headers,
      credentials: "include",
    });
  } catch (err) {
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
        error: err,
      }
    );
    throw err;
  }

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