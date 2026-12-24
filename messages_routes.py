from collections import defaultdict, deque
from datetime import datetime, timezone
import time
from typing import Callable

import psycopg
from fastapi import APIRouter, HTTPException, Query, Request
from pydantic import BaseModel, Field

try:
    from psycopg_pool import PoolTimeout
except ImportError:  # pragma: no cover
    PoolTimeout = Exception

DB_CONN_ERRORS = (
    psycopg.OperationalError,
    psycopg.InterfaceError,
    PoolTimeout,
    OSError,
)


class _RateLimiter:
    def __init__(self, max_requests: int, window_seconds: int):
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
                detail="Too many requests. Please slow down and try again.",
            )
        bucket.append(now)


class SendDirectMessageRequest(BaseModel):
    body: str = Field(..., min_length=1, max_length=2000)
    client_id: str | None = Field(default=None, max_length=128)


class MarkMessagesReadRequest(BaseModel):
    username: str | None = None
    all: bool = False


def ensure_direct_messages_client_id_column(get_db_fn: Callable) -> None:
    """Safely adds client_id column and lookup index if not already present."""
    try:
        with get_db_fn() as conn:
            conn.execute(
                """
                ALTER TABLE direct_messages
                ADD COLUMN IF NOT EXISTS client_id TEXT
                """
            )
            conn.execute(
                """
                CREATE INDEX IF NOT EXISTS idx_direct_messages_sender_recipient_client
                ON direct_messages (sender_id, recipient_id, client_id)
                """
            )
            conn.commit()
    except DB_CONN_ERRORS:
        pass


def _serialize_dm(row: dict) -> dict:
    created_at = row.get("created_at")
    created_iso = (
        created_at.isoformat()
        if hasattr(created_at, "isoformat")
        else str(created_at or datetime.now(timezone.utc).isoformat())
    )
    payload = {
        "id": row["id"],
        "sender_id": row["sender_id"],
        "recipient_id": row["recipient_id"],
        "body": row["body"],
        "is_read": bool(row.get("is_read", False)),
        "created_at": created_iso,
    }
    if row.get("client_id"):
        payload["client_id"] = row["client_id"]
    return payload


def _are_accepted_friends(conn, user_a_id: int, user_b_id: int) -> bool:
    if user_a_id == user_b_id:
        return False
    row = conn.execute(
        """
        SELECT 1
        FROM friend_requests
        WHERE status = 'accepted'
          AND (
            (sender_id = %s AND receiver_id = %s)
            OR (sender_id = %s AND receiver_id = %s)
          )
        LIMIT 1
        """,
        (user_a_id, user_b_id, user_b_id, user_a_id),
    ).fetchone()
    return row is not None


def build_messages_router(
    *,
    get_db_fn: Callable,
    get_current_user_fn: Callable,
    broadcast_fn: Callable | None = None,
) -> APIRouter:
    ensure_direct_messages_client_id_column(get_db_fn)
    router = APIRouter(prefix="/api/messages", tags=["messages"])
    send_limiter = _RateLimiter(max_requests=40, window_seconds=60)
    read_limiter = _RateLimiter(max_requests=60, window_seconds=60)

    async def _emit(payload: dict) -> None:
        if broadcast_fn is not None:
            await broadcast_fn(payload)

    @router.get("/threads")
    def list_message_threads(request: Request):
        current_user = get_current_user_fn(request)
        if not current_user:
            raise HTTPException(status_code=401, detail="Authentication required")

        uid = current_user["id"]
        try:
            with get_db_fn() as conn:
                friends = conn.execute(
                    """
                    SELECT DISTINCT
                        u.id,
                        u.username,
                        u.full_name,
                        u.city,
                        u.avatar_url
                    FROM friend_requests fr
                    JOIN users u ON u.id = CASE
                        WHEN fr.sender_id = %s THEN fr.receiver_id
                        ELSE fr.sender_id
                    END
                    WHERE fr.status = 'accepted'
                      AND (fr.sender_id = %s OR fr.receiver_id = %s)
                    ORDER BY u.username ASC
                    """,
                    (uid, uid, uid),
                ).fetchall()

                threads = []
                total_unread = 0

                for fr in friends:
                    fid = fr["id"]
                    last_dm = conn.execute(
                        """
                        SELECT id, client_id, sender_id, recipient_id, body, is_read, created_at
                        FROM direct_messages
                        WHERE (sender_id = %s AND recipient_id = %s)
                           OR (sender_id = %s AND recipient_id = %s)
                        ORDER BY id DESC
                        LIMIT 1
                        """,
                        (uid, fid, fid, uid),
                    ).fetchone()

                    unread_row = conn.execute(
                        """
                        SELECT COUNT(*) AS cnt
                        FROM direct_messages
                        WHERE sender_id = %s
                          AND recipient_id = %s
                          AND is_read = FALSE
                        """,
                        (fid, uid),
                    ).fetchone()
                    unread_count = int(unread_row["cnt"] or 0) if unread_row else 0
                    total_unread += unread_count

                    last_at = None
                    if last_dm and last_dm.get("created_at"):
                        ca = last_dm["created_at"]
                        last_at = ca.isoformat() if hasattr(ca, "isoformat") else str(ca)

                    threads.append(
                        {
                            "friend": {
                                "id": fid,
                                "username": fr["username"],
                                "full_name": fr.get("full_name") or fr["username"],
                                "city": fr.get("city") or "",
                                "avatar_url": fr.get("avatar_url") or "",
                            },
                            "last_message": last_dm["body"] if last_dm else "",
                            "last_message_sender_id": (
                                last_dm["sender_id"] if last_dm else None
                            ),
                            "last_message_at": last_at,
                            "unread_count": unread_count,
                        }
                    )
        except DB_CONN_ERRORS as exc:
            raise HTTPException(
                status_code=503,
                detail="Database temporarily unavailable (offline)",
            ) from exc

        threads.sort(key=lambda item: item["last_message_at"] or "", reverse=True)
        return {"threads": threads, "total_unread": total_unread}

    @router.post("/read")
    async def mark_messages_read(request: Request, payload: MarkMessagesReadRequest):
        current_user = get_current_user_fn(request)
        if not current_user:
            raise HTTPException(status_code=401, detail="Authentication required")

        uid = current_user["id"]
        read_limiter.check(f"dm_read:{uid}")

        try:
            with get_db_fn() as conn:
                if payload.all:
                    cur = conn.execute(
                        """
                        UPDATE direct_messages
                        SET is_read = TRUE
                        WHERE recipient_id = %s AND is_read = FALSE
                        """,
                        (uid,),
                    )
                    conn.commit()
                    return {"marked_read": cur.rowcount or 0}

                if not payload.username or not payload.username.strip():
                    raise HTTPException(
                        status_code=400, detail="username or all=true is required"
                    )

                partner = conn.execute(
                    "SELECT id, username FROM users WHERE username = %s",
                    (payload.username.strip(),),
                ).fetchone()
                if not partner:
                    raise HTTPException(status_code=404, detail="User not found")

                cur = conn.execute(
                    """
                    UPDATE direct_messages
                    SET is_read = TRUE
                    WHERE sender_id = %s
                      AND recipient_id = %s
                      AND is_read = FALSE
                    """,
                    (partner["id"], uid),
                )
                conn.commit()
                marked = cur.rowcount or 0
        except HTTPException:
            raise
        except DB_CONN_ERRORS as exc:
            raise HTTPException(
                status_code=503,
                detail="Database temporarily unavailable (offline)",
            ) from exc

        if marked > 0:
            await _emit(
                {
                    "type": "dm_read",
                    "reader_id": uid,
                    "reader_username": current_user["username"],
                    "partner_id": partner["id"],
                    "partner_username": partner["username"],
                }
            )

        return {"marked_read": marked}

    @router.get("/{username}")
    def get_conversation_history(
        request: Request,
        username: str,
        limit: int = Query(30, ge=1, le=100),
        before_id: int | None = Query(None),
    ):
        current_user = get_current_user_fn(request)
        if not current_user:
            raise HTTPException(status_code=401, detail="Authentication required")

        uid = current_user["id"]
        clean_username = username.strip()

        try:
            with get_db_fn() as conn:
                partner = conn.execute(
                    """
                    SELECT id, username, full_name, city, avatar_url
                    FROM users
                    WHERE username = %s
                    """,
                    (clean_username,),
                ).fetchone()
                if not partner:
                    raise HTTPException(status_code=404, detail="User not found")

                pid = partner["id"]
                if not _are_accepted_friends(conn, uid, pid):
                    raise HTTPException(
                        status_code=403,
                        detail="You can only message accepted friends.",
                    )

                if before_id is not None:
                    rows = conn.execute(
                        """
                        SELECT id, client_id, sender_id, recipient_id, body, is_read, created_at
                        FROM direct_messages
                        WHERE id < %s
                          AND (
                            (sender_id = %s AND recipient_id = %s)
                            OR (sender_id = %s AND recipient_id = %s)
                          )
                        ORDER BY id DESC
                        LIMIT %s
                        """,
                        (before_id, uid, pid, pid, uid, limit + 1),
                    ).fetchall()
                else:
                    rows = conn.execute(
                        """
                        SELECT id, client_id, sender_id, recipient_id, body, is_read, created_at
                        FROM direct_messages
                        WHERE (sender_id = %s AND recipient_id = %s)
                           OR (sender_id = %s AND recipient_id = %s)
                        ORDER BY id DESC
                        LIMIT %s
                        """,
                        (uid, pid, pid, uid, limit + 1),
                    ).fetchall()

                has_more = len(rows) > limit
                selected = list(reversed(rows[:limit]))

                unread_ids = [
                    r["id"]
                    for r in selected
                    if r["sender_id"] == pid
                    and r["recipient_id"] == uid
                    and not r["is_read"]
                ]
                if unread_ids:
                    conn.execute(
                        """
                        UPDATE direct_messages
                        SET is_read = TRUE
                        WHERE id = ANY(%s)
                        """,
                        (unread_ids,),
                    )
                    conn.commit()
        except HTTPException:
            raise
        except DB_CONN_ERRORS as exc:
            raise HTTPException(
                status_code=503,
                detail="Database temporarily unavailable (offline)",
            ) from exc

        return {
            "partner": {
                "id": pid,
                "username": partner["username"],
                "full_name": partner.get("full_name") or partner["username"],
                "city": partner.get("city") or "",
                "avatar_url": partner.get("avatar_url") or "",
            },
            "messages": [_serialize_dm(r) for r in selected],
            "has_more": has_more,
        }

    @router.post("/{username}")
    async def send_direct_message(
        request: Request,
        username: str,
        payload: SendDirectMessageRequest,
    ):
        current_user = get_current_user_fn(request)
        if not current_user:
            raise HTTPException(status_code=401, detail="Authentication required")

        body = payload.body.strip()
        if not body:
            raise HTTPException(status_code=400, detail="Message cannot be empty")

        client_id = (payload.client_id or "").strip() or None
        uid = current_user["id"]
        send_limiter.check(f"dm_send:{uid}")
        clean_username = username.strip()

        try:
            with get_db_fn() as conn:
                partner = conn.execute(
                    """
                    SELECT id, username, full_name, city, avatar_url
                    FROM users
                    WHERE username = %s
                    """,
                    (clean_username,),
                ).fetchone()
                if not partner:
                    raise HTTPException(status_code=404, detail="User not found")

                pid = partner["id"]
                if not _are_accepted_friends(conn, uid, pid):
                    raise HTTPException(
                        status_code=403,
                        detail="You can only message accepted friends.",
                    )

                if client_id:
                    existing = conn.execute(
                        """
                        SELECT id, client_id, sender_id, recipient_id, body, is_read, created_at
                        FROM direct_messages
                        WHERE sender_id = %s
                          AND recipient_id = %s
                          AND client_id = %s
                        LIMIT 1
                        """,
                        (uid, pid, client_id),
                    ).fetchone()
                    if existing:
                        return {"message": _serialize_dm(existing)}

                inserted = conn.execute(
                    """
                    INSERT INTO direct_messages (sender_id, recipient_id, body, client_id, is_read)
                    VALUES (%s, %s, %s, %s, FALSE)
                    RETURNING id, client_id, sender_id, recipient_id, body, is_read, created_at
                    """,
                    (uid, pid, body, client_id),
                ).fetchone()
                conn.commit()
        except HTTPException:
            raise
        except DB_CONN_ERRORS as exc:
            raise HTTPException(
                status_code=503,
                detail="Database temporarily unavailable (offline)",
            ) from exc

        serialized = _serialize_dm(inserted)
        await _emit(
            {
                "type": "dm_created",
                "sender_id": uid,
                "recipient_id": pid,
                "sender_username": current_user["username"],
                "recipient_username": partner["username"],
                "message": serialized,
            }
        )

        return {"message": serialized}

    return router