import os
from fastapi import APIRouter

router = APIRouter(prefix="/api/app", tags=["app"])

DEFAULT_LATEST_VERSION_CODE = 1
DEFAULT_MIN_SUPPORTED_VERSION_CODE = 1
DEFAULT_DOWNLOAD_URL = "https://expo.dev/accounts/rama007/projects/mobile/builds"
DEFAULT_RELEASE_NOTES = "A required update is available for CircleFeed."


def _parse_int_env(name: str, default: int) -> int:
    raw = os.getenv(name)
    if raw is None or not raw.strip():
        return default
    try:
        return int(raw.strip())
    except ValueError:
        return default


@router.get("/version")
def get_app_version():
    latest_code = _parse_int_env(
        "CIRCLEFEED_LATEST_VERSION_CODE", DEFAULT_LATEST_VERSION_CODE
    )
    min_supported_code = _parse_int_env(
        "CIRCLEFEED_MIN_VERSION_CODE", DEFAULT_MIN_SUPPORTED_VERSION_CODE
    )
    force_ota = os.getenv("CIRCLEFEED_FORCE_OTA", "false").strip().lower() == "true"
    download_url = (
        os.getenv("CIRCLEFEED_APK_DOWNLOAD_URL", DEFAULT_DOWNLOAD_URL).strip()
        or DEFAULT_DOWNLOAD_URL
    )
    release_notes = (
        os.getenv("CIRCLEFEED_RELEASE_NOTES", DEFAULT_RELEASE_NOTES).strip()
        or DEFAULT_RELEASE_NOTES
    )

    return {
        "latest_version_code": latest_code,
        "min_supported_version_code": min_supported_code,
        "force_ota": force_ota,
        "download_url": download_url,
        "release_notes": release_notes,
    }