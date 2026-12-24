from collections import defaultdict, deque
import time
from typing import Callable
from fastapi import APIRouter, HTTPException, Request


class _SessionRateLimiter:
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
                detail="Too many session actions. Please wait a minute.",
            )
        bucket.append(now)


def _resolve_current_sid(request: Request, user_id: int, get_db_fn: Callable) -> str | None:
    auth_header = request.headers.get("Authorization", "")
    if auth_header.startswith("Bearer "):
        from auth_helpers import verify_mobile_access_token

        _, sid = verify_mobile_access_token(auth_header.removeprefix("Bearer ").strip())
        return sid
    return request.session.get("sid")


def build_sessions_router(*, get_db_fn: Callable, get_current_user_fn: Callable) -> APIRouter:
    router = APIRouter(prefix="/api/auth/sessions", tags=["sessions"])
    limiter = _SessionRateLimiter(max_requests=20, window_seconds=60)

    @router.get("")
    def list_sessions(request: Request):
        user = get_current_user_fn(request)
        if not user:
            raise HTTPException(status_code=401, detail="Authentication required")

        current_sid = _resolve_current_sid(request, user["id"], get_db_fn)
        with get_db_fn() as conn:
            rows = conn.execute(
                """
                SELECT id, platform, device_label, ip_address, created_at, last_active_at
                FROM user_sessions
                WHERE user_id = %s AND revoked_at IS NULL
                ORDER BY last_active_at DESC
                """,
                (user["id"],),
            ).fetchall()

        return {
            "sessions": [
                {
                    "id": r["id"],
                    "platform": r["platform"],
                    "device_label": r["device_label"],
                    "ip_address": r["ip_address"],
                    "created_at": r["created_at"].isoformat(),
                    "last_active_at": r["last_active_at"].isoformat(),
                    "is_current": r["id"] == current_sid,
                }
                for r in rows
            ]
        }

    @router.post("/{session_id}/revoke")
    def revoke_session(request: Request, session_id: str):
        user = get_current_user_fn(request)
        if not user:
            raise HTTPException(status_code=401, detail="Authentication required")
        limiter.check(f"revoke:{user['id']}")

        current_sid = _resolve_current_sid(request, user["id"], get_db_fn)
        with get_db_fn() as conn:
            cur = conn.execute(
                """
                UPDATE user_sessions
                SET revoked_at = NOW()
                WHERE id = %s AND user_id = %s AND revoked_at IS NULL
                """,
                (session_id, user["id"]),
            )
            conn.commit()

        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Session not found")

        if session_id == current_sid:
            request.session.clear()

        return {
            "revoked": True,
            "session_id": session_id,
            "revoked_current": session_id == current_sid,
        }

    @router.post("/revoke-others")
    def revoke_other_sessions(request: Request):
        user = get_current_user_fn(request)
        if not user:
            raise HTTPException(status_code=401, detail="Authentication required")
        limiter.check(f"revoke_others:{user['id']}")

        current_sid = _resolve_current_sid(request, user["id"], get_db_fn)
        with get_db_fn() as conn:
            if current_sid:
                conn.execute(
                    """
                    UPDATE user_sessions
                    SET revoked_at = NOW()
                    WHERE user_id = %s AND id != %s AND revoked_at IS NULL
                    """,
                    (user["id"], current_sid),
                )
            else:
                conn.execute(
                    """
                    UPDATE user_sessions
                    SET revoked_at = NOW()
                    WHERE user_id = %s AND revoked_at IS NULL
                    """,
                    (user["id"],),
                )
            conn.commit()

        return {"revoked_others": True}

    return router