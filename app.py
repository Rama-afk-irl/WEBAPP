from contextlib import asynccontextmanager
import os
import asyncio
import json
import re
import urllib.parse
import urllib.request
from pathlib import Path
from logs_routes import build_logs_router
from dotenv import load_dotenv

load_dotenv()

from fastapi import FastAPI, Request, Response, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, RedirectResponse
from fastapi.templating import Jinja2Templates
from starlette.middleware.sessions import SessionMiddleware
from reports_routes import build_reports_router
from auth_helpers import get_current_user, validate_security_secrets
from auth_routes import build_auth_router
from db import close_pool, get_db, init_db
from messages_routes import build_messages_router
from notifications_service import build_notifications_router
from posts_routes import build_posts_router
from sessions_routes import build_sessions_router
from social_routes import build_social_router
from storage_service import upload_avatar_to_supabase
from upload_routes import upload_router
from activity_routes import build_activity_router
from translate_routes import build_translate_router
from app_version_routes import router as app_version_router

APP_SECRET_KEY = os.getenv("APP_SECRET_KEY", "dev-secret-key-change-in-production")
SESSION_SECRET = os.getenv("SESSION_SECRET_KEY", APP_SECRET_KEY)
BASE_DIR = Path(__file__).resolve().parent
GOOGLE_CLIENT_ID = os.getenv("GOOGLE_CLIENT_ID", "")
GOOGLE_CLIENT_SECRET = os.getenv("GOOGLE_CLIENT_SECRET", "")
GOOGLE_REDIRECT_URI = os.getenv(
    "GOOGLE_REDIRECT_URI", "http://localhost:8000/auth/google/callback"
)

ALLOWED_IMAGE_TYPES = {
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/gif": ".gif",
}
ADMIN_USERNAMES = {
    u.strip().lower()
    for u in os.getenv("REPORT_ADMIN_USERNAMES", "").split(",")
    if u.strip()
}
MAX_AVATAR_BYTES = 3 * 1024 * 1024  # 3 MB

CSRF_METHODS = {"POST", "PUT", "PATCH", "DELETE"}
CSRF_EXEMPT_PATHS = {
    "/login/local",
    "/register/local",
    "/auth/google/callback",
    "/api/auth/login",
    "/api/auth/register",
}
DIRECTED_EVENT_TYPES = {"dm_created", "dm_read", "notification_created"}


def _extract_user_id(user: object) -> int | None:
    if user is None:
        return None
    raw_id = user.get("id") if isinstance(user, dict) else getattr(user, "id", None)
    try:
        uid = int(raw_id)
        return uid if uid > 0 else None
    except (TypeError, ValueError):
        return None


def _translate_single_google_free(text: str, target_lang: str, source_lang: str) -> str:
    params = urllib.parse.urlencode(
        {
            "client": "gtx",
            "sl": source_lang or "auto",
            "tl": target_lang,
            "dt": "t",
            "q": text,
        }
    )
    url = f"https://translate.googleapis.com/translate_a/single?{params}"
    req = urllib.request.Request(
        url,
        headers={"User-Agent": "Mozilla/5.0"},
    )
    with urllib.request.urlopen(req, timeout=8) as resp:
        raw = resp.read().decode("utf-8")
    parsed = json.loads(raw)
    if isinstance(parsed, list) and parsed and isinstance(parsed[0], list):
        parts = [
            segment[0]
            for segment in parsed[0]
            if isinstance(segment, list) and segment and isinstance(segment[0], str)
        ]
        joined = "".join(parts).strip()
        if joined:
            return joined
    return text


def translate_batch_sync(
    texts: list[str], target_lang: str, source_lang: str = "en"
) -> list[str]:
    outputs: list[str] = []
    for txt in texts:
        if not txt.strip():
            outputs.append(txt)
            continue
        try:
            outputs.append(_translate_single_google_free(txt, target_lang, source_lang))
        except Exception:
            outputs.append(txt)
    return outputs


class ReactionBroadcaster:
    def __init__(self, send_timeout: float = 1.0) -> None:
        self._clients: dict[WebSocket, int | None] = {}
        self._send_timeout = send_timeout

    async def connect(self, ws: WebSocket, user_id: int | None = None) -> None:
        await ws.accept()
        self._clients[ws] = user_id

    def disconnect(self, ws: WebSocket) -> None:
        self._clients.pop(ws, None)

    def _allowed_recipients(self, payload: dict) -> set[int] | None:
        event_type = str(payload.get("type") or "")
        if event_type not in DIRECTED_EVENT_TYPES:
            return None

        recipients: set[int] = set()
        for key in ("recipient_id", "sender_id", "actor_id", "user_id"):
            val = payload.get(key)
            if val is not None:
                try:
                    recipients.add(int(val))
                except (TypeError, ValueError):
                    pass

        for nested_key in ("message", "notification"):
            nested = payload.get(nested_key)
            if isinstance(nested, dict):
                for key in ("recipient_id", "sender_id", "user_id"):
                    val = nested.get(key)
                    if val is not None:
                        try:
                            recipients.add(int(val))
                        except (TypeError, ValueError):
                            pass
                actor = nested.get("actor")
                if isinstance(actor, dict) and actor.get("id") is not None:
                    try:
                        recipients.add(int(actor["id"]))
                    except (TypeError, ValueError):
                        pass

        return recipients

    async def broadcast(self, payload: dict) -> None:
        snapshot = list(self._clients.items())
        if not snapshot:
            return

        allowed_ids = self._allowed_recipients(payload)
        targets = [
            ws
            for ws, uid in snapshot
            if allowed_ids is None or (uid is not None and uid in allowed_ids)
        ]
        if not targets:
            return

        async def _send_one(ws: WebSocket) -> tuple[WebSocket, bool]:
            try:
                await asyncio.wait_for(
                    ws.send_json(payload),
                    timeout=self._send_timeout,
                )
                return ws, True
            except Exception:
                return ws, False

        results = await asyncio.gather(*(_send_one(ws) for ws in targets))
        for ws, ok in results:
            if not ok:
                self.disconnect(ws)


reaction_broadcaster = ReactionBroadcaster()


@asynccontextmanager
async def lifespan(_: FastAPI):
    validate_security_secrets()
    await asyncio.to_thread(init_db)
    try:
        yield
    finally:
        await asyncio.to_thread(close_pool)


app = FastAPI(title="Personal Details & Friends App", lifespan=lifespan)
templates = Jinja2Templates(directory="templates")

raw_origins = os.getenv(
    "FRONTEND_ORIGINS",
    "http://localhost:3000,http://127.0.0.1:3000,http://192.168.5.1:3000,http://192.168.29.44:8000",
)
extra_origins = [
    os.getenv("FRONTEND_URL", ""),
    os.getenv("RENDER_EXTERNAL_URL", ""),
]
allowed_origins = list(
    dict.fromkeys(
        origin.strip().rstrip("/")
        for origin in [*raw_origins.split(","), *extra_origins]
        if origin and origin.strip()
    )
)
frontend_origin_regex = os.getenv(
    "FRONTEND_ORIGIN_REGEX",
    r"^https://[a-zA-Z0-9-]+(\.[a-zA-Z0-9-]+)*\.vercel\.app$",
).strip()
_compiled_origin_regex = (
    re.compile(frontend_origin_regex) if frontend_origin_regex else None
)


def _is_allowed_origin(origin: str | None) -> bool:
    cleaned = (origin or "").strip().rstrip("/")
    if not cleaned:
        return False
    if cleaned in allowed_origins:
        return True
    if _compiled_origin_regex and _compiled_origin_regex.match(cleaned):
        return True
    return False


allowed_headers = [
    "Accept",
    "Accept-Language",
    "Authorization",
    "Content-Type",
    "Origin",
    "X-Requested-With",
    "X-Request-Id",
    "X-Session-Id",
    "X-Client-Platform",
]

_raw_same_site = os.getenv("SESSION_SAME_SITE", "").strip().lower()
_frontend_url_env = os.getenv("FRONTEND_URL", "").strip().lower()
_is_deployed_https = bool(os.getenv("RENDER")) or (
    _frontend_url_env.startswith("https://")
    and not _frontend_url_env.startswith(("https://localhost", "https://127.0.0.1"))
)

if _raw_same_site in {"lax", "strict", "none"}:
    cookie_same_site = _raw_same_site
elif _is_deployed_https:
    cookie_same_site = "none"
else:
    cookie_same_site = "lax"

_raw_https_only = os.getenv("SESSION_HTTPS_ONLY", "").strip().lower()
if _raw_https_only:
    cookie_https_only = _raw_https_only in {"1", "true", "yes"}
else:
    cookie_https_only = _is_deployed_https
if cookie_same_site == "none":
    cookie_https_only = True


def _cors_headers_for(request: Request) -> dict[str, str]:
    origin = request.headers.get("origin", "").rstrip("/")
    if not _is_allowed_origin(origin):
        return {}

    requested_headers = request.headers.get("access-control-request-headers")
    return {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Credentials": "true",
        "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": requested_headers or ", ".join(allowed_headers),
        "Access-Control-Expose-Headers": "X-Request-Id",
        "Access-Control-Max-Age": "600",
        "Vary": "Origin",
    }


def _is_valid_same_origin_write(request: Request) -> bool:
    if request.method not in CSRF_METHODS:
        return True
    if request.headers.get("authorization", "").startswith("Bearer "):
        return True
    if request.url.path in CSRF_EXEMPT_PATHS:
        return True
    origin = (request.headers.get("origin") or "").rstrip("/")
    if origin:
        return _is_allowed_origin(origin)
    referer = request.headers.get("referer", "")
    if referer:
        parsed_ref = urllib.parse.urlparse(referer)
        if parsed_ref.scheme and parsed_ref.netloc:
            return _is_allowed_origin(f"{parsed_ref.scheme}://{parsed_ref.netloc}")
    return False


@app.middleware("http")
async def add_security_and_preflight_headers(request: Request, call_next):
    if request.method == "OPTIONS":
        cors_headers = _cors_headers_for(request)
        if not cors_headers:
            return Response(status_code=403)
        response = Response(status_code=204, headers=cors_headers)
    elif not _is_valid_same_origin_write(request):
        response = Response(status_code=403, content="CSRF validation failed")
    else:
        response = await call_next(request)
        cors_headers = _cors_headers_for(request)
        for key, value in cors_headers.items():
            response.headers.setdefault(key, value)

    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "DENY")
    response.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
    response.headers.setdefault(
        "Permissions-Policy",
        "camera=(), microphone=(), geolocation=()",
    )
    if cookie_https_only:
        response.headers.setdefault(
            "Strict-Transport-Security",
            "max-age=31536000; includeSubDomains",
        )
    return response


@app.get("/service-worker.js")
def service_worker():
    sw_path = BASE_DIR / "static" / "service-worker.js"
    if not sw_path.is_file():
        return Response(status_code=404)
    return FileResponse(
        path=sw_path,
        media_type="application/javascript",
        headers={
            "Service-Worker-Allowed": "/",
            "Cache-Control": "no-cache",
        },
    )


@app.get("/feed", response_class=HTMLResponse)
def feed_page(request: Request):
    current_user = get_current_user(request)
    if not current_user:
        return RedirectResponse(url="/", status_code=302)
    frontend_url = os.getenv("FRONTEND_URL", "").strip().rstrip("/")
    qs = f"?{request.url.query}" if request.url.query else ""
    if frontend_url:
        return RedirectResponse(url=f"{frontend_url}/{qs}", status_code=302)
    return templates.TemplateResponse(
        request,
        "dashboard.html",
        context={"user": current_user, "section": "feed"},
    )


app.add_middleware(
    SessionMiddleware,
    secret_key=SESSION_SECRET,
    session_cookie=os.getenv("SESSION_COOKIE_NAME", "social_session"),
    same_site=cookie_same_site,
    https_only=cookie_https_only,
    max_age=60 * 60 * 24 * 7,
)

app.add_middleware(
    CORSMiddleware,
    allow_origins=allowed_origins,
    allow_origin_regex=frontend_origin_regex or None,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=allowed_headers,
    expose_headers=["X-Request-Id"],
    max_age=600,
)


@app.websocket("/ws/feed")
async def ws_feed(websocket: WebSocket):
    origin = (websocket.headers.get("origin") or "").rstrip("/")
    if origin and not _is_allowed_origin(origin):
        await websocket.close(code=4403)
        return

    user = get_current_user(websocket)
    if not user:
        await websocket.close(code=4401)
        return

    uid = _extract_user_id(user)
    await reaction_broadcaster.connect(websocket, user_id=uid)
    try:
        while True:
            await websocket.receive_text()
    except WebSocketDisconnect:
        reaction_broadcaster.disconnect(websocket)
    except Exception:
        reaction_broadcaster.disconnect(websocket)


app.include_router(
    build_sessions_router(
        get_db_fn=get_db,
        get_current_user_fn=get_current_user,
    )
)

app.include_router(
    build_auth_router(
        get_db_fn=get_db,
        templates=templates,
        google_client_id=GOOGLE_CLIENT_ID,
        google_client_secret=GOOGLE_CLIENT_SECRET,
        google_redirect_uri=GOOGLE_REDIRECT_URI,
    )
)

app.include_router(
    build_social_router(
        get_db_fn=get_db,
        get_current_user_fn=get_current_user,
        templates=templates,
        upload_avatar_fn=upload_avatar_to_supabase,
    )
)
app.include_router(app_version_router)

app.include_router(
    build_posts_router(
        get_db_fn=get_db,
        get_current_user_fn=get_current_user,
        broadcast_fn=reaction_broadcaster.broadcast,
    )
)

app.include_router(
    build_messages_router(
        get_db_fn=get_db,
        get_current_user_fn=get_current_user,
        broadcast_fn=reaction_broadcaster.broadcast,
    )
)

app.include_router(
    build_notifications_router(
        get_db_fn=get_db,
        get_current_user_fn=get_current_user,
    )
)

app.include_router(
    build_activity_router(
        get_db_fn=get_db,
        get_current_user_fn=get_current_user,
    )
)

app.include_router(
    build_translate_router(
        get_db_fn=get_db,
        get_current_user_fn=get_current_user,
        translate_batch_fn=translate_batch_sync,
    )
)
app.include_router(
    build_reports_router(
        get_db_fn=get_db,
        get_current_user_fn=get_current_user,
        admin_usernames=ADMIN_USERNAMES,
    )
)
app.include_router(
    build_logs_router(
        get_current_user_fn=get_current_user,
        admin_usernames=ADMIN_USERNAMES,
    )
)
app.include_router(upload_router)