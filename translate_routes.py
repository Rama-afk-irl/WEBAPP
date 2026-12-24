import asyncio
from collections import defaultdict, deque
import hashlib
import re
import time
from typing import Callable

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field, field_validator

MAX_SINGLE_TEXT_CHARS = 2000
MAX_BATCH_TOTAL_CHARS = 15000
_LANG_RE = re.compile(r"^[a-z]{2,3}(-[a-z0-9]{2,8})?$")


class _TranslateRateLimiter:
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
                detail="Too many translation requests. Please wait a moment.",
            )
        bucket.append(now)


class TranslateRequest(BaseModel):
    texts: list[str] = Field(..., min_length=1, max_length=100)
    target_lang: str = Field(..., min_length=2, max_length=16)
    source_lang: str = Field(default="en", min_length=2, max_length=16)

    @field_validator("texts")
    @classmethod
    def validate_texts(cls, values: list[str]) -> list[str]:
        total_chars = 0
        for item in values:
            if not isinstance(item, str):
                raise ValueError("All entries must be strings")
            if len(item) > MAX_SINGLE_TEXT_CHARS:
                raise ValueError("Individual text exceeds maximum length")
            total_chars += len(item)
        if total_chars > MAX_BATCH_TOTAL_CHARS:
            raise ValueError("Total batch size exceeds maximum length")
        return values


def _normalize_lang(code: str) -> str:
    cleaned = (code or "").strip().lower().replace("_", "-")
    if not cleaned or not _LANG_RE.match(cleaned):
        raise ValueError("Invalid language code")
    return cleaned


def _text_hash(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _ensure_cache_table(conn) -> None:
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS translations_cache (
            id SERIAL PRIMARY KEY,
            source_lang VARCHAR(16) NOT NULL,
            target_lang VARCHAR(16) NOT NULL,
            source_hash VARCHAR(64) NOT NULL,
            source_text TEXT NOT NULL,
            translated_text TEXT NOT NULL,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            UNIQUE (source_lang, target_lang, source_hash)
        )
        """
    )


def build_translate_router(
    *,
    get_db_fn: Callable,
    get_current_user_fn: Callable,
    translate_batch_fn: Callable[[list[str], str, str], list[str]],
) -> APIRouter:
    """
    `translate_batch_fn(texts, target_lang, source_lang) -> list[str]`
    should return translated strings in the exact same order as `texts`.
    """
    router = APIRouter(prefix="/api", tags=["translation"])
    limiter = _TranslateRateLimiter(max_requests=30, window_seconds=60)
    cache_table_ready = False

    def _ensure_once(conn) -> None:
        nonlocal cache_table_ready
        if not cache_table_ready:
            _ensure_cache_table(conn)
            cache_table_ready = True

    @router.post("/translate")
    async def translate_texts(payload: TranslateRequest, request: Request):
        current_user = get_current_user_fn(request)
        if not current_user:
            raise HTTPException(status_code=401, detail="Authentication required")

        uid = current_user.get("id") if isinstance(current_user, dict) else getattr(current_user, "id", None)
        limiter.check(f"translate:{uid or request.client.host if request.client else 'anon'}")

        try:
            src_lang = _normalize_lang(payload.source_lang)
            tgt_lang = _normalize_lang(payload.target_lang)
        except ValueError:
            raise HTTPException(status_code=400, detail="Invalid language code")

        raw_texts = payload.texts
        if src_lang == tgt_lang:
            return {
                "source_lang": src_lang,
                "target_lang": tgt_lang,
                "translations": raw_texts,
            }

        def _run_sync() -> list[str]:
            results: list[str | None] = [None] * len(raw_texts)
            missing_indices: list[int] = []
            missing_texts: list[str] = []

            with get_db_fn() as conn:
                _ensure_once(conn)

                unique_hashes: list[str] = []
                hash_to_indices: dict[str, list[int]] = {}

                for idx, txt in enumerate(raw_texts):
                    if not txt.strip():
                        results[idx] = txt
                        continue
                    h = _text_hash(txt)
                    if h not in hash_to_indices:
                        hash_to_indices[h] = []
                        unique_hashes.append(h)
                    hash_to_indices[h].append(idx)

                if unique_hashes:
                    rows = conn.execute(
                        """
                        SELECT source_hash, translated_text
                        FROM translations_cache
                        WHERE source_lang = %s
                          AND target_lang = %s
                          AND source_hash = ANY(%s)
                        """,
                        (src_lang, tgt_lang, unique_hashes),
                    ).fetchall()
                    cached_map = {r["source_hash"]: r["translated_text"] for r in rows}

                    for h, indices in hash_to_indices.items():
                        if h in cached_map:
                            for idx in indices:
                                results[idx] = cached_map[h]
                        else:
                            missing_indices.append(indices[0])
                            missing_texts.append(raw_texts[indices[0]])

                if missing_texts:
                    translated_batch = translate_batch_fn(missing_texts, tgt_lang, src_lang)
                    if len(translated_batch) != len(missing_texts):
                        raise RuntimeError("Translation provider returned mismatched count")

                    for _, src_str, out_str in zip(
                        missing_indices, missing_texts, translated_batch
                    ):
                        final_out = (
                            out_str
                            if isinstance(out_str, str) and out_str.strip()
                            else src_str
                        )
                        h = _text_hash(src_str)
                        for idx in hash_to_indices[h]:
                            results[idx] = final_out

                        conn.execute(
                            """
                            INSERT INTO translations_cache
                                (source_lang, target_lang, source_hash, source_text, translated_text)
                            VALUES (%s, %s, %s, %s, %s)
                            ON CONFLICT (source_lang, target_lang, source_hash)
                            DO UPDATE SET translated_text = EXCLUDED.translated_text
                            """,
                            (src_lang, tgt_lang, h, src_str, final_out),
                        )

                conn.commit()

            return [r if r is not None else raw_texts[i] for i, r in enumerate(results)]

        try:
            translations = await asyncio.to_thread(_run_sync)
        except Exception:
            raise HTTPException(status_code=502, detail="Translation service unavailable")

        return {
            "source_lang": src_lang,
            "target_lang": tgt_lang,
            "translations": translations,
        }

    return router