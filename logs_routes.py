from datetime import datetime, timezone
import json
from pathlib import Path
from typing import Any, Callable, Literal

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.responses import PlainTextResponse
from pydantic import BaseModel, Field

REDACTED_KEYS = {
    "token",
    "password",
    "authorization",
    "cookie",
    "set-cookie",
    "secret",
    "api_key",
    "apikey",
    "access_token",
    "refresh_token",
    "body",
}
ALLOWED_LEVELS = {"debug", "info", "warn", "error"}
ALLOWED_PLATFORMS = {"mobile", "web"}
ALLOWED_OUTCOMES = {"started", "succeeded", "failed", "crashed"}

LOG_DIR = Path(__file__).resolve().parent / "logs"
LOG_FILE = LOG_DIR / "client-events.jsonl"
MAX_LOG_ENTRIES = 200
MAX_LOG_BYTES = 5 * 1024 * 1024  # 5 MB


class LogErrorIn(BaseModel):
    name: str = "Error"
    message: str = ""
    stack: str | None = None
    status: int | None = None
    fatal: bool | None = None


class LogEntryIn(BaseModel):
    ts: str | None = None
    local_ts: str | None = None
    app: str | None = "circlefeed"
    platform: Literal["mobile", "web"] = "web"
    env: str | None = None
    release: str | None = None
    session_id: str | None = None
    trace_id: str | None = None
    user_id: int | str | None = None
    username: str | None = None
    route: str | None = None
    action: str | None = None
    intent: str | None = None
    outcome: Literal["started", "succeeded", "failed", "crashed"] | None = None
    level: Literal["debug", "info", "warn", "error"] = "info"
    event: str = Field(..., min_length=1, max_length=120)
    duration_ms: float | int | None = None
    error: LogErrorIn | None = None
    meta: dict[str, Any] | None = None


class LogBatchIn(BaseModel):
    entries: list[LogEntryIn] = Field(..., min_length=1, max_length=50)


def _sanitize_meta(meta: dict[str, Any] | None) -> dict[str, Any] | None:
    if not meta:
        return None
    cleaned: dict[str, Any] = {}
    for k, v in list(meta.items())[:30]:
        key = str(k)
        if key.strip().lower() in REDACTED_KEYS:
            cleaned[key] = "[REDACTED]"
        else:
            serialized = json.dumps(v, default=str)
            cleaned[key] = v if len(serialized) <= 2000 else serialized[:2000] + "…"
    return cleaned


def _rotate_if_needed() -> None:
    if LOG_FILE.exists() and LOG_FILE.stat().st_size >= MAX_LOG_BYTES:
        rotated = LOG_DIR / "client-events.jsonl.1"
        if rotated.exists():
            rotated.unlink()
        LOG_FILE.replace(rotated)


def _append_and_trim_jsonl(new_lines: list[str], max_entries: int = MAX_LOG_ENTRIES) -> None:
    existing_lines: list[str] = []
    if LOG_FILE.exists():
        existing_lines = [
            line for line in LOG_FILE.read_text(encoding="utf-8").splitlines() if line.strip()
        ]
    trimmed = (existing_lines + new_lines)[-max_entries:]
    LOG_FILE.write_text("\n".join(trimmed) + ("\n" if trimmed else ""), encoding="utf-8")


def _format_debug_line(item: dict[str, Any]) -> str:
    platform = item.get("platform", "web")
    level = str(item.get("level", "info")).upper()
    ts = item.get("local_ts") or item.get("ts") or "-"
    uid = item.get("user_id")
    uname = item.get("username")
    user_label = f"{uid}(@{uname})" if uid is not None and uname else (str(uid) if uid is not None else "anon")
    action = item.get("action") or item.get("event") or "-"
    outcome = item.get("outcome")
    event = item.get("event") or "-"
    route = item.get("route") or "-"
    sess = item.get("session_id") or "-"
    trace = item.get("trace_id")
    dur = item.get("duration_ms")
    err = item.get("error") if isinstance(item.get("error"), dict) else None
    meta = item.get("meta")

    parts = [
        f"[circlefeed:{platform}]",
        level,
        f"at={ts}",
        f"user={user_label}",
        f"action={action}",
    ]
    if outcome:
        parts.append(f"outcome={outcome}")
    parts.extend([f"event={event}", f"route={route}", f"sess={sess}"])
    if trace:
        parts.append(f"trace={trace}")
    if isinstance(dur, (int, float)):
        parts.append(f"dur={dur}ms")
    if err:
        status_part = f"({err['status']})" if err.get("status") is not None else ""
        parts.append(f"err={err.get('name', 'Error')}{status_part}:{err.get('message', '')}")

    line = " ".join(parts)
    if meta:
        line += f" {json.dumps(meta, default=str)}"
    if err and err.get("stack"):
        line += f"\n{err['stack']}"
    return line


def build_logs_router(
    get_current_user_fn: Callable,
    admin_usernames: set[str],
) -> APIRouter:
    router = APIRouter(prefix="/api/logs", tags=["logs"])

    def _require_admin(user: dict[str, Any] | None = Depends(get_current_user_fn)) -> dict[str, Any]:
        if not user:
            raise HTTPException(status_code=401, detail="Authentication required")
        username = str(user.get("username") or "").strip().lower()
        if not admin_usernames or username not in admin_usernames:
            raise HTTPException(status_code=403, detail="Admin access required")
        return user

    @router.post("", status_code=202)
    async def ingest_logs(
        payload: LogBatchIn,
        request: Request,
        user: dict[str, Any] | None = Depends(get_current_user_fn),
    ) -> dict[str, Any]:
        LOG_DIR.mkdir(parents=True, exist_ok=True)
        _rotate_if_needed()

        now_iso = datetime.now(timezone.utc).isoformat()
        auth_id = user.get("id") if isinstance(user, dict) else None
        auth_username = user.get("username") if isinstance(user, dict) else None
        header_session = request.headers.get("x-session-id")
        header_platform = (request.headers.get("x-client-platform") or "").strip().lower()
        ip = request.client.host if request.client else None

        lines: list[str] = []
        for entry in payload.entries:
            platform = (
                entry.platform
                if entry.platform in ALLOWED_PLATFORMS
                else (header_platform if header_platform in ALLOWED_PLATFORMS else "web")
            )
            resolved_user_id = entry.user_id if entry.user_id is not None else auth_id
            resolved_username = entry.username or auth_username
            err_dict = None
            if entry.error is not None:
                err_dict = {
                    "name": entry.error.name,
                    "message": entry.error.message[:2000],
                    **({"stack": entry.error.stack[:2500]} if entry.error.stack else {}),
                    **({"status": entry.error.status} if entry.error.status is not None else {}),
                    **({"fatal": True} if entry.error.fatal else {}),
                }

            record = {
                "ts": entry.ts or now_iso,
                "local_ts": entry.local_ts or entry.ts or now_iso,
                "app": entry.app or "circlefeed",
                "platform": platform,
                "env": entry.env or "development",
                **({"release": entry.release} if entry.release else {}),
                "session_id": entry.session_id or header_session or "-",
                **({"trace_id": entry.trace_id} if entry.trace_id else {}),
                "user_id": resolved_user_id,
                **({"username": resolved_username} if resolved_username else {}),
                **({"route": entry.route} if entry.route else {}),
                "action": entry.action or entry.event,
                **({"intent": entry.intent} if entry.intent else {}),
                **({"outcome": entry.outcome} if entry.outcome in ALLOWED_OUTCOMES else {}),
                "level": entry.level if entry.level in ALLOWED_LEVELS else "info",
                "event": entry.event,
                **({"duration_ms": entry.duration_ms} if entry.duration_ms is not None else {}),
                **({"error": err_dict} if err_dict else {}),
                "ip": ip,
                "meta": _sanitize_meta(entry.meta),
            }
            lines.append(json.dumps(record, default=str))

        _append_and_trim_jsonl(lines, MAX_LOG_ENTRIES)
        return {"accepted": len(lines)}

    @router.get("")
    async def read_logs(
        _: dict[str, Any] = Depends(_require_admin),
        limit: int = Query(default=200, ge=1, le=500),
        level: str | None = Query(default=None),
        platform: str | None = Query(default=None),
        user_id: str | None = Query(default=None),
        fmt: Literal["json", "text"] = Query(default="text", alias="format"),
    ):
        if not LOG_FILE.exists():
            return PlainTextResponse("") if fmt == "text" else {"entries": []}

        raw_lines = LOG_FILE.read_text(encoding="utf-8").splitlines()
        entries: list[dict[str, Any]] = []
        for line in reversed(raw_lines):
            if not line.strip():
                continue
            try:
                item = json.loads(line)
            except json.JSONDecodeError:
                continue
            if level and item.get("level") != level:
                continue
            if platform and item.get("platform") != platform:
                continue
            if user_id is not None and str(item.get("user_id")) != str(user_id):
                continue
            entries.append(item)
            if len(entries) >= limit:
                break

        entries.reverse()
        if fmt == "text":
            formatted = "\n".join(_format_debug_line(e) for e in entries)
            return PlainTextResponse(formatted)
        return {"count": len(entries), "entries": entries}

    return router