from collections import defaultdict, deque
import os
import re
import time
from typing import Callable
from urllib.parse import quote, urlencode, urlparse

from fastapi import APIRouter, Form, Header, HTTPException, Request
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse
from fastapi.templating import Jinja2Templates
import httpx
import psycopg
from pydantic import BaseModel

from auth_helpers import (
    create_mobile_access_token,
    create_user_session,
    get_current_user,
    get_or_create_social_user,
    hash_password,
    verify_mobile_access_token,
    verify_password,
)

USERNAME_RE = re.compile(r"^[A-Za-z0-9_.-]{3,30}$")
_VERCEL_ORIGIN_RE = re.compile(r"^https://[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)*\.vercel\.app$")


class _WebLoginPayload(BaseModel):
    username: str
    password: str
    theme: str | None = None


class _WebRegisterPayload(BaseModel):
    username: str
    password: str
    full_name: str = ""
    theme: str | None = None


def _get_request_origin(request: Request) -> str:
    proto = (
        (request.headers.get("x-forwarded-proto") or request.url.scheme or "http")
        .split(",")[0]
        .strip()
        .lower()
    )
    host = (
        (request.headers.get("x-forwarded-host") or request.url.netloc or "")
        .split(",")[0]
        .strip()
    )
    return f"{proto}://{host}".rstrip("/") if host else ""


def _is_local_origin(url: str) -> bool:
    parsed = urlparse(url)
    return (parsed.hostname or "").lower() in {"localhost", "127.0.0.1"}


def _get_frontend_url(request: Request | None = None) -> str:
    configured = os.getenv("FRONTEND_URL", "").strip().rstrip("/")
    if not configured:
        return ""
    if request is not None:
        req_origin = _get_request_origin(request)
        if req_origin and not _is_local_origin(req_origin) and _is_local_origin(configured):
            return ""
    return configured


def _normalize_safe_frontend_origin(raw_url: str | None) -> str | None:
    if not raw_url:
        return None
    cleaned = raw_url.strip().rstrip("/")
    parsed = urlparse(cleaned)
    if parsed.scheme not in {"http", "https"} or not parsed.netloc:
        return None
    origin = f"{parsed.scheme.lower()}://{parsed.netloc}".rstrip("/")
    configured = os.getenv("FRONTEND_URL", "").strip().rstrip("/")
    raw_origins = os.getenv("FRONTEND_ORIGINS", "")
    allowed = {
        o.strip().rstrip("/")
        for o in [configured, *raw_origins.split(",")]
        if o and o.strip()
    }
    if origin in allowed or _VERCEL_ORIGIN_RE.match(origin):
        return origin
    return None


def _get_mobile_redirect_default() -> str:
    return (
        os.getenv("MOBILE_AUTH_REDIRECT_URI", "circlefeed://auth").strip()
        or "circlefeed://auth"
    )


def _is_safe_mobile_redirect(uri: str | None) -> bool:
    if not uri:
        return False
    cleaned = uri.strip()
    return cleaned.startswith(("circlefeed://", "exp://"))


def _append_query_param(base_uri: str, key: str, value: str) -> str:
    sep = "&" if "?" in base_uri else "?"
    return f"{base_uri}{sep}{key}={quote(value)}"


class _AuthRateLimiter:
    def __init__(self, max_requests: int, window_seconds: int):
        self.max_requests = max_requests
        self.window_seconds = window_seconds
        self._buckets: dict[str, deque[float]] = defaultdict(deque)

    def allow(self, key: str) -> bool:
        now = time.monotonic()
        bucket = self._buckets[key]
        cutoff = now - self.window_seconds
        while bucket and bucket[0] <= cutoff:
            bucket.popleft()
        if len(bucket) >= self.max_requests:
            return False
        bucket.append(now)
        return True


def _client_key(request: Request, prefix: str) -> str:
    xff = (request.headers.get("x-forwarded-for") or "").split(",")[0].strip()
    host = xff or (request.client.host if request.client and request.client.host else "unknown")
    return f"{prefix}:{host}"


def _is_https_request(request: Request) -> bool:
    proto = (request.headers.get("x-forwarded-proto") or request.url.scheme or "").lower()
    return proto == "https" or _get_frontend_url().lower().startswith("https://")


def _normalize_theme(value: str | None) -> str | None:
    if not value:
        return None
    cleaned = value.strip().lower()
    return cleaned if cleaned in ("light", "dark") else None


def _resolve_redirect_theme(request: Request, form_theme: str | None = None) -> str:
    return (
        _normalize_theme(form_theme)
        or _normalize_theme(request.session.pop("login_theme", None))
        or _normalize_theme(request.cookies.get("theme"))
        or _normalize_theme(request.query_params.get("theme"))
        or "light"
    )


def _apply_no_store(response):
    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, private"
    response.headers["Pragma"] = "no-cache"
    return response


def _build_frontend_redirect(
    request: Request,
    form_theme: str | None = None,
    *,
    username: str | None = None,
    sid: str | None = None,
) -> RedirectResponse:
    chosen_theme = _resolve_redirect_theme(request, form_theme)
    oauth_frontend = _normalize_safe_frontend_origin(
        request.session.pop("oauth_frontend_url", None)
    )
    frontend_url = oauth_frontend or _get_frontend_url(request)
    request_origin = _get_request_origin(request)

    # Send web users to the main feed page (Next.js FRONTEND_URL if configured, else /feed)
    if frontend_url and frontend_url != request_origin:
        resolved_user = username or request.session.get("user")
        resolved_sid = sid or request.session.get("sid")
        token_fragment = ""
        if isinstance(resolved_user, str) and resolved_user and isinstance(resolved_sid, str) and resolved_sid:
            web_token = create_mobile_access_token(resolved_user, resolved_sid)
            token_fragment = f"#cf_token={quote(web_token)}"
        target_url = f"{frontend_url}/?theme={chosen_theme}{token_fragment}"
    else:
        target_url = f"/feed?theme={chosen_theme}"

    response = RedirectResponse(url=target_url, status_code=303)
    same_site = "none" if _is_https_request(request) and frontend_url and frontend_url != request_origin else "lax"
    response.set_cookie(
        "theme",
        chosen_theme,
        path="/",
        max_age=31536000,
        samesite=same_site,
        secure=_is_https_request(request),
    )
    return _apply_no_store(response)


def build_auth_router(
    *,
    get_db_fn: Callable,
    templates: Jinja2Templates,
    google_client_id: str,
    google_client_secret: str,
    google_redirect_uri: str,
) -> APIRouter:
    router = APIRouter()
    login_limiter = _AuthRateLimiter(max_requests=15, window_seconds=60)
    register_limiter = _AuthRateLimiter(max_requests=8, window_seconds=60)

    def _start_web_session(request: Request, user_id: int, username: str) -> None:
        with get_db_fn() as conn:
            sid = create_user_session(conn, user_id, request, platform="web")
            conn.commit()
        request.session.clear()
        request.session["user"] = username
        request.session["sid"] = sid
        request.session["show_celebration_popup"] = True

    def render_login(
        request: Request,
        error: str | None = None,
        status_code: int = 200,
    ):
        google_enabled = bool(google_client_id and google_client_secret)
        resp = templates.TemplateResponse(
            request,
            "login.html",
            context={
                "google_enabled": google_enabled,
                "error": error,
            },
            status_code=status_code,
        )
        return _apply_no_store(resp)

    @router.get("/", response_class=HTMLResponse)
    def home(request: Request):
        is_tunneled = bool(
            request.headers.get("cf-connecting-ip")
            or request.headers.get("x-forwarded-host")
        )
        if not is_tunneled and request.url.hostname == "127.0.0.1":
            return RedirectResponse(url="http://localhost:8000/", status_code=307)

        current_user = get_current_user(request)
        if current_user:
            frontend_url = _get_frontend_url(request)
            request_origin = _get_request_origin(request)
            if frontend_url and frontend_url != request_origin:
                sid = request.session.get("sid")
                token_fragment = ""
                if isinstance(sid, str) and sid:
                    web_token = create_mobile_access_token(current_user["username"], sid)
                    token_fragment = f"#cf_token={quote(web_token)}"
                target = f"{frontend_url}/{token_fragment}"
            else:
                target = "/feed"
            return RedirectResponse(url=target, status_code=302)

        return render_login(request)

    @router.post("/api/auth/login")
    def api_auth_login(request: Request, payload: _WebLoginPayload):
        if not login_limiter.allow(_client_key(request, "login")):
            return _apply_no_store(
                JSONResponse(
                    {"detail": "Too many sign-in attempts. Please wait a minute and try again."},
                    status_code=429,
                )
            )

        clean_username = payload.username.strip()
        with get_db_fn() as conn:
            row = conn.execute(
                """
                SELECT id, username, full_name, avatar_url, password_hash FROM users
                WHERE username = %s AND auth_provider = 'local'
                """,
                (clean_username,),
            ).fetchone()

        if not row or not verify_password(payload.password, row["password_hash"]):
            return _apply_no_store(
                JSONResponse({"detail": "Invalid username or password."}, status_code=401)
            )

        with get_db_fn() as conn:
            sid = create_user_session(conn, row["id"], request, platform="web")
            conn.commit()

        request.session.clear()
        request.session["user"] = row["username"]
        request.session["sid"] = sid
        request.session["show_celebration_popup"] = True

        token = create_mobile_access_token(row["username"], sid)
        return _apply_no_store(
            JSONResponse(
                {
                    "ok": True,
                    "access_token": token,
                    "user": {
                        "id": row["id"],
                        "username": row["username"],
                        "full_name": row["full_name"] or "",
                        "avatar_url": row["avatar_url"] or "",
                    },
                }
            )
        )

    @router.post("/api/auth/register")
    def api_auth_register(request: Request, payload: _WebRegisterPayload):
        if not register_limiter.allow(_client_key(request, "register")):
            return _apply_no_store(
                JSONResponse(
                    {"detail": "Too many registration attempts. Please try again in a minute."},
                    status_code=429,
                )
            )

        clean_username = payload.username.strip()
        clean_full_name = payload.full_name.strip()

        if not USERNAME_RE.match(clean_username):
            return _apply_no_store(
                JSONResponse(
                    {"detail": "Username must be 3–30 characters (letters, numbers, _, ., -)."},
                    status_code=400,
                )
            )

        if len(payload.password) < 6:
            return _apply_no_store(
                JSONResponse(
                    {"detail": "Password must be at least 6 characters."},
                    status_code=400,
                )
            )

        password_hash = hash_password(payload.password)
        try:
            with get_db_fn() as conn:
                existing = conn.execute(
                    "SELECT id FROM users WHERE username = %s",
                    (clean_username,),
                ).fetchone()
                if existing:
                    return _apply_no_store(
                        JSONResponse({"detail": "Username is already taken."}, status_code=409)
                    )

                row = conn.execute(
                    """
                    INSERT INTO users (username, full_name, password_hash, auth_provider)
                    VALUES (%s, %s, %s, 'local')
                    RETURNING id, username, full_name, avatar_url
                    """,
                    (clean_username, clean_full_name, password_hash),
                ).fetchone()
                sid = create_user_session(conn, row["id"], request, platform="web")
                conn.commit()
        except psycopg.Error:
            return _apply_no_store(
                JSONResponse({"detail": "Could not create account right now."}, status_code=500)
            )

        request.session.clear()
        request.session["user"] = row["username"]
        request.session["sid"] = sid
        request.session["show_celebration_popup"] = True

        token = create_mobile_access_token(row["username"], sid)
        return _apply_no_store(
            JSONResponse(
                {
                    "ok": True,
                    "access_token": token,
                    "user": {
                        "id": row["id"],
                        "username": row["username"],
                        "full_name": row["full_name"] or "",
                        "avatar_url": row["avatar_url"] or "",
                    },
                },
                status_code=201,
            )
        )

    @router.get("/api/auth/providers")
    def api_auth_providers():
        return {
            "local": True,
            "google": bool(google_client_id and google_client_secret),
        }

    @router.post("/api/auth/logout")
    def api_auth_logout(request: Request):
        sid = request.session.get("sid")
        auth_header = request.headers.get("Authorization", "")
        if auth_header.startswith("Bearer "):
            _, bearer_sid = verify_mobile_access_token(
                auth_header.removeprefix("Bearer ").strip()
            )
            sid = bearer_sid or sid

        if sid:
            with get_db_fn() as conn:
                conn.execute(
                    """
                    UPDATE user_sessions
                    SET revoked_at = NOW()
                    WHERE id = %s AND revoked_at IS NULL
                    """,
                    (sid,),
                )
                conn.commit()
        request.session.clear()
        return _apply_no_store(JSONResponse({"ok": True}))

    @router.post("/login/local")
    def login_local(
        request: Request,
        username: str = Form(...),
        password: str = Form(...),
        theme: str | None = Form(default=None),
        x_client_platform: str | None = Header(default=None, alias="X-Client-Platform"),
    ):
        if not login_limiter.allow(_client_key(request, "login")):
            detail = "Too many sign-in attempts. Please wait a minute and try again."
            if x_client_platform == "mobile":
                return _apply_no_store(JSONResponse({"detail": detail}, status_code=429))
            return render_login(request, error=detail, status_code=429)

        clean_username = username.strip()
        with get_db_fn() as conn:
            row = conn.execute(
                """
                SELECT id, username, full_name, avatar_url, password_hash FROM users
                WHERE username = %s AND auth_provider = 'local'
                """,
                (clean_username,),
            ).fetchone()

        if not row or not verify_password(password, row["password_hash"]):
            detail = "Invalid username or password."
            if x_client_platform == "mobile":
                return _apply_no_store(JSONResponse({"detail": detail}, status_code=401))
            return render_login(request, error=detail, status_code=401)

        platform = "mobile" if x_client_platform == "mobile" else "web"
        with get_db_fn() as conn:
            sid = create_user_session(conn, row["id"], request, platform=platform)
            conn.commit()

        request.session.clear()
        request.session["user"] = row["username"]
        request.session["sid"] = sid
        request.session["show_celebration_popup"] = True

        if x_client_platform == "mobile":
            token = create_mobile_access_token(row["username"], sid)
            return _apply_no_store(
                JSONResponse(
                    {
                        "ok": True,
                        "access_token": token,
                        "user": {
                            "id": row["id"],
                            "username": row["username"],
                            "full_name": row["full_name"] or "",
                            "avatar_url": row["avatar_url"] or "",
                        },
                    }
                )
            )

        return _build_frontend_redirect(request, theme)

    @router.post("/register/local")
    def register_local(
        request: Request,
        username: str = Form(...),
        password: str = Form(...),
        full_name: str = Form(default=""),
        theme: str | None = Form(default=None),
        x_client_platform: str | None = Header(default=None, alias="X-Client-Platform"),
    ):
        if not register_limiter.allow(_client_key(request, "register")):
            detail = "Too many registration attempts. Please try again in a minute."
            if x_client_platform == "mobile":
                return _apply_no_store(JSONResponse({"detail": detail}, status_code=429))
            return render_login(request, error=detail, status_code=429)

        clean_username = username.strip()
        clean_full_name = full_name.strip()

        if not USERNAME_RE.match(clean_username):
            detail = "Username must be 3–30 characters (letters, numbers, _, ., -)."
            return (
                _apply_no_store(JSONResponse({"detail": detail}, status_code=400))
                if x_client_platform == "mobile"
                else render_login(request, error=detail, status_code=400)
            )

        if len(password) < 6:
            detail = "Password must be at least 6 characters."
            return (
                _apply_no_store(JSONResponse({"detail": detail}, status_code=400))
                if x_client_platform == "mobile"
                else render_login(request, error=detail, status_code=400)
            )

        password_hash = hash_password(password)
        platform = "mobile" if x_client_platform == "mobile" else "web"

        try:
            with get_db_fn() as conn:
                existing = conn.execute(
                    "SELECT id FROM users WHERE username = %s",
                    (clean_username,),
                ).fetchone()
                if existing:
                    detail = "Username is already taken."
                    return (
                        _apply_no_store(JSONResponse({"detail": detail}, status_code=409))
                        if x_client_platform == "mobile"
                        else render_login(request, error=detail, status_code=409)
                    )

                row = conn.execute(
                    """
                    INSERT INTO users (username, full_name, password_hash, auth_provider)
                    VALUES (%s, %s, %s, 'local')
                    RETURNING id, username, full_name, avatar_url
                    """,
                    (clean_username, clean_full_name, password_hash),
                ).fetchone()
                sid = create_user_session(conn, row["id"], request, platform=platform)
                conn.commit()
        except psycopg.Error:
            detail = "Could not create account right now."
            return (
                _apply_no_store(JSONResponse({"detail": detail}, status_code=500))
                if x_client_platform == "mobile"
                else render_login(request, error=detail, status_code=500)
            )

        request.session.clear()
        request.session["user"] = row["username"]
        request.session["sid"] = sid
        request.session["show_celebration_popup"] = True

        if x_client_platform == "mobile":
            token = create_mobile_access_token(row["username"], sid)
            return _apply_no_store(
                JSONResponse(
                    {
                        "ok": True,
                        "access_token": token,
                        "user": {
                            "id": row["id"],
                            "username": row["username"],
                            "full_name": row["full_name"] or "",
                            "avatar_url": row["avatar_url"] or "",
                        },
                    },
                    status_code=201,
                )
            )

        return _build_frontend_redirect(request, theme)

    @router.get("/auth/google")
    def auth_google(
        request: Request,
        theme: str | None = None,
        platform: str | None = None,
        mobile_redirect_uri: str | None = None,
        redirect_to: str | None = None,
    ):
        if not (google_client_id and google_client_secret):
            raise HTTPException(status_code=400, detail="Google OAuth is not configured.")

        chosen_theme = (
            _normalize_theme(theme)
            or _normalize_theme(request.cookies.get("theme"))
        )
        if chosen_theme:
            request.session["login_theme"] = chosen_theme

        is_mobile = (platform or "").strip().lower() == "mobile"
        request.session["oauth_platform"] = "mobile" if is_mobile else "web"
        if is_mobile:
            target_uri = (
                mobile_redirect_uri.strip()
                if _is_safe_mobile_redirect(mobile_redirect_uri)
                else _get_mobile_redirect_default()
            )
            request.session["mobile_redirect_uri"] = target_uri
            request.session.pop("oauth_frontend_url", None)
        else:
            request.session.pop("mobile_redirect_uri", None)
            safe_frontend = _normalize_safe_frontend_origin(redirect_to)
            if safe_frontend:
                request.session["oauth_frontend_url"] = safe_frontend
            else:
                request.session.pop("oauth_frontend_url", None)

        state = os.urandom(16).hex()
        request.session["oauth_state"] = state

        params = {
            "client_id": google_client_id,
            "redirect_uri": google_redirect_uri,
            "response_type": "code",
            "scope": "openid email profile",
            "state": state,
            "prompt": "select_account",
        }
        google_auth_url = f"https://accounts.google.com/o/oauth2/v2/auth?{urlencode(params)}"
        return _apply_no_store(RedirectResponse(url=google_auth_url, status_code=302))

    @router.get("/auth/google/callback")
    async def auth_google_callback(
        request: Request,
        code: str | None = None,
        state: str | None = None,
        error: str | None = None,
    ):
        oauth_platform = request.session.pop("oauth_platform", "web")
        mobile_redirect_uri = request.session.pop(
            "mobile_redirect_uri", _get_mobile_redirect_default()
        )
        if not _is_safe_mobile_redirect(mobile_redirect_uri):
            mobile_redirect_uri = _get_mobile_redirect_default()

        def _mobile_error_redirect(msg: str) -> RedirectResponse:
            return _apply_no_store(
                RedirectResponse(
                    url=_append_query_param(mobile_redirect_uri, "error", msg),
                    status_code=302,
                )
            )

        if error:
            if oauth_platform == "mobile":
                return _mobile_error_redirect(
                    "Google sign-in could not be completed. Please try again."
                )
            return render_login(
                request,
                error="Google sign-in could not be completed. Please try again.",
                status_code=400,
            )

        expected_state = request.session.pop("oauth_state", None)
        if not state or state != expected_state:
            if oauth_platform == "mobile":
                return _mobile_error_redirect("Invalid OAuth state.")
            raise HTTPException(status_code=400, detail="Invalid OAuth state.")

        if not code:
            if oauth_platform == "mobile":
                return _mobile_error_redirect("Missing authorization code.")
            raise HTTPException(status_code=400, detail="Missing authorization code.")

        try:
            async with httpx.AsyncClient(timeout=15.0) as client:
                token_resp = await client.post(
                    "https://oauth2.googleapis.com/token",
                    data={
                        "code": code,
                        "client_id": google_client_id,
                        "client_secret": google_client_secret,
                        "redirect_uri": google_redirect_uri,
                        "grant_type": "authorization_code",
                    },
                )
                if token_resp.status_code != 200:
                    if oauth_platform == "mobile":
                        return _mobile_error_redirect("Failed to exchange Google token.")
                    raise HTTPException(status_code=400, detail="Failed to exchange Google token.")

                access_token = token_resp.json().get("access_token")
                if not access_token:
                    if oauth_platform == "mobile":
                        return _mobile_error_redirect("No access token returned.")
                    raise HTTPException(status_code=400, detail="No access token returned.")

                userinfo_resp = await client.get(
                    "https://openidconnect.googleapis.com/v1/userinfo",
                    headers={"Authorization": f"Bearer {access_token}"},
                )
                if userinfo_resp.status_code != 200:
                    if oauth_platform == "mobile":
                        return _mobile_error_redirect("Failed to fetch Google profile.")
                    raise HTTPException(status_code=400, detail="Failed to fetch Google profile.")

                profile = userinfo_resp.json()

            provider_user_id = str(profile.get("sub", ""))
            if not provider_user_id:
                if oauth_platform == "mobile":
                    return _mobile_error_redirect("Google profile missing user ID.")
                raise HTTPException(status_code=400, detail="Google profile missing user ID.")

            email = profile.get("email")
            full_name = profile.get("name", "")
            suggested = (
                full_name
                or (email.split("@")[0] if email else "")
                or f"google_{provider_user_id[:8]}"
            )

            username = get_or_create_social_user(
                get_db_fn=get_db_fn,
                provider="google",
                provider_user_id=provider_user_id,
                suggested_username=suggested,
                email=email,
                full_name=full_name,
            )

            if oauth_platform == "mobile":
                with get_db_fn() as conn:
                    u_row = conn.execute(
                        "SELECT id FROM users WHERE username = %s", (username,)
                    ).fetchone()
                    if not u_row:
                        return _mobile_error_redirect("Could not initialize mobile session.")
                    sid = create_user_session(conn, u_row["id"], request, platform="mobile")
                    conn.commit()

                mobile_token = create_mobile_access_token(username, sid)
                return _apply_no_store(
                    RedirectResponse(
                        url=_append_query_param(mobile_redirect_uri, "token", mobile_token),
                        status_code=302,
                    )
                )
        except HTTPException:
            raise
        except Exception:
            if oauth_platform == "mobile":
                return _mobile_error_redirect(
                    "Unable to complete Google sign-in right now."
                )
            raise

        with get_db_fn() as conn:
            u_row = conn.execute(
                "SELECT id FROM users WHERE username = %s", (username,)
            ).fetchone()
        if u_row:
            _start_web_session(request, u_row["id"], username)
        else:
            request.session.clear()
            request.session["user"] = username
            request.session["show_celebration_popup"] = True
        return _build_frontend_redirect(request)

    @router.post("/logout")
    def logout(request: Request, theme: str | None = Form(default=None)):
        chosen_theme = (
            _normalize_theme(theme)
            or _normalize_theme(request.cookies.get("theme"))
            or "light"
        )
        sid = request.session.get("sid")
        auth_header = request.headers.get("Authorization", "")
        if not sid and auth_header.startswith("Bearer "):
            _, bearer_sid = verify_mobile_access_token(
                auth_header.removeprefix("Bearer ").strip()
            )
            sid = bearer_sid

        if sid:
            with get_db_fn() as conn:
                conn.execute(
                    """
                    UPDATE user_sessions
                    SET revoked_at = NOW()
                    WHERE id = %s AND revoked_at IS NULL
                    """,
                    (sid,),
                )
                conn.commit()
        request.session.clear()
        response = RedirectResponse(url="/", status_code=303)
        response.set_cookie(
            "theme",
            chosen_theme,
            path="/",
            max_age=31536000,
            samesite="lax",
            secure=_is_https_request(request),
        )
        return _apply_no_store(response)

    return router