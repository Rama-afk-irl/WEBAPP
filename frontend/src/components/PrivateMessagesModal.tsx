"use client";

import {
  FormEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  DirectMessageItem,
  FriendSearchResult,
  messagesApi,
  MessageThreadItem,
} from "@/lib/api";
import { isWebNetworkError } from "@/services/offlineCache";
import { useLanguage } from "@/i18n/LanguageContext";

interface PrivateMessagesModalProps {
  open: boolean;
  onClose: () => void;
  currentUserId: number | null;
  friends: FriendSearchResult[];
  initialUsername: string | null;
  isOffline: boolean;
  latestWsEvent: Record<string, unknown> | null;
  onUnreadCountChange: (count: number) => void;
}

interface QueuedDirectMessage {
  client_id: string;
  sender_id: number;
  recipient_username: string;
  body: string;
  created_at: string;
}

interface UiDirectMessage extends DirectMessageItem {
  _clientId?: string;
  _pending?: boolean;
  _queued?: boolean;
}

const THREADS_CACHE_KEY = "circlefeed_web_cache:v1:dm_threads";
const OUTBOX_QUEUE_KEY = "circlefeed_web_cache:v1:dm_outbox";

function getConversationCacheKey(username: string): string {
  return `circlefeed_web_cache:v1:dm:${username.toLowerCase()}`;
}

function readThreadsCache(): MessageThreadItem[] {
  try {
    if (typeof window === "undefined" || !window.localStorage) return [];
    const raw = window.localStorage.getItem(THREADS_CACHE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as MessageThreadItem[]) : [];
  } catch {
    return [];
  }
}

function writeThreadsCache(threads: MessageThreadItem[]): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(
      THREADS_CACHE_KEY,
      JSON.stringify(threads.slice(0, 40))
    );
  } catch {
    // Ignore storage errors
  }
}

function readConversationCache(username: string): UiDirectMessage[] {
  try {
    if (typeof window === "undefined" || !window.localStorage) return [];
    const raw = window.localStorage.getItem(getConversationCacheKey(username));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as UiDirectMessage[]) : [];
  } catch {
    return [];
  }
}

function writeConversationCache(username: string, list: UiDirectMessage[]): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    const persistable = list.map(({ _pending, ...rest }) => rest);
    window.localStorage.setItem(
      getConversationCacheKey(username),
      JSON.stringify(persistable.slice(-100))
    );
  } catch {
    // Ignore storage errors
  }
}

function readOutboxQueue(): QueuedDirectMessage[] {
  try {
    if (typeof window === "undefined" || !window.localStorage) return [];
    const raw = window.localStorage.getItem(OUTBOX_QUEUE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as QueuedDirectMessage[]) : [];
  } catch {
    return [];
  }
}

function writeOutboxQueue(queue: QueuedDirectMessage[]): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(OUTBOX_QUEUE_KEY, JSON.stringify(queue.slice(-100)));
  } catch {
    // Ignore storage errors
  }
}

function isBrowserOfflineNow(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

function formatMessageTime(iso: string): string {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return iso;
  }
}

function sumUnread(list: MessageThreadItem[]): number {
  return list.reduce((sum, th) => sum + (th.unread_count || 0), 0);
}

export function PrivateMessagesModal({
  open,
  onClose,
  currentUserId,
  friends,
  initialUsername,
  isOffline,
  latestWsEvent,
  onUnreadCountChange,
}: PrivateMessagesModalProps) {
  const { t } = useLanguage();

  const [threads, setThreads] = useState<MessageThreadItem[]>([]);
  const [activeUsername, setActiveUsername] = useState<string | null>(
    initialUsername
  );
  const [messages, setMessages] = useState<UiDirectMessage[]>([]);
  const [queuedCount, setQueuedCount] = useState<number>(0);
  const [flushingQueue, setFlushingQueue] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const [draft, setDraft] = useState("");
  const [loadingThreads, setLoadingThreads] = useState(false);
  const [loadingHistory, setLoadingHistory] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [sending, setSending] = useState(false);
  const [errMsg, setErrMsg] = useState("");

  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const threadsRef = useRef<MessageThreadItem[]>([]);
  const activeUsernameRef = useRef<string | null>(activeUsername);
  const flushingRef = useRef(false);
  const onUnreadChangeRef = useRef(onUnreadCountChange);

  useEffect(() => {
    onUnreadChangeRef.current = onUnreadCountChange;
  }, [onUnreadCountChange]);

  useEffect(() => {
    activeUsernameRef.current = activeUsername;
  }, [activeUsername]);

  const commitThreads = useCallback(
    (next: MessageThreadItem[], explicitTotal?: number) => {
      threadsRef.current = next;
      setThreads(next);
      writeThreadsCache(next);
      onUnreadChangeRef.current(
        typeof explicitTotal === "number" ? explicitTotal : sumUnread(next)
      );
    },
    []
  );

  const upsertThreadPreview = useCallback(
    (
      partnerUsername: string,
      body: string,
      senderId: number | null,
      createdAt: string,
      options?: {
        incrementUnread?: boolean;
        resetUnread?: boolean;
        fallbackId?: number;
      }
    ) => {
      const lowerPartner = partnerUsername.toLowerCase();
      const baseThreads = threadsRef.current;
      let matched = false;

      const nextThreads = baseThreads.map((th) => {
        if (th.friend.username.toLowerCase() !== lowerPartner) {
          return th;
        }
        matched = true;
        let nextUnread = th.unread_count || 0;
        if (options?.resetUnread) {
          nextUnread = 0;
        } else if (options?.incrementUnread) {
          nextUnread += 1;
        }
        return {
          ...th,
          last_message: body,
          last_message_sender_id: senderId,
          last_message_at: createdAt,
          unread_count: nextUnread,
        };
      });

      if (!matched && partnerUsername) {
        const fr = friends.find(
          (f) => f.username.toLowerCase() === lowerPartner
        );
        nextThreads.push({
          friend: {
            id: fr?.id || options?.fallbackId || 0,
            username: partnerUsername,
            full_name: fr?.full_name || partnerUsername,
            city: fr?.city || "",
            avatar_url: fr?.avatar_url || "",
          },
          last_message: body,
          last_message_sender_id: senderId,
          last_message_at: createdAt,
          unread_count: options?.incrementUnread ? 1 : 0,
        });
      }

      nextThreads.sort((a, b) =>
        (b.last_message_at || "").localeCompare(a.last_message_at || "")
      );
      commitThreads(nextThreads);
    },
    [friends, commitThreads]
  );

  const buildFallbackThreads = useCallback((): MessageThreadItem[] => {
    const cached = readThreadsCache();
    const byUsername = new Map<string, MessageThreadItem>();

    for (const th of cached) {
      if (th.friend?.username) {
        byUsername.set(th.friend.username.toLowerCase(), th);
      }
    }

    for (const fr of friends) {
      if (!fr.username) continue;
      const key = fr.username.toLowerCase();
      if (!byUsername.has(key)) {
        byUsername.set(key, {
          friend: {
            id: fr.id,
            username: fr.username,
            full_name: fr.full_name || fr.username,
            city: fr.city || "",
            avatar_url: fr.avatar_url || "",
          },
          last_message: "",
          last_message_sender_id: null,
          last_message_at: null,
          unread_count: 0,
        });
      }
    }

    const queue = readOutboxQueue();
    for (const q of queue) {
      const key = q.recipient_username.toLowerCase();
      const existing = byUsername.get(key);
      if (existing) {
        if (!existing.last_message_at || q.created_at >= existing.last_message_at) {
          byUsername.set(key, {
            ...existing,
            last_message: q.body,
            last_message_sender_id: q.sender_id,
            last_message_at: q.created_at,
          });
        }
      } else {
        const fr = friends.find((f) => f.username.toLowerCase() === key);
        byUsername.set(key, {
          friend: {
            id: fr?.id || 0,
            username: q.recipient_username,
            full_name: fr?.full_name || q.recipient_username,
            city: fr?.city || "",
            avatar_url: fr?.avatar_url || "",
          },
          last_message: q.body,
          last_message_sender_id: q.sender_id,
          last_message_at: q.created_at,
          unread_count: 0,
        });
      }
    }

    return Array.from(byUsername.values()).sort((a, b) =>
      (b.last_message_at || "").localeCompare(a.last_message_at || "")
    );
  }, [friends]);

  const mergeQueuedIntoConversation = useCallback(
    (username: string, baseList: UiDirectMessage[]): UiDirectMessage[] => {
      const queue = readOutboxQueue().filter(
        (q) => q.recipient_username.toLowerCase() === username.toLowerCase()
      );
      if (queue.length === 0) return baseList;

      const existingClientIds = new Set(
        baseList.map((m) => m._clientId).filter(Boolean)
      );
      const queuedItems: UiDirectMessage[] = queue
        .filter((q) => !existingClientIds.has(q.client_id))
        .map((q, idx) => ({
          id: -1000000 - idx,
          sender_id: q.sender_id,
          recipient_id: 0,
          body: q.body,
          is_read: false,
          created_at: q.created_at,
          _clientId: q.client_id,
          _queued: true,
        }));

      return [...baseList, ...queuedItems];
    },
    []
  );

  const flushOutboxQueue = useCallback(async () => {
    if (flushingRef.current || isOffline || isBrowserOfflineNow()) return;
    const queue = readOutboxQueue();
    setQueuedCount(queue.length);
    if (queue.length === 0) return;

    flushingRef.current = true;
    setFlushingQueue(true);

    try {
      const remaining: QueuedDirectMessage[] = [];
      for (let i = 0; i < queue.length; i += 1) {
        const item = queue[i];
        if (isOffline || isBrowserOfflineNow()) {
          remaining.push(...queue.slice(i));
          break;
        }
        try {
          const res = await messagesApi.send(item.recipient_username, item.body);
          const saved: UiDirectMessage = {
            ...res.message,
            _clientId: item.client_id,
            _queued: false,
            _pending: false,
          };

          const convKey = item.recipient_username.toLowerCase();
          const currentCached = readConversationCache(item.recipient_username);
          const replacedCached = currentCached.map((m) =>
            m._clientId === item.client_id ||
            (m._queued && m.body === item.body && m.sender_id === item.sender_id)
              ? saved
              : m
          );
          const finalCached = replacedCached.some((m) => m.id === saved.id)
            ? replacedCached
            : [...replacedCached, saved];
          writeConversationCache(item.recipient_username, finalCached);

          if (
            activeUsernameRef.current &&
            activeUsernameRef.current.toLowerCase() === convKey
          ) {
            setMessages((prev) => {
              const mapped = prev.map((m) =>
                m._clientId === item.client_id ||
                (m._queued &&
                  m.body === item.body &&
                  m.sender_id === item.sender_id)
                  ? saved
                  : m
              );
              return mapped.some((m) => m.id === saved.id)
                ? mapped
                : [...mapped, saved];
            });
          }

          upsertThreadPreview(
            item.recipient_username,
            saved.body,
            saved.sender_id,
            saved.created_at,
            { fallbackId: saved.recipient_id }
          );
        } catch (err) {
          if (isWebNetworkError(err) || isBrowserOfflineNow()) {
            remaining.push(...queue.slice(i));
            break;
          }
          // Non-network error (e.g., 403/404): drop invalid item rather than looping forever
        }
      }

      writeOutboxQueue(remaining);
      setQueuedCount(remaining.length);
    } finally {
      flushingRef.current = false;
      setFlushingQueue(false);
    }
  }, [isOffline, upsertThreadPreview]);

  useEffect(() => {
    setQueuedCount(readOutboxQueue().length);
  }, [open]);

  useEffect(() => {
    if (!isOffline) {
      flushOutboxQueue();
    }
  }, [isOffline, flushOutboxQueue]);

  useEffect(() => {
    function handleOnline() {
      flushOutboxQueue();
    }
    window.addEventListener("online", handleOnline);
    return () => window.removeEventListener("online", handleOnline);
  }, [flushOutboxQueue]);

  useEffect(() => {
    if (initialUsername) {
      setActiveUsername(initialUsername);
    }
  }, [initialUsername]);

  // Load thread list when modal opens
  useEffect(() => {
    if (!open) return;
    setErrMsg("");

    const fallback = buildFallbackThreads();
    if (fallback.length > 0) {
      threadsRef.current = fallback;
      setThreads(fallback);
      setActiveUsername((prev) => prev || fallback[0].friend.username);
    }

    if (isOffline || isBrowserOfflineNow()) return;

    let cancelled = false;
    setLoadingThreads(true);

    messagesApi
      .threads()
      .then((res) => {
        if (cancelled) return;
        const list = res.threads || [];
        commitThreads(list, res.total_unread);
        setActiveUsername((prev) => prev || (list[0]?.friend.username ?? null));
      })
      .catch(() => {
        // Keep cached/friend list threads on failure
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingThreads(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [open, isOffline, buildFallbackThreads, commitThreads]);

  // Load selected conversation history + merge any queued offline messages
  useEffect(() => {
    if (!open || !activeUsername) return;
    setErrMsg("");

    const cachedMsgs = mergeQueuedIntoConversation(
      activeUsername,
      readConversationCache(activeUsername)
    );
    setMessages(cachedMsgs);
    setHasMore(false);

    if (isOffline || isBrowserOfflineNow()) return;

    let cancelled = false;
    setLoadingHistory(true);

    const targetUser = activeUsername;
    messagesApi
      .history(targetUser, 30)
      .then((res) => {
        if (cancelled) return;
        const serverList = res.messages || [];
        const merged = mergeQueuedIntoConversation(targetUser, serverList);
        setMessages(merged);
        setHasMore(Boolean(res.has_more));
        writeConversationCache(targetUser, serverList);

        const currentThreads = threadsRef.current;
        if (currentThreads.length > 0) {
          const next = currentThreads.map((th) =>
            th.friend.username.toLowerCase() === targetUser.toLowerCase()
              ? { ...th, unread_count: 0 }
              : th
          );
          commitThreads(next);
        }
      })
      .catch((err) => {
        if (!cancelled && !isWebNetworkError(err)) {
          setErrMsg(
            err instanceof Error ? err.message : "Could not load conversation"
          );
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoadingHistory(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [open, activeUsername, isOffline, commitThreads, mergeQueuedIntoConversation]);

  useEffect(() => {
    if (!open) return;
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [open, messages.length, activeUsername]);

  // Handle real-time WS DM events cleanly outside setState updaters
  useEffect(() => {
    if (!latestWsEvent || !currentUserId) return;
    const eventType = latestWsEvent.type;

    if (eventType === "dm_created") {
      const dm = latestWsEvent.message as DirectMessageItem | undefined;
      const senderId = Number(latestWsEvent.sender_id);
      const recipientId = Number(latestWsEvent.recipient_id);
      if (!dm || (senderId !== currentUserId && recipientId !== currentUserId)) {
        return;
      }

      const partnerUsername =
        senderId === currentUserId
          ? String(latestWsEvent.recipient_username || "")
          : String(latestWsEvent.sender_username || "");

      const isViewingThisThread =
        open &&
        Boolean(activeUsername) &&
        partnerUsername.toLowerCase() === activeUsername!.toLowerCase();

      if (partnerUsername) {
        if (isViewingThisThread) {
          setMessages((prev) => {
            const withoutTemp = prev.filter(
              (m) =>
                !(
                  (m._pending || m._queued) &&
                  m.body === dm.body &&
                  m.sender_id === dm.sender_id
                )
            );
            if (withoutTemp.some((m) => m.id === dm.id)) {
              writeConversationCache(partnerUsername, withoutTemp);
              return withoutTemp;
            }
            const next = [...withoutTemp, dm];
            writeConversationCache(partnerUsername, next);
            return next;
          });
          if (!isOffline && !isBrowserOfflineNow() && senderId !== currentUserId) {
            messagesApi.markRead({ username: partnerUsername }).catch(() => {});
          }
        } else {
          const existing = readConversationCache(partnerUsername).filter(
            (m) =>
              !(
                m._queued &&
                m.body === dm.body &&
                m.sender_id === dm.sender_id
              )
          );
          if (!existing.some((m) => m.id === dm.id)) {
            writeConversationCache(partnerUsername, [...existing, dm]);
          }
        }
      }

      upsertThreadPreview(
        partnerUsername,
        dm.body,
        dm.sender_id,
        dm.created_at,
        {
          resetUnread: senderId === currentUserId || isViewingThisThread,
          incrementUnread: senderId !== currentUserId && !isViewingThisThread,
          fallbackId: senderId === currentUserId ? recipientId : senderId,
        }
      );
    } else if (eventType === "dm_read") {
      const readerId = Number(latestWsEvent.reader_id);
      if (!readerId) return;
      setMessages((prev) => {
        const next = prev.map((m) =>
          m.sender_id === currentUserId && m.recipient_id === readerId
            ? { ...m, is_read: true }
            : m
        );
        if (activeUsername) {
          writeConversationCache(activeUsername, next);
        }
        return next;
      });
    }
  }, [
    latestWsEvent,
    currentUserId,
    activeUsername,
    open,
    isOffline,
    upsertThreadPreview,
  ]);

  function enqueueOfflineMessage(targetUser: string, text: string) {
    if (!currentUserId) return;
    const clientId = `q-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const nowIso = new Date().toISOString();

    const queueEntry: QueuedDirectMessage = {
      client_id: clientId,
      sender_id: currentUserId,
      recipient_username: targetUser,
      body: text,
      created_at: nowIso,
    };

    const updatedQueue = [...readOutboxQueue(), queueEntry];
    writeOutboxQueue(updatedQueue);
    setQueuedCount(updatedQueue.length);

    const queuedUiMsg: UiDirectMessage = {
      id: -Date.now(),
      sender_id: currentUserId,
      recipient_id: 0,
      body: text,
      is_read: false,
      created_at: nowIso,
      _clientId: clientId,
      _queued: true,
    };

    setMessages((prev) => {
      const next = [...prev, queuedUiMsg];
      writeConversationCache(targetUser, next);
      return next;
    });

    upsertThreadPreview(targetUser, text, currentUserId, nowIso);
  }

  async function handleLoadOlder() {
    if (
      !activeUsername ||
      messages.length === 0 ||
      loadingOlder ||
      isOffline ||
      isBrowserOfflineNow()
    ) {
      return;
    }
    const oldest = messages[0];
    if (!oldest || oldest.id <= 0) return;

    setLoadingOlder(true);
    try {
      const res = await messagesApi.history(activeUsername, 30, oldest.id);
      const olderList = res.messages || [];
      setHasMore(Boolean(res.has_more));
      if (olderList.length > 0) {
        setMessages((prev) => {
          const existingIds = new Set(prev.map((m) => m.id));
          const merged = [
            ...olderList.filter((m) => !existingIds.has(m.id)),
            ...prev,
          ];
          writeConversationCache(activeUsername, merged);
          return merged;
        });
      }
    } catch {
      // Ignore pagination errors
    } finally {
      setLoadingOlder(false);
    }
  }

  async function handleSendMessage(e: FormEvent) {
    e.preventDefault();
    const text = draft.trim();
    if (!text || !activeUsername || !currentUserId || sending) {
      return;
    }

    const targetUser = activeUsername;
    setDraft("");
    setErrMsg("");

    if (isOffline || isBrowserOfflineNow()) {
      enqueueOfflineMessage(targetUser, text);
      return;
    }

    const tempId = -Date.now();
    const optimistic: UiDirectMessage = {
      id: tempId,
      sender_id: currentUserId,
      recipient_id: 0,
      body: text,
      is_read: false,
      created_at: new Date().toISOString(),
      _pending: true,
    };

    setMessages((prev) => [...prev, optimistic]);
    setSending(true);

    try {
      const res = await messagesApi.send(targetUser, text);
      const saved: UiDirectMessage = res.message;

      setMessages((prev) => {
        const next = prev.map((m) => (m.id === tempId ? saved : m));
        writeConversationCache(targetUser, next);
        return next;
      });

      upsertThreadPreview(
        targetUser,
        saved.body,
        saved.sender_id,
        saved.created_at,
        { fallbackId: saved.recipient_id }
      );
    } catch (err) {
      setMessages((prev) => prev.filter((m) => m.id !== tempId));
      if (isWebNetworkError(err) || isBrowserOfflineNow()) {
        enqueueOfflineMessage(targetUser, text);
      } else {
        setDraft(text);
        setErrMsg(
          err instanceof Error ? err.message : "Could not send message"
        );
      }
    } finally {
      setSending(false);
    }
  }

  const activeThread = useMemo(
    () =>
      threads.find(
        (th) =>
          th.friend.username.toLowerCase() ===
          (activeUsername || "").toLowerCase()
      ),
    [threads, activeUsername]
  );

  if (!open) return null;

  return (
    <div
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(0, 0, 0, 0.54)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 16,
        zIndex: 80,
      }}
    >
      <div
        className="card"
        style={{
          width: "100%",
          maxWidth: 760,
          height: "min(560px, 86vh)",
          margin: 0,
          padding: 0,
          display: "grid",
          gridTemplateColumns: "240px minmax(0, 1fr)",
          overflow: "hidden",
        }}
      >
        <div
          style={{
            borderRight: "1px solid var(--border-color, rgba(128,128,128,0.2))",
            padding: 12,
            overflowY: "auto",
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              marginBottom: 10,
            }}
          >
            <strong style={{ fontSize: 15 }}>{t("Messages")}</strong>
            {(loadingThreads || flushingQueue) && (
              <span className="meta">...</span>
            )}
          </div>

          {queuedCount > 0 && (
            <div
              className="meta"
              style={{
                fontSize: 11.5,
                padding: "6px 8px",
                borderRadius: 8,
                background: "rgba(245, 158, 11, 0.14)",
                color: "#d97706",
                marginBottom: 8,
              }}
            >
              {flushingQueue
                ? t("Sending queued messages...")
                : `${queuedCount} ${t("queued for reconnect")}`}
            </div>
          )}

          {threads.length === 0 ? (
            <div className="meta" style={{ fontSize: 12.5 }}>
              {t("Connect with friends to start private messages.")}
            </div>
          ) : (
            threads.map((th) => {
              const selected =
                th.friend.username.toLowerCase() ===
                (activeUsername || "").toLowerCase();
              const label = th.friend.full_name || th.friend.username;
              const initials = label.slice(0, 2).toUpperCase();

              return (
                <button
                  key={th.friend.id}
                  type="button"
                  onClick={() => setActiveUsername(th.friend.username)}
                  style={{
                    width: "100%",
                    display: "flex",
                    alignItems: "center",
                    gap: 8,
                    padding: "8px 8px",
                    borderRadius: 10,
                    border: "none",
                    cursor: "pointer",
                    textAlign: "left",
                    color: "inherit",
                    background: selected
                      ? "rgba(99, 102, 241, 0.14)"
                      : "transparent",
                    marginBottom: 4,
                  }}
                >
                  {th.friend.avatar_url ? (
                    <img
                      src={th.friend.avatar_url}
                      alt={th.friend.username}
                      className="avatar-sm"
                    />
                  ) : (
                    <div className="avatar-fallback-sm">{initials}</div>
                  )}
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <div
                      style={{
                        fontSize: 13,
                        fontWeight: th.unread_count > 0 ? 700 : 600,
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                      }}
                    >
                      {label}
                    </div>
                    <div
                      className="meta"
                      style={{
                        fontSize: 11.5,
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                      }}
                    >
                      {th.last_message || `@${th.friend.username}`}
                    </div>
                  </div>
                  {th.unread_count > 0 && (
                    <span
                      className="btn-mini"
                      style={{ padding: "1px 7px", fontSize: 11 }}
                    >
                      {th.unread_count}
                    </span>
                  )}
                </button>
              );
            })
          )}
        </div>

        <div style={{ display: "flex", flexDirection: "column", minHeight: 0 }}>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              padding: "12px 16px",
              borderBottom:
                "1px solid var(--border-color, rgba(128,128,128,0.2))",
            }}
          >
            <div>
              <strong style={{ fontSize: 15 }}>
                {activeThread
                  ? activeThread.friend.full_name || activeThread.friend.username
                  : activeUsername || t("Select a friend")}
              </strong>
              {activeUsername && (
                <div className="meta" style={{ fontSize: 12 }}>
                  @{activeUsername}
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={onClose}
              className="btn-mini subtle"
            >
              {t("Close")}
            </button>
          </div>

          {errMsg && (
            <div className="alert-err" style={{ margin: "8px 14px 0" }}>
              {t(errMsg)}
            </div>
          )}

          <div
            style={{
              flex: 1,
              overflowY: "auto",
              padding: "14px 16px",
              display: "flex",
              flexDirection: "column",
              gap: 8,
            }}
          >
            {hasMore && !isOffline && (
              <div style={{ textAlign: "center", marginBottom: 4 }}>
                <button
                  type="button"
                  className="btn-mini subtle"
                  disabled={loadingOlder}
                  onClick={handleLoadOlder}
                >
                  {loadingOlder ? "..." : t("Load older messages")}
                </button>
              </div>
            )}

            {loadingHistory && messages.length === 0 ? (
              <span className="meta">{t("Loading conversation...")}</span>
            ) : messages.length === 0 ? (
              <span className="meta">
                {t("No messages yet. Send a private message to your friend.")}
              </span>
            ) : (
              messages.map((m) => {
                const mine = m.sender_id === currentUserId;
                return (
                  <div
                    key={m._clientId || m.id}
                    style={{
                      alignSelf: mine ? "flex-end" : "flex-start",
                      maxWidth: "75%",
                      padding: "8px 12px",
                      borderRadius: 14,
                      background: mine
                        ? "#6366f1"
                        : "rgba(128, 128, 128, 0.14)",
                      color: mine ? "#ffffff" : "inherit",
                      opacity: m._pending || m._queued ? 0.78 : 1,
                    }}
                  >
                    <div style={{ fontSize: 13.5, wordBreak: "break-word" }}>
                      {m.body}
                    </div>
                    <div
                      style={{
                        fontSize: 10.5,
                        opacity: 0.8,
                        marginTop: 3,
                        textAlign: "right",
                      }}
                    >
                      {formatMessageTime(m.created_at)}
                      {mine
                        ? m._queued
                          ? ` · ${t("Queued")}`
                          : m._pending
                          ? ` · ${t("Sending")}`
                          : m.is_read
                          ? ` · ${t("Read")}`
                          : ` · ${t("Sent")}`
                        : ""}
                    </div>
                  </div>
                );
              })
            )}
            <div ref={messagesEndRef} />
          </div>

          <form
            onSubmit={handleSendMessage}
            style={{
              display: "flex",
              gap: 8,
              padding: "10px 14px",
              borderTop:
                "1px solid var(--border-color, rgba(128,128,128,0.2))",
            }}
          >
            <input
              type="text"
              className="comment-input"
              placeholder={
                isOffline
                  ? t("Offline: message will queue and send on reconnect...")
                  : t("Write a private message...")
              }
              value={draft}
              disabled={!activeUsername || sending}
              onChange={(e) => setDraft(e.target.value)}
              maxLength={2000}
              style={{ flex: 1 }}
            />
            <button
              type="submit"
              className="btn-publish"
              disabled={!draft.trim() || !activeUsername || sending}
            >
              {sending ? "..." : isOffline ? t("Queue") : t("Send")}
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}