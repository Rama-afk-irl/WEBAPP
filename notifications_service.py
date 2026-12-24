from collections import defaultdict, deque
from datetime import datetime, timezone
import json
import time
from typing import Any, Awaitable, Callable

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel


class _NotifRateLimiter:
    def __init__(self, max_requests: int, window_seconds: int) -> None:
        self.max_requests = max_requests
        self.window_seconds = window_seconds
        self._buckets: dict[str, deque[float]] = defaultdict(deque)

    def check(self, key: str) -> None:
        now = time.monotonic()
        bucket = self._buckets[key]
        cutoff = now - self.window_seconds
        while bucket and bucket[0] <= cutoff:
            bucket.popleft()
        if len(bucket) >= self.max_requests:
            raise HTTPException(
                status_code=429,
                detail="Too many notification requests. Please slow down.",
            )
        bucket.append(now)


def _to_utc_iso(dt: Any) -> str:
    if isinstance(dt, datetime):
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        else:
            dt = dt.astimezone(timezone.utc)
        return dt.isoformat()
    if isinstance(dt, str) and dt:
        return dt
    return datetime.now(timezone.utc).isoformat()


def _parse_metadata(raw: Any) -> dict[str, Any]:
    if isinstance(raw, dict):
        return raw
    if isinstance(raw, str) and raw.strip():
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict):
                return parsed
        except Exception:
            pass
    return {}


def ensure_notifications_table(conn) -> None:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS notifications (
            id SERIAL PRIMARY KEY,
            recipient_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            actor_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            type TEXT NOT NULL,
            entity_type TEXT NOT NULL DEFAULT '',
            entity_id INTEGER NULL,
            body TEXT NOT NULL DEFAULT '',
            metadata_json TEXT NOT NULL DEFAULT '{}',
            is_read BOOLEAN NOT NULL DEFAULT FALSE,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        """
    )
    conn.execute(
        """
        CREATE INDEX IF NOT EXISTS idx_notifications_recipient_created
        ON notifications (recipient_id, created_at DESC, id DESC)
        """
    )


def create_notification_sync(
    conn,
    *,
    recipient_id: int,
    actor: dict[str, Any],
    notif_type: str,
    entity_type: str = "",
    entity_id: int | None = None,
    body: str = "",
    metadata: dict[str, Any] | None = None,
) -> dict[str, Any] | None:
    actor_id = actor.get("id")
    if not recipient_id or not actor_id or int(recipient_id) == int(actor_id):
        return None

    meta_str = json.dumps(metadata or {})

    row = conn.execute(
        """
        INSERT INTO notifications (
            recipient_id, actor_id, type, entity_type, entity_id, body, metadata_json, is_read
        )
        VALUES (%s, %s, %s, %s, %s, %s, %s, FALSE)
        RETURNING id, recipient_id, actor_id, type, entity_type, entity_id, body, metadata_json, is_read, created_at
        """,
        (
            int(recipient_id),
            int(actor_id),
            notif_type,
            entity_type,
            entity_id,
            body or "",
            meta_str,
        ),
    ).fetchone()

    if not row:
        return None

    return {
        "id": row["id"],
        "recipient_id": row["recipient_id"],
        "type": row["type"],
        "entity_type": row["entity_type"] or "",
        "entity_id": row["entity_id"],
        "body": row["body"] or "",
        "metadata": _parse_metadata(row["metadata_json"]),
        "is_read": bool(row["is_read"]),
        "created_at": _to_utc_iso(row["created_at"]),
        "actor": {
            "id": int(actor_id),
            "username": actor.get("username") or "",
            "full_name": actor.get("full_name") or "",
            "avatar_url": actor.get("avatar_url") or "",
        },
    }


async def emit_notification(
    broadcast_fn: Callable[[dict[str, Any]], Awaitable[None]] | None,
    notif: dict[str, Any] | None,
) -> None:
    if broadcast_fn is None or not notif:
        return
    await broadcast_fn(
        {
            "type": "notification_created",
            "recipient_id": notif["recipient_id"],
            "notification": notif,
        }
    )


class MarkReadPayload(BaseModel):
    ids: list[int] | None = None
    all: bool = False


def build_notifications_router(
    *,
    get_db_fn: Callable,
    get_current_user_fn: Callable,
) -> APIRouter:
    router = APIRouter(prefix="/api", tags=["notifications"])
    read_limiter = _NotifRateLimiter(max_requests=60, window_seconds=60)
    table_ready = False

    def _ensure_once(conn) -> None:
        nonlocal table_ready
        if not table_ready:
            ensure_notifications_table(conn)
            table_ready = True

    def _require_user(request: Request) -> dict[str, Any]:
        user = get_current_user_fn(request)
        if not user:
            raise HTTPException(status_code=401, detail="Authentication required")
        return user

    @router.get("/notifications")
    def list_notifications(request: Request, limit: int = 30):
        current_user = _require_user(request)
        uid = current_user["id"]
        safe_limit = max(1, min(limit, 100))

        with get_db_fn() as conn:
            _ensure_once(conn)
            rows = conn.execute(
                """
                SELECT
                    n.id,
                    n.recipient_id,
                    n.actor_id,
                    n.type,
                    n.entity_type,
                    n.entity_id,
                    n.body,
                    n.metadata_json,
                    n.is_read,
                    n.created_at,
                    u.username AS actor_username,
                    u.full_name AS actor_full_name,
                    u.avatar_url AS actor_avatar_url
                FROM notifications n
                JOIN users u ON u.id = n.actor_id
                WHERE n.recipient_id = %s
                ORDER BY n.created_at DESC, n.id DESC
                LIMIT %s
                """,
                (uid, safe_limit),
            ).fetchall()

            unread_row = conn.execute(
                """
                SELECT COUNT(*)::int AS cnt
                FROM notifications
                WHERE recipient_id = %s AND is_read = FALSE
                """,
                (uid,),
            ).fetchone()

        items = [
            {
                "id": r["id"],
                "recipient_id": r["recipient_id"],
                "type": r["type"],
                "entity_type": r["entity_type"] or "",
                "entity_id": r["entity_id"],
                "body": r["body"] or "",
                "metadata": _parse_metadata(r["metadata_json"]),
                "is_read": bool(r["is_read"]),
                "created_at": _to_utc_iso(r["created_at"]),
                "actor": {
                    "id": r["actor_id"],
                    "username": r["actor_username"] or "",
                    "full_name": r["actor_full_name"] or "",
                    "avatar_url": r["actor_avatar_url"] or "",
                },
            }
            for r in rows
        ]

        return {
            "notifications": items,
            "unread_count": unread_row["cnt"] if unread_row else 0,
        }

    @router.post("/notifications/read")
    def mark_notifications_read(request: Request, payload: MarkReadPayload):
        current_user = _require_user(request)
        uid = current_user["id"]
        read_limiter.check(f"notif_read:{uid}")

        with get_db_fn() as conn:
            _ensure_once(conn)
            if payload.all:
                conn.execute(
                    """
                    UPDATE notifications
                    SET is_read = TRUE
                    WHERE recipient_id = %s AND is_read = FALSE
                    """,
                    (uid,),
                )
            elif payload.ids:
                clean_ids = [int(i) for i in payload.ids if isinstance(i, int) and i > 0]
                if clean_ids:
                    conn.execute(
                        """
                        UPDATE notifications
                        SET is_read = TRUE
                        WHERE recipient_id = %s AND id = ANY(%s)
                        """,
                        (uid, clean_ids),
                    )

            unread_row = conn.execute(
                """
                SELECT COUNT(*)::int AS cnt
                FROM notifications
                WHERE recipient_id = %s AND is_read = FALSE
                """,
                (uid,),
            ).fetchone()
            conn.commit()

        return {"unread_count": unread_row["cnt"] if unread_row else 0}

    return router