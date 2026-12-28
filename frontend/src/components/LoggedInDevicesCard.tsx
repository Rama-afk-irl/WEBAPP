"use client";

import React, { useCallback, useEffect, useState } from "react";
import { API_BASE_URL, BACKEND_ORIGIN, clearAuthToken, withAuthHeaders } from "@/lib/api";
import { useLanguage } from "@/i18n/LanguageContext";

export interface DeviceSession {
  id: string;
  platform: string;
  device_label: string;
  ip_address: string;
  created_at: string;
  last_active_at: string;
  is_current: boolean;
}

interface LoggedInDevicesCardProps {
  apiBaseUrl?: string;
  onCurrentSessionRevoked?: () => void;
}

function formatWhen(iso: string): string {
  if (!iso) return "";
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return iso;
  return dt.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function formatDeviceLabel(session: DeviceSession): string {
  const raw = (session.device_label || "").trim();
  if (/^okhttp\//i.test(raw)) {
    return `Mobile App (${raw})`;
  }
  return raw || session.platform;
}

export default function LoggedInDevicesCard({
  apiBaseUrl = API_BASE_URL,
  onCurrentSessionRevoked,
}: LoggedInDevicesCardProps) {
  const { t } = useLanguage();
  const baseUrl = apiBaseUrl.replace(/\/+$/, "");

  const [sessions, setSessions] = useState<DeviceSession[]>([]);
  const [loading, setLoading] = useState(true);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [statusMsg, setStatusMsg] = useState("");

  const loadSessions = useCallback(async () => {
    setError("");
    try {
      const res = await fetch(`${baseUrl}/api/auth/sessions`, {
        method: "GET",
        credentials: "include",
        headers: withAuthHeaders({ Accept: "application/json" }),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(text || `Failed to load devices (${res.status})`);
      }
      const data = await res.json();
      setSessions(Array.isArray(data?.sessions) ? data.sessions : []);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load devices");
    } finally {
      setLoading(false);
    }
  }, [baseUrl]);

  useEffect(() => {
    loadSessions();
  }, [loadSessions]);

  async function handleRevoke(session: DeviceSession) {
    if (revokingId) return;
    setRevokingId(session.id);
    setError("");
    setStatusMsg("");

    try {
      const res = await fetch(
        `${baseUrl}/api/auth/sessions/${encodeURIComponent(session.id)}/revoke`,
        {
          method: "POST",
          credentials: "include",
          headers: withAuthHeaders({ Accept: "application/json" }),
        }
      );
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(text || `Failed to remove device (${res.status})`);
      }
      const data = await res.json();

      if (data?.revoked_current || session.is_current) {
        clearAuthToken();
        if (onCurrentSessionRevoked) {
          onCurrentSessionRevoked();
        } else {
          window.location.href = `${BACKEND_ORIGIN}/`;
        }
        return;
      }

      setSessions((prev) => prev.filter((s) => s.id !== session.id));
      setStatusMsg(
        `Signed out of ${formatDeviceLabel(session)}.`
      );
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Could not remove device session"
      );
    } finally {
      setRevokingId(null);
    }
  }

  async function handleRevokeOthers() {
    if (revokingId) return;
    setRevokingId("others");
    setError("");
    setStatusMsg("");

    try {
      const res = await fetch(`${baseUrl}/api/auth/sessions/revoke-others`, {
        method: "POST",
        credentials: "include",
        headers: withAuthHeaders({ Accept: "application/json" }),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        throw new Error(
          text || `Failed to log out other devices (${res.status})`
        );
      }
      await loadSessions();
      setStatusMsg("Signed out of all other devices.");
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : "Could not sign out of other devices"
      );
    } finally {
      setRevokingId(null);
    }
  }

  return (
    <section className="card">
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          marginBottom: 6,
          flexWrap: "wrap",
        }}
      >
        <h2 style={{ margin: 0, fontSize: 17 }}>
          {t("Logged-In Devices")} ({sessions.length})
        </h2>

        {sessions.length > 1 && (
          <button
            type="button"
            onClick={handleRevokeOthers}
            disabled={revokingId !== null}
            className="btn-mini subtle"
            style={{ cursor: "pointer" }}
          >
            {revokingId === "others" ? "..." : t("Log out others")}
          </button>
        )}
      </div>

      <p className="meta" style={{ margin: "0 0 14px" }}>
        {t("Remove any device session to sign that device out of your account.")}
      </p>

      {error ? (
        <div className="alert-err" style={{ marginBottom: 12 }}>
          {error}
        </div>
      ) : null}

      {statusMsg ? (
        <div
          style={{
            marginBottom: 12,
            padding: "8px 12px",
            borderRadius: 10,
            fontSize: 13,
            fontWeight: 600,
            background: "rgba(16, 185, 129, 0.12)",
            color: "#059669",
          }}
        >
          {statusMsg}
        </div>
      ) : null}

      {loading ? (
        <div className="meta">{t("Loading active sessions...")}</div>
      ) : sessions.length === 0 ? (
        <div className="meta">{t("No active device sessions found.")}</div>
      ) : (
        <div>
          {sessions.map((s) => {
            const busy = revokingId === s.id;
            return (
              <div
                key={s.id}
                className="friend-row"
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 12,
                }}
              >
                <div style={{ minWidth: 0, flex: 1 }}>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 8,
                      flexWrap: "wrap",
                      fontSize: 14,
                      fontWeight: 600,
                    }}
                  >
                    <span>{formatDeviceLabel(s)}</span>
                    {s.is_current && (
                      <span
                        style={{
                          padding: "2px 9px",
                          borderRadius: 999,
                          fontSize: 11,
                          fontWeight: 700,
                          background: "rgba(24, 119, 242, 0.14)",
                          color: "var(--accent, #2563eb)",
                        }}
                      >
                        {t("This device")}
                      </span>
                    )}
                  </div>

                  <div className="meta" style={{ marginTop: 2 }}>
                    {s.platform.toUpperCase()}
                    {s.ip_address ? ` · ${s.ip_address}` : ""}
                    {s.last_active_at
                      ? ` · ${t("Active")} ${formatWhen(s.last_active_at)}`
                      : ""}
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => handleRevoke(s)}
                  disabled={revokingId !== null}
                  className={s.is_current ? "btn-mini subtle" : "btn-publish"}
                  style={{
                    flexShrink: 0,
                    cursor: "pointer",
                    padding: "6px 14px",
                    fontSize: 12.5,
                  }}
                >
                  {busy ? "..." : s.is_current ? t("Log out") : t("Remove")}
                </button>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}