from collections import defaultdict, deque
import os
import time
from uuid import uuid4

from fastapi import APIRouter, File, HTTPException, Request, UploadFile
from fastapi.responses import JSONResponse
import httpx

from auth_helpers import get_current_user

SUPABASE_URL = os.getenv("SUPABASE_URL", "").rstrip("/")
SUPABASE_SERVICE_KEY = os.getenv("SUPABASE_SERVICE_KEY", "")
POST_IMAGE_BUCKET = os.getenv("SUPABASE_POST_BUCKET", "post-images")

ALLOWED_TYPES = {
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/gif": ".gif",
}
MAX_BYTES = 5 * 1024 * 1024  # 5 MB


class _UploadRateLimiter:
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
                detail="Too many image uploads. Please wait a minute and try again.",
            )
        bucket.append(now)


def _detect_image_type(data: bytes) -> str | None:
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith((b"GIF87a", b"GIF89a")):
        return "image/gif"
    if len(data) >= 12 and data.startswith(b"RIFF") and data[8:12] == b"WEBP":
        return "image/webp"
    return None


upload_router = APIRouter()
upload_limiter = _UploadRateLimiter(max_requests=15, window_seconds=60)


@upload_router.post("/api/uploads/image")
async def upload_post_image(request: Request, file: UploadFile = File(...)):
    current_user = get_current_user(request)
    if not current_user:
        raise HTTPException(status_code=401, detail="Not authenticated.")

    upload_limiter.check(f"upload_img:{current_user['id']}")

    if not SUPABASE_URL or not SUPABASE_SERVICE_KEY:
        raise HTTPException(status_code=500, detail="Supabase storage is not configured.")

    if file.content_type not in ALLOWED_TYPES:
        raise HTTPException(
            status_code=400,
            detail="Unsupported image format. Use JPG, PNG, WebP, or GIF.",
        )

    data = await file.read()
    if not data or len(data) > MAX_BYTES:
        raise HTTPException(status_code=400, detail="Image must be under 5 MB.")

    detected_type = _detect_image_type(data)
    if not detected_type or detected_type != file.content_type:
        raise HTTPException(
            status_code=400,
            detail="File content does not match a supported image format.",
        )

    ext = ALLOWED_TYPES[detected_type]
    object_path = f"posts/{uuid4().hex}{ext}"
    upload_url = f"{SUPABASE_URL}/storage/v1/object/{POST_IMAGE_BUCKET}/{object_path}"

    async with httpx.AsyncClient(timeout=20.0) as client:
        resp = await client.post(
            upload_url,
            content=data,
            headers={
                "Authorization": f"Bearer {SUPABASE_SERVICE_KEY}",
                "apikey": SUPABASE_SERVICE_KEY,
                "Content-Type": detected_type,
                "x-upsert": "false",
            },
        )

    if resp.status_code not in (200, 201):
        raise HTTPException(status_code=502, detail="Failed to upload image to storage.")

    public_url = f"{SUPABASE_URL}/storage/v1/object/public/{POST_IMAGE_BUCKET}/{object_path}"
    return JSONResponse(
        {"url": public_url},
        headers={"Cache-Control": "no-store, private"},
    )