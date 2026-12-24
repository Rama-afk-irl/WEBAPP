import os
import uuid

from fastapi import UploadFile
import httpx

SUPABASE_URL = os.getenv("SUPABASE_URL", "").rstrip("/")
SUPABASE_SERVICE_KEY = os.getenv("SUPABASE_SERVICE_KEY", "")
SUPABASE_AVATAR_BUCKET = os.getenv("SUPABASE_AVATAR_BUCKET", "avatars")

ALLOWED_IMAGE_TYPES = {
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
}
MAX_AVATAR_BYTES = 3 * 1024 * 1024  # 3 MB


def _detect_avatar_type(data: bytes) -> str | None:
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if len(data) >= 12 and data.startswith(b"RIFF") and data[8:12] == b"WEBP":
        return "image/webp"
    return None


async def upload_avatar_to_supabase(
    user_id: int, file: UploadFile | None
) -> tuple[str | None, str | None]:
    if not file or not file.filename:
        return None, None

    if not (SUPABASE_URL and SUPABASE_SERVICE_KEY):
        return None, "Supabase Storage credentials are not configured in .env."

    content_type = (file.content_type or "").lower()
    if content_type not in ALLOWED_IMAGE_TYPES:
        return None, "Only JPG, PNG, and WEBP images are allowed."

    content = await file.read()
    if not content:
        return None, "Uploaded image is empty."
    if len(content) > MAX_AVATAR_BYTES:
        return None, "Profile picture must be 3 MB or smaller."

    detected_type = _detect_avatar_type(content)
    if not detected_type or detected_type != content_type:
        return None, "File content does not match a supported image format."

    ext = ALLOWED_IMAGE_TYPES[detected_type]
    object_path = f"user_{user_id}/{uuid.uuid4().hex}{ext}"
    upload_url = (
        f"{SUPABASE_URL}/storage/v1/object/{SUPABASE_AVATAR_BUCKET}/{object_path}"
    )

    async with httpx.AsyncClient(timeout=20.0) as client:
        resp = await client.post(
            upload_url,
            headers={
                "Authorization": f"Bearer {SUPABASE_SERVICE_KEY}",
                "apikey": SUPABASE_SERVICE_KEY,
                "Content-Type": detected_type,
                "x-upsert": "false",
            },
            content=content,
        )

    if resp.status_code not in (200, 201):
        return None, "Failed to upload profile picture to Supabase Storage."

    public_url = (
        f"{SUPABASE_URL}/storage/v1/object/public/{SUPABASE_AVATAR_BUCKET}/{object_path}"
    )
    return public_url, None
