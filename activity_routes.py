import asyncio
from collections import defaultdict, deque
from datetime import datetime, timezone
import json
import time
from typing import Any, Callable

import psycopg
from fastapi import APIRouter, HTTPException, Query, Request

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

_ACTION_LABELS = {
    "post.created": "Created a post",
    "post.updated": "Edited a post",
    "post.deleted": "Deleted a post",
    "post.reaction_toggled": "Reacted to a post",
    "post.like_toggled": "Liked a post",
    "comment.added": "Replied to a post",
    "comment.updated": "Edited a reply",
    "comment.deleted": "Deleted a reply",
}


class _ActivityRateLimiter:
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
                detail="Too many activity requests. Please slow down.",
            )
        bucket.append(now)


def _val(row: Any, key: str, idx: int = 0) -> Any:
    if row is None:
        return None
    if isinstance(row, dict):
        return row.get(key)
    try:
        return row[key]
    except (KeyError, TypeError, IndexError):
        try:
            return row[idx]
        except Exception:
            return None


def _to_utc_iso(dt: Any) -> str:
    if isinstance(dt, str):
        return dt
    if not isinstance(dt, datetime):
        return ""
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    else:
        dt = dt.astimezone(timezone.utc)
    return dt.isoformat()


def _parse_metadata(raw_meta: Any) -> dict[str, Any]:
    if isinstance(raw_meta, dict):
        return raw_meta
    if isinstance(raw_meta, str) and raw_meta.strip():
        try:
            parsed = json.loads(raw_meta)
            return parsed if isinstance(parsed, dict) else {}
        except Exception:
            return {}
    return {}


def _format_summary(action: str, metadata: dict[str, Any]) -> str:
    base = _ACTION_LABELS.get(
        action, action.replace(".", " ").replace("_", " ").capitalize()
    )
    meta = metadata or {}

    if action == "post.created":
        vis = meta.get("visibility")
        return f"{base} ({vis})" if vis else base
    if action in ("post.reaction_toggled", "post.like_toggled"):
        emoji = meta.get("reaction_type") or "❤️"
        removed = bool(meta.get("removed"))
        if removed:
            return f"Removed {emoji} reaction"
        return f"Reacted with {emoji}"
    return base


def _safe_scalar_count(conn, sql: str, params: tuple[Any, ...]) -> int:
    try:
        row = conn.execute(sql, params).fetchone()
        cnt = _val(row, "cnt", 0)
        return int(cnt) if cnt is not None else 0
    except Exception:
        conn.rollback()
        return 0


def build_activity_router(
    *,
    get_db_fn: Callable,
    get_current_user_fn: Callable,
) -> APIRouter:
    router = APIRouter(prefix="/api", tags=["activity"])
    limiter = _ActivityRateLimiter(max_requests=60, window_seconds=60)

    @router.get("/activity-logs")
    async def get_my_activity_logs(
        request: Request,
        limit: int = Query(default=25, ge=1, le=100),
        offset: int = Query(default=0, ge=0, le=10000),
    ):
        current_user = get_current_user_fn(request)
        if not current_user:
            raise HTTPException(status_code=401, detail="Authentication required")

        uid = _val(current_user, "id", 0)
        if not uid:
            raise HTTPException(status_code=401, detail="Authentication required")

        limiter.check(f"activity:{uid}")

        def _fetch_logs_sync() -> tuple[list[dict[str, Any]], int, int, int, int]:
            try:
                with get_db_fn() as conn:
                    total_posts = _safe_scalar_count(
                        conn,
                        "SELECT COUNT(*)::int AS cnt FROM posts WHERE author_id = %s",
                        (uid,),
                    )
                    total_comments = _safe_scalar_count(
                        conn,
                        "SELECT COUNT(*)::int AS cnt FROM post_comments WHERE author_id = %s",
                        (uid,),
                    )
                    total_reactions = _safe_scalar_count(
                        conn,
                        "SELECT COUNT(*)::int AS cnt FROM post_likes WHERE user_id = %s",
                        (uid,),
                    )
                    if total_reactions == 0:
                        total_reactions = _safe_scalar_count(
                            conn,
                            "SELECT COUNT(*)::int AS cnt FROM post_reactions WHERE user_id = %s",
                            (uid,),
                        )
                    total_count = _safe_scalar_count(
                        conn,
                        "SELECT COUNT(*)::int AS cnt FROM activity_logs WHERE user_id = %s",
                        (uid,),
                    )

                    rows = conn.execute(
                        """
                        SELECT id, action, entity_type, entity_id, metadata, created_at
                        FROM activity_logs
                        WHERE user_id = %s
                        ORDER BY created_at DESC, id DESC
                        LIMIT %s OFFSET %s
                        """,
                        (uid, limit, offset),
                    ).fetchall()
            except DB_CONN_ERRORS as exc:
                raise HTTPException(
                    status_code=503,
                    detail="Database temporarily unavailable",
                ) from exc

            items: list[dict[str, Any]] = []
            for r in rows:
                meta = _parse_metadata(_val(r, "metadata", 4))
                items.append(
                    {
                        "id": _val(r, "id", 0),
                        "action": _val(r, "action", 1) or "",
                        "entity_type": _val(r, "entity_type", 2) or "",
                        "entity_id": _val(r, "entity_id", 3),
                        "metadata": meta,
                        "summary": _format_summary(_val(r, "action", 1) or "", meta),
                        "created_at": _to_utc_iso(_val(r, "created_at", 5)),
                    }
                )
            return items, total_count, total_posts, total_comments, total_reactions

        logs, total_count, total_posts, total_comments, total_reactions = (
            await asyncio.to_thread(_fetch_logs_sync)
        )
        return {
            "logs": logs,
            "total_count": total_count,
            "total_posts": total_posts,
            "total_comments": total_comments,
            "total_reactions": total_reactions,
            "limit": limit,
            "offset": offset,
            "has_more": offset + len(logs) < total_count,
        }

    return router