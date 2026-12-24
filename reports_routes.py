from collections import defaultdict, deque
from datetime import datetime, timezone
import time
from typing import Callable, Literal

import psycopg
from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

TargetType = Literal["post", "comment", "message", "user"]
ReportReason = Literal[
    "spam", "harassment", "hate_speech", "nsfw", "misinformation", "other"
]
ReportStatus = Literal["open", "reviewing", "resolved", "dismissed"]


class _ReportRateLimiter:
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
                detail="Too many reports submitted. Please try again later.",
            )
        bucket.append(now)


class CreateReportPayload(BaseModel):
    target_type: TargetType
    target_id: str = Field(..., min_length=1, max_length=64)
    reason: ReportReason
    details: str = Field(default="", max_length=500)


class UpdateReportStatusPayload(BaseModel):
    status: ReportStatus


def _iso_utc(dt: datetime | None) -> str:
    if not dt:
        return datetime.now(timezone.utc).isoformat()
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    else:
        dt = dt.astimezone(timezone.utc)
    return dt.isoformat()


def build_reports_router(
    *,
    get_db_fn: Callable,
    get_current_user_fn: Callable,
    admin_usernames: set[str] | None = None,
) -> APIRouter:
    router = APIRouter(prefix="/api", tags=["reports"])
    limiter = _ReportRateLimiter(max_requests=15, window_seconds=300)
    allowed_admins = {u.strip().lower() for u in (admin_usernames or set()) if u.strip()}

    def _require_user(request: Request) -> dict:
        user = get_current_user_fn(request)
        if not user:
            raise HTTPException(status_code=401, detail="Authentication required")
        return user

    def _require_admin(user: dict) -> None:
        username = (user.get("username") or "").strip().lower()
        if not allowed_admins or username not in allowed_admins:
            raise HTTPException(status_code=403, detail="Moderator access required")

    @router.post("/reports", status_code=201)
    def create_report(request: Request, payload: CreateReportPayload):
        user = _require_user(request)
        uid = user["id"]
        limiter.check(f"report:{uid}")

        target_id = payload.target_id.strip()
        if payload.target_type == "user" and target_id == str(uid):
            raise HTTPException(
                status_code=400, detail="You cannot report your own account."
            )

        try:
            with get_db_fn() as conn:
                row = conn.execute(
                    """
                    INSERT INTO reports (reporter_id, target_type, target_id, reason, details)
                    VALUES (%s, %s, %s, %s, %s)
                    RETURNING id, reporter_id, target_type, target_id, reason, details, status, created_at
                    """,
                    (
                        uid,
                        payload.target_type,
                        target_id,
                        payload.reason,
                        payload.details.strip(),
                    ),
                ).fetchone()
                conn.commit()
        except psycopg.errors.UniqueViolation:
            raise HTTPException(
                status_code=409,
                detail="You have already reported this item.",
            )

        return {
            "ok": True,
            "report": {
                "id": row["id"],
                "target_type": row["target_type"],
                "target_id": row["target_id"],
                "reason": row["reason"],
                "details": row["details"],
                "status": row["status"],
                "created_at": _iso_utc(row["created_at"]),
            },
        }

    @router.get("/reports/mine")
    def list_my_reports(request: Request):
        user = _require_user(request)
        with get_db_fn() as conn:
            rows = conn.execute(
                """
                SELECT id, target_type, target_id, reason, status, created_at
                FROM reports
                WHERE reporter_id = %s
                ORDER BY created_at DESC, id DESC
                LIMIT 50
                """,
                (user["id"],),
            ).fetchall()

        return {
            "reports": [
                {
                    "id": r["id"],
                    "target_type": r["target_type"],
                    "target_id": r["target_id"],
                    "reason": r["reason"],
                    "status": r["status"],
                    "created_at": _iso_utc(r["created_at"]),
                }
                for r in rows
            ]
        }

    @router.get("/admin/reports")
    def list_admin_reports(request: Request, status: ReportStatus | None = None):
        user = _require_user(request)
        _require_admin(user)
        with get_db_fn() as conn:
            if status:
                rows = conn.execute(
                    """
                    SELECT r.id, r.reporter_id, u.username AS reporter_username,
                           r.target_type, r.target_id, r.reason, r.details, r.status, r.created_at
                    FROM reports r
                    JOIN users u ON u.id = r.reporter_id
                    WHERE r.status = %s
                    ORDER BY r.created_at DESC, r.id DESC
                    LIMIT 100
                    """,
                    (status,),
                ).fetchall()
            else:
                rows = conn.execute(
                    """
                    SELECT r.id, r.reporter_id, u.username AS reporter_username,
                           r.target_type, r.target_id, r.reason, r.details, r.status, r.created_at
                    FROM reports r
                    JOIN users u ON u.id = r.reporter_id
                    ORDER BY r.created_at DESC, r.id DESC
                    LIMIT 100
                    """,
                ).fetchall()

        return {
            "reports": [
                {
                    "id": r["id"],
                    "reporter_id": r["reporter_id"],
                    "reporter_username": r["reporter_username"],
                    "target_type": r["target_type"],
                    "target_id": r["target_id"],
                    "reason": r["reason"],
                    "details": r["details"],
                    "status": r["status"],
                    "created_at": _iso_utc(r["created_at"]),
                }
                for r in rows
            ]
        }

    @router.patch("/admin/reports/{report_id}")
    def update_report_status(
        request: Request, report_id: int, payload: UpdateReportStatusPayload
    ):
        user = _require_user(request)
        _require_admin(user)
        with get_db_fn() as conn:
            row = conn.execute(
                """
                UPDATE reports
                SET status = %s
                WHERE id = %s
                RETURNING id, status
                """,
                (payload.status, report_id),
            ).fetchone()
            conn.commit()
        if not row:
            raise HTTPException(status_code=404, detail="Report not found")
        return {"id": row["id"], "status": row["status"]}

    return router