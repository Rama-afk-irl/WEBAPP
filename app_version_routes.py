import os
from fastapi import APIRouter

router = APIRouter(prefix="/api/app", tags=["app"])


@router.get("/version")
def get_app_version():
    latest_code = int(os.getenv("CIRCLEFEED_LATEST_VERSION_CODE", "1"))
    min_supported_code = int(os.getenv("CIRCLEFEED_MIN_VERSION_CODE", "1"))
    force_ota = os.getenv("CIRCLEFEED_FORCE_OTA", "false").lower() == "true"
    download_url = os.getenv(
        "CIRCLEFEED_APK_DOWNLOAD_URL",
        "https://expo.dev/accounts/rama007/projects/mobile/builds",
    )
    release_notes = os.getenv(
        "CIRCLEFEED_RELEASE_NOTES",
        "A required update is available for CircleFeed.",
    )

    return {
        "latest_version_code": latest_code,
        "min_supported_version_code": min_supported_code,
        "force_ota": force_ota,
        "download_url": download_url,
        "release_notes": release_notes,
    }