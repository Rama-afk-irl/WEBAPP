import base64
import hashlib
import hmac
import json
import os
import re
import time
import uuid
from typing import Callable

import bcrypt
import psycopg
from fastapi import Request
from starlette.requests import HTTPConnection
from db import get_db

try:
    from psycopg_pool import PoolTimeout
except ImportError:  # pragma: no cover
    PoolTimeout = Exception

DB_CONN_ERRORS = (
    psycopg.Error,
    PoolTimeout,
    OSError,
)

_DEV_SECRET_DEFAULTS = {
    "",
    "dev-secret-key-change-in-production",
    "dev-change-me-in-production",
}

AUTH_TOKEN_SECRET = os.getenv(
    "AUTH_TOKEN_SECRET",
    os.getenv("SESSION_SECRET_KEY", "dev-change-me-in-production"),
)
AUTH_TOKEN_TTL_SECONDS = 60 * 60 * 24 * 14  # 14 days


def validate_security_secrets() -> None:
    env = os.getenv("APP_ENV", "development").strip().lower()
    if env in {"prod", "production"}:
        session_secret = os.getenv("SESSION_SECRET_KEY", os.getenv("APP_SECRET_KEY", ""))
        if session_secret in _DEV_SECRET_DEFAULTS or AUTH_TOKEN_SECRET in _DEV_SECRET_DEFAULTS:
            raise RuntimeError(
                "SESSION_SECRET_KEY / APP_SECRET_KEY and AUTH_TOKEN_SECRET must be set in production."
            )


def hash_password(password: str) -> bytes:
    return bcrypt.hashpw(password.encode("utf-8"), bcrypt.gensalt(rounds=12))


def verify_password(password: str, password_hash: bytes | memoryview | str | None) -> bool:
    if not password_hash:
        return False
    if isinstance(password_hash, str):
        if password_hash.startswith("\\x"):
            raw_hash = bytes.fromhex(password_hash[2:])
        else:
            raw_hash = password_hash.encode("utf-8")
    else:
        raw_hash = bytes(password_hash)
    return bcrypt.checkpw(password.encode("utf-8"), raw_hash)


def sanitize_username(raw: str) -> str:
    cleaned = re.sub(r"[^A-Za-z0-9_-]", "_", raw.strip())
    return cleaned[:30] or "user"


def get_or_create_social_user(
    get_db_fn: Callable,
    provider: str,
    provider_user_id: str,
    suggested_username: str,
    email: str | None = None,
    full_name: str | None = None,
) -> str:
    with get_db_fn() as conn:
        existing = conn.execute(
            """
            SELECT username FROM users
            WHERE auth_provider = %s AND provider_user_id = %s
            """,
            (provider, provider_user_id),
        ).fetchone()
        if existing:
            return existing["username"]

        base_name = sanitize_username(suggested_username)
        candidate = base_name
        suffix = 1
        while conn.execute(
            "SELECT 1 FROM users WHERE username = %s", (candidate,)
        ).fetchone():
            candidate = f"{base_name[:24]}_{suffix}"
            suffix += 1

        conn.execute(
            """
            INSERT INTO users (
                username, email, password_hash, auth_provider, provider_user_id, full_name
            )
            VALUES (%s, %s, NULL, %s, %s, %s)
            """,
            (candidate, email or "", provider, provider_user_id, full_name or ""),
        )
        conn.commit()
        return candidate


def _extract_device_label(request: HTTPConnection, platform: str) -> str:
    custom = (request.headers.get("X-Device-Name") or "").strip()
    if custom:
        return custom[:100]
    ua = (request.headers.get("User-Agent") or "").strip()
    if platform == "mobile":
        return ua[:80] or "Mobile Device"
    if "Edg/" in ua:
        return "Microsoft Edge (Web)"
    if "Chrome/" in ua:
        return "Google Chrome (Web)"
    if "Firefox/" in ua:
        return "Firefox (Web)"
    if "Safari/" in ua and "Chrome/" not in ua:
        return "Safari (Web)"
    return ua[:80] or "Web Browser"


def create_user_session(
    conn,
    user_id: int,
    request: Request,
    platform: str = "web",
) -> str:
    session_id = uuid.uuid4().hex
    ua = (request.headers.get("User-Agent") or "")[:300]
    ip = request.client.host if request.client and request.client.host else ""
    label = _extract_device_label(request, platform)
    conn.execute(
        """
        INSERT INTO user_sessions (id, user_id, platform, device_label, user_agent, ip_address)
        VALUES (%s, %s, %s, %s, %s, %s)
        """,
        (session_id, user_id, platform, label, ua, ip),
    )
    return session_id


def is_session_active(conn, session_id: str | None, user_id: int) -> bool:
    if not session_id:
        return False
    row = conn.execute(
        """
        SELECT id FROM user_sessions
        WHERE id = %s AND user_id = %s AND revoked_at IS NULL
        """,
        (session_id, user_id),
    ).fetchone()
    if not row:
        return False
    conn.execute(
        "UPDATE user_sessions SET last_active_at = NOW() WHERE id = %s",
        (session_id,),
    )
    return True


def create_mobile_access_token(username: str, sid: str) -> str:
    payload = {
        "sub": username,
        "sid": sid,
        "exp": int(time.time()) + AUTH_TOKEN_TTL_SECONDS,
    }
    raw_payload = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    encoded_payload = base64.urlsafe_b64encode(raw_payload).decode("ascii").rstrip("=")
    sig = hmac.new(
        AUTH_TOKEN_SECRET.encode("utf-8"),
        encoded_payload.encode("ascii"),
        hashlib.sha256,
    ).hexdigest()
    return f"{encoded_payload}.{sig}"


def verify_mobile_access_token(token: str) -> tuple[str | None, str | None]:
    try:
        encoded_payload, sig = token.split(".", 1)
        expected_sig = hmac.new(
            AUTH_TOKEN_SECRET.encode("utf-8"),
            encoded_payload.encode("ascii"),
            hashlib.sha256,
        ).hexdigest()
        if not hmac.compare_digest(sig, expected_sig):
            return None, None

        padded = encoded_payload + "=" * (-len(encoded_payload) % 4)
        payload = json.loads(
            base64.urlsafe_b64decode(padded.encode("ascii")).decode("utf-8")
        )
        username = payload.get("sub")
        sid = payload.get("sid")
        exp = payload.get("exp")
        if not isinstance(username, str) or not username:
            return None, None
        if not isinstance(sid, str) or not sid:
            return None, None
        if not isinstance(exp, (int, float)) or time.time() > exp:
            return None, None
        return username, sid
    except Exception:
        return None, None


def get_current_user(
    request: HTTPConnection, get_db_fn: Callable | None = None
) -> dict | None:
    username: str | None = None
    sid: str | None = None
    is_bearer = False

    auth_header = request.headers.get("Authorization", "")
    if auth_header.startswith("Bearer "):
        token = auth_header.removeprefix("Bearer ").strip()
        username, sid = verify_mobile_access_token(token)
        is_bearer = True
    elif request.scope.get("type") == "websocket":
        query_token = (request.query_params.get("token") or "").strip()
        if query_token:
            username, sid = verify_mobile_access_token(query_token)
            is_bearer = True

    if not username and not is_bearer:
        session = request.scope.get("session")
        if isinstance(session, dict):
            username = session.get("user")
            sid = session.get("sid")

    if not username or not sid:
        return None

    db_getter = get_db_fn or get_db
    try:
        with db_getter() as conn:
            conn.prepare_threshold = None
            user = conn.execute(
                "SELECT * FROM users WHERE username = %s", (username,)
            ).fetchone()
            if not user:
                return None
            if not is_session_active(conn, sid, user["id"]):
                return None
            conn.commit()
            return user
    except DB_CONN_ERRORS:
        return None