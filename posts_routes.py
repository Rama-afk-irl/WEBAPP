from collections import defaultdict, deque
from datetime import datetime, timezone
from math import ceil
import time
from typing import Awaitable, Callable, Literal
from urllib.parse import urlparse
import asyncio

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, Field

from activity_service import log_activity
from friends_service import get_accepted_friend_ids
from notifications_service import create_notification_sync, emit_notification

ALLOWED_REACTIONS = ("❤️", "😂", "😮", "👏", "🔥")


class _RateLimiter:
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
                detail="Too many requests. Please slow down and try again.",
            )
        bucket.append(now)


def _can_view_post(conn, post: dict, uid: int) -> bool:
    visibility = (post.get("visibility") or "public").strip().lower()
    author_id = post["author_id"]
    if visibility != "private" or author_id == uid:
        return True
    return uid in get_accepted_friend_ids(conn, author_id)


def _sanitize_image_url(raw_url: str) -> str:
    cleaned = (raw_url or "").strip()
    if not cleaned:
        return ""
    if cleaned.startswith("/"):
        if cleaned.startswith("//"):
            raise HTTPException(status_code=400, detail="Invalid image URL")
        return cleaned
    parsed = urlparse(cleaned)
    if parsed.scheme in ("http", "https") and parsed.netloc:
        return cleaned
    raise HTTPException(
        status_code=400,
        detail="Image URL must start with http://, https://, or /",
    )


def build_post_reactions(conn, post_id: int, current_user_id: int) -> dict:
    rows = conn.execute(
        """
        SELECT user_id, COALESCE(NULLIF(reaction_type, ''), '❤️') AS reaction_type
        FROM post_likes
        WHERE post_id = %s
        """,
        (post_id,),
    ).fetchall()

    counts: dict[str, int] = {}
    my_reaction: str | None = None
    for r in rows:
        emoji = r["reaction_type"]
        counts[emoji] = counts.get(emoji, 0) + 1
        if r["user_id"] == current_user_id:
            my_reaction = emoji

    total = sum(counts.values())
    return {
        "post_id": post_id,
        "reactions": counts,
        "my_reaction": my_reaction,
        "likes_count": total,
        "liked_by_me": my_reaction is not None,
    }


def _to_utc_iso(dt: datetime) -> str:
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    else:
        dt = dt.astimezone(timezone.utc)
    return dt.isoformat()


class CreatePostPayload(BaseModel):
    content: str = Field(..., min_length=1, max_length=2000)
    image_url: str = Field(default="", max_length=1000)
    visibility: Literal["public", "private"] = Field(default="public")


class UpdatePostPayload(BaseModel):
    content: str | None = Field(default=None, min_length=1, max_length=2000)
    visibility: Literal["public", "private"] | None = None


class CreateCommentPayload(BaseModel):
    body: str = Field(..., min_length=1, max_length=1000)


class ReactionPayload(BaseModel):
    reaction_type: str = Field(default="❤️", max_length=16)


def build_posts_router(
    *,
    get_db_fn: Callable,
    get_current_user_fn: Callable,
    broadcast_fn: Callable[[dict], Awaitable[None]] | None = None,
) -> APIRouter:
    router = APIRouter(prefix="/api", tags=["posts"])
    post_write_limiter = _RateLimiter(max_requests=20, window_seconds=60)
    comment_write_limiter = _RateLimiter(max_requests=30, window_seconds=60)
    reaction_locks: dict[tuple[int, int], asyncio.Lock] = defaultdict(asyncio.Lock)

    def _require_user(request: Request) -> dict:
        user = get_current_user_fn(request)
        if not user:
            raise HTTPException(status_code=401, detail="Authentication required")
        return user

    async def _emit(payload: dict) -> None:
        if broadcast_fn is not None:
            await broadcast_fn(payload)

    @router.get("/posts")
    def list_posts(request: Request, page: int = 1, page_size: int = 10):
        current_user = _require_user(request)
        uid = current_user["id"]
        safe_page = max(1, page)
        safe_page_size = max(1, min(page_size, 50))

        with get_db_fn() as conn:
            friend_ids = sorted(get_accepted_friend_ids(conn, uid))

            total_row = conn.execute(
                """
                SELECT COUNT(*)::int AS cnt
                FROM posts p
                WHERE (
                    p.visibility = 'public'
                    OR p.author_id = %s
                    OR (p.visibility = 'private' AND p.author_id = ANY(%s))
                )
                """,
                (uid, friend_ids),
            ).fetchone()
            total_count = total_row["cnt"] if total_row else 0
            total_pages = (
                max(1, ceil(total_count / safe_page_size)) if total_count > 0 else 1
            )
            if safe_page > total_pages:
                safe_page = total_pages
            offset = (safe_page - 1) * safe_page_size

            post_rows = conn.execute(
                """
                SELECT
                    p.id,
                    p.content,
                    p.image_url,
                    p.visibility,
                    p.created_at,
                    u.id AS author_id,
                    u.username AS author_username,
                    u.full_name AS author_full_name,
                    u.avatar_url AS author_avatar_url
                FROM posts p
                JOIN users u ON u.id = p.author_id
                WHERE (
                    p.visibility = 'public'
                    OR p.author_id = %s
                    OR (p.visibility = 'private' AND p.author_id = ANY(%s))
                )
                ORDER BY p.created_at DESC, p.id DESC
                LIMIT %s OFFSET %s
                """,
                (uid, friend_ids, safe_page_size, offset),
            ).fetchall()

            post_ids = [row["id"] for row in post_rows]
            comments_by_post: dict[int, list[dict]] = {pid: [] for pid in post_ids}
            reactions_by_post: dict[int, dict[str, int]] = {pid: {} for pid in post_ids}
            my_reaction_by_post: dict[int, str | None] = {pid: None for pid in post_ids}

            if post_ids:
                like_rows = conn.execute(
                    """
                    SELECT
                        post_id,
                        user_id,
                        COALESCE(NULLIF(reaction_type, ''), '❤️') AS reaction_type
                    FROM post_likes
                    WHERE post_id = ANY(%s)
                    """,
                    (post_ids,),
                ).fetchall()

                for lr in like_rows:
                    pid = lr["post_id"]
                    emoji = lr["reaction_type"]
                    reactions_by_post[pid][emoji] = reactions_by_post[pid].get(emoji, 0) + 1
                    if lr["user_id"] == uid:
                        my_reaction_by_post[pid] = emoji

                comment_rows = conn.execute(
                    """
                    SELECT
                        c.id,
                        c.post_id,
                        c.body,
                        c.created_at,
                        u.id AS author_id,
                        u.username AS author_username,
                        u.full_name AS author_full_name,
                        u.avatar_url AS author_avatar_url
                    FROM post_comments c
                    JOIN users u ON u.id = c.author_id
                    WHERE c.post_id = ANY(%s)
                    ORDER BY c.created_at ASC, c.id ASC
                    """,
                    (post_ids,),
                ).fetchall()

                for c in comment_rows:
                    comments_by_post[c["post_id"]].append(
                        {
                            "id": c["id"],
                            "post_id": c["post_id"],
                            "body": c["body"],
                            "created_at": _to_utc_iso(c["created_at"]),
                            "author": {
                                "id": c["author_id"],
                                "username": c["author_username"],
                                "full_name": c["author_full_name"],
                                "avatar_url": c["author_avatar_url"] or "",
                            },
                        }
                    )

        posts = []
        for row in post_rows:
            pid = row["id"]
            rxn_counts = reactions_by_post.get(pid, {})
            my_rxn = my_reaction_by_post.get(pid)
            total_likes = sum(rxn_counts.values())
            posts.append(
                {
                    "id": pid,
                    "content": row["content"],
                    "image_url": row["image_url"] or "",
                    "visibility": row["visibility"] or "public",
                    "created_at": _to_utc_iso(row["created_at"]),
                    "author": {
                        "id": row["author_id"],
                        "username": row["author_username"],
                        "full_name": row["author_full_name"],
                        "avatar_url": row["author_avatar_url"] or "",
                    },
                    "reactions": rxn_counts,
                    "my_reaction": my_rxn,
                    "likes_count": total_likes,
                    "liked_by_me": my_rxn is not None,
                    "comments": comments_by_post.get(pid, []),
                }
            )

        return {
            "posts": posts,
            "page": safe_page,
            "page_size": safe_page_size,
            "total_count": total_count,
            "total_pages": total_pages,
            "has_prev": safe_page > 1,
            "has_next": safe_page < total_pages,
        }

    @router.post("/posts", status_code=201)
    async def create_post(request: Request, payload: CreatePostPayload):
        current_user = _require_user(request)
        post_write_limiter.check(f"create_post:{current_user['id']}")

        cleaned_content = payload.content.strip()
        if not cleaned_content:
            raise HTTPException(status_code=400, detail="Post content cannot be empty")

        safe_image_url = _sanitize_image_url(payload.image_url)
        visibility = "private" if payload.visibility == "private" else "public"

        def _insert_post_sync() -> dict:
            with get_db_fn() as conn:
                row = conn.execute(
                    """
                    INSERT INTO posts (author_id, content, image_url, visibility)
                    VALUES (%s, %s, %s, %s)
                    RETURNING id, content, image_url, visibility, created_at
                    """,
                    (current_user["id"], cleaned_content, safe_image_url, visibility),
                ).fetchone()
                log_activity(
                    conn,
                    user_id=current_user["id"],
                    action="post.created",
                    entity_type="post",
                    entity_id=row["id"],
                    metadata={
                        "visibility": visibility,
                        "has_image": bool(safe_image_url),
                    },
                )
                conn.commit()
                return row

        row = await asyncio.to_thread(_insert_post_sync)

        created_post = {
            "id": row["id"],
            "content": row["content"],
            "image_url": row["image_url"] or "",
            "visibility": row["visibility"] or "public",
            "created_at": _to_utc_iso(row["created_at"]),
            "author": {
                "id": current_user["id"],
                "username": current_user["username"],
                "full_name": current_user.get("full_name") or "",
                "avatar_url": current_user.get("avatar_url") or "",
            },
            "reactions": {},
            "my_reaction": None,
            "likes_count": 0,
            "liked_by_me": False,
            "comments": [],
        }

        if created_post["visibility"] == "public":
            await _emit({"type": "post_created", "post": created_post})

        return {"post": created_post}

    @router.post("/posts/{post_id}/react")
    async def react_to_post(request: Request, post_id: int, payload: ReactionPayload):
        current_user = _require_user(request)
        uid = current_user["id"]
        reaction_type = (payload.reaction_type or "❤️").strip()
        if reaction_type not in ALLOWED_REACTIONS:
            raise HTTPException(status_code=400, detail="Unsupported reaction")

        def _apply_reaction_sync() -> tuple[bool, dict, dict | None]:
            with get_db_fn() as conn:
                post = conn.execute(
                    "SELECT id, author_id, content, visibility FROM posts WHERE id = %s",
                    (post_id,),
                ).fetchone()
                if not post or not _can_view_post(conn, post, uid):
                    raise HTTPException(status_code=404, detail="Post not found")

                is_public = (post.get("visibility") or "public").strip().lower() == "public"

                deleted = conn.execute(
                    """
                    DELETE FROM post_likes
                    WHERE post_id = %s AND user_id = %s AND reaction_type = %s
                    RETURNING post_id
                    """,
                    (post_id, uid, reaction_type),
                ).fetchone()

                if not deleted:
                    conn.execute(
                        """
                        INSERT INTO post_likes (post_id, user_id, reaction_type)
                        VALUES (%s, %s, %s)
                        ON CONFLICT (post_id, user_id)
                        DO UPDATE SET reaction_type = EXCLUDED.reaction_type
                        """,
                        (post_id, uid, reaction_type),
                    )

                summary = build_post_reactions(conn, post_id, uid)
                log_activity(
                    conn,
                    user_id=uid,
                    action="post.reaction_toggled",
                    entity_type="post",
                    entity_id=post_id,
                    metadata={
                        "reaction_type": reaction_type,
                        "active_reaction": summary["my_reaction"],
                        "removed": bool(deleted),
                    },
                )

                notif = None
                if summary["my_reaction"]:
                    notif = create_notification_sync(
                        conn,
                        recipient_id=post["author_id"],
                        actor=current_user,
                        notif_type="post_reaction",
                        entity_type="post",
                        entity_id=post_id,
                        body=summary["my_reaction"],
                        metadata={
                            "emoji": summary["my_reaction"],
                            "post_snippet": (post.get("content") or "")[:60],
                        },
                    )

                conn.commit()
                return is_public, summary, notif

        async with reaction_locks[(post_id, uid)]:
            is_public, summary, notif = await asyncio.to_thread(_apply_reaction_sync)

        if is_public:
            await _emit(
                {
                    "type": "post_reaction_updated",
                    "post_id": post_id,
                    "user_id": uid,
                    "actor_id": uid,
                    "my_reaction": summary["my_reaction"],
                    "reactions": summary["reactions"],
                    "likes_count": summary["likes_count"],
                }
            )

        await emit_notification(broadcast_fn, notif)

        return summary

    @router.post("/posts/{post_id}/like")
    async def toggle_post_like(request: Request, post_id: int):
        current_user = _require_user(request)
        uid = current_user["id"]

        def _toggle_like_sync() -> tuple[bool, dict, dict | None]:
            with get_db_fn() as conn:
                post = conn.execute(
                    "SELECT id, author_id, content, visibility FROM posts WHERE id = %s",
                    (post_id,),
                ).fetchone()
                if not post or not _can_view_post(conn, post, uid):
                    raise HTTPException(status_code=404, detail="Post not found")

                is_public = (post.get("visibility") or "public").strip().lower() == "public"

                deleted = conn.execute(
                    """
                    DELETE FROM post_likes
                    WHERE post_id = %s AND user_id = %s
                    RETURNING post_id
                    """,
                    (post_id, uid),
                ).fetchone()

                if not deleted:
                    conn.execute(
                        """
                        INSERT INTO post_likes (post_id, user_id, reaction_type)
                        VALUES (%s, %s, '❤️')
                        ON CONFLICT (post_id, user_id)
                        DO UPDATE SET reaction_type = EXCLUDED.reaction_type
                        """,
                        (post_id, uid),
                    )

                summary = build_post_reactions(conn, post_id, uid)
                log_activity(
                    conn,
                    user_id=uid,
                    action="post.like_toggled",
                    entity_type="post",
                    entity_id=post_id,
                    metadata={
                        "active_reaction": summary["my_reaction"],
                        "removed": bool(deleted),
                    },
                )

                notif = None
                if summary["my_reaction"]:
                    notif = create_notification_sync(
                        conn,
                        recipient_id=post["author_id"],
                        actor=current_user,
                        notif_type="post_reaction",
                        entity_type="post",
                        entity_id=post_id,
                        body="❤️",
                        metadata={
                            "emoji": "❤️",
                            "post_snippet": (post.get("content") or "")[:60],
                        },
                    )

                conn.commit()
                return is_public, summary, notif

        async with reaction_locks[(post_id, uid)]:
            is_public, summary, notif = await asyncio.to_thread(_toggle_like_sync)

        if is_public:
            await _emit(
                {
                    "type": "post_reaction_updated",
                    "post_id": post_id,
                    "user_id": uid,
                    "actor_id": uid,
                    "my_reaction": summary["my_reaction"],
                    "reactions": summary["reactions"],
                    "likes_count": summary["likes_count"],
                }
            )

        await emit_notification(broadcast_fn, notif)

        return summary

    @router.post("/posts/{post_id}/comments", status_code=201)
    async def add_post_comment(
        request: Request, post_id: int, payload: CreateCommentPayload
    ):
        current_user = _require_user(request)
        uid = current_user["id"]
        comment_write_limiter.check(f"add_comment:{uid}")

        cleaned_body = payload.body.strip()
        if not cleaned_body:
            raise HTTPException(status_code=400, detail="Comment cannot be empty")

        def _insert_comment_sync() -> tuple[bool, dict, dict | None]:
            with get_db_fn() as conn:
                post = conn.execute(
                    "SELECT id, author_id, content, visibility FROM posts WHERE id = %s",
                    (post_id,),
                ).fetchone()
                if not post or not _can_view_post(conn, post, uid):
                    raise HTTPException(status_code=404, detail="Post not found")

                is_public = (post.get("visibility") or "public").strip().lower() == "public"

                row = conn.execute(
                    """
                    INSERT INTO post_comments (post_id, author_id, body)
                    VALUES (%s, %s, %s)
                    RETURNING id, post_id, body, created_at
                    """,
                    (post_id, uid, cleaned_body),
                ).fetchone()
                log_activity(
                    conn,
                    user_id=uid,
                    action="comment.added",
                    entity_type="comment",
                    entity_id=row["id"],
                    metadata={"post_id": post_id},
                )

                notif = create_notification_sync(
                    conn,
                    recipient_id=post["author_id"],
                    actor=current_user,
                    notif_type="post_comment",
                    entity_type="post",
                    entity_id=post_id,
                    body=cleaned_body[:120],
                    metadata={
                        "comment_id": row["id"],
                        "post_snippet": (post.get("content") or "")[:60],
                    },
                )

                conn.commit()
                return is_public, row, notif

        is_public, row, notif = await asyncio.to_thread(_insert_comment_sync)

        created_comment = {
            "id": row["id"],
            "post_id": row["post_id"],
            "body": row["body"],
            "created_at": _to_utc_iso(row["created_at"]),
            "author": {
                "id": current_user["id"],
                "username": current_user["username"],
                "full_name": current_user.get("full_name") or "",
                "avatar_url": current_user.get("avatar_url") or "",
            },
        }

        if is_public:
            await _emit(
                {
                    "type": "post_comment_added",
                    "post_id": post_id,
                    "comment": created_comment,
                }
            )

        await emit_notification(broadcast_fn, notif)

        return {"comment": created_comment}

    @router.patch("/posts/{post_id}")
    async def update_post(request: Request, post_id: int, payload: UpdatePostPayload):
        current_user = _require_user(request)
        uid = current_user["id"]

        def _update_post_sync() -> tuple[str, str]:
            with get_db_fn() as conn:
                post = conn.execute(
                    "SELECT id, author_id, content, visibility FROM posts WHERE id = %s",
                    (post_id,),
                ).fetchone()
                if not post:
                    raise HTTPException(status_code=404, detail="Post not found")
                if post["author_id"] != uid:
                    raise HTTPException(
                        status_code=403, detail="You can only edit your own posts"
                    )

                next_content = (
                    payload.content.strip()
                    if payload.content is not None
                    else post["content"]
                )
                if not next_content:
                    raise HTTPException(
                        status_code=400, detail="Post content cannot be empty"
                    )

                next_visibility = (
                    payload.visibility
                    if payload.visibility in ("public", "private")
                    else (post["visibility"] or "public")
                )

                conn.execute(
                    """
                    UPDATE posts
                    SET content = %s, visibility = %s
                    WHERE id = %s AND author_id = %s
                    """,
                    (next_content, next_visibility, post_id, uid),
                )
                log_activity(
                    conn,
                    user_id=uid,
                    action="post.updated",
                    entity_type="post",
                    entity_id=post_id,
                    metadata={
                        "visibility": next_visibility,
                        "visibility_changed": next_visibility != (post.get("visibility") or "public"),
                    },
                )
                conn.commit()
                return next_content, next_visibility

        next_content, next_visibility = await asyncio.to_thread(_update_post_sync)

        if next_visibility == "public":
            await _emit(
                {
                    "type": "post_updated",
                    "id": post_id,
                    "content": next_content,
                    "visibility": next_visibility,
                }
            )
        else:
            await _emit({"type": "post_deleted", "post_id": post_id})

        return {
            "id": post_id,
            "content": next_content,
            "visibility": next_visibility,
        }

    @router.delete("/posts/{post_id}")
    async def delete_post(request: Request, post_id: int):
        current_user = _require_user(request)
        uid = current_user["id"]

        def _delete_post_sync() -> bool:
            with get_db_fn() as conn:
                post = conn.execute(
                    "SELECT id, author_id, visibility FROM posts WHERE id = %s",
                    (post_id,),
                ).fetchone()
                if not post:
                    raise HTTPException(status_code=404, detail="Post not found")
                if post["author_id"] != uid:
                    raise HTTPException(
                        status_code=403, detail="You can only delete your own posts"
                    )

                is_public = (post.get("visibility") or "public").strip().lower() == "public"

                conn.execute("DELETE FROM post_comments WHERE post_id = %s", (post_id,))
                conn.execute("DELETE FROM post_likes WHERE post_id = %s", (post_id,))
                conn.execute(
                    "DELETE FROM posts WHERE id = %s AND author_id = %s", (post_id, uid)
                )
                log_activity(
                    conn,
                    user_id=uid,
                    action="post.deleted",
                    entity_type="post",
                    entity_id=post_id,
                    metadata={"was_public": is_public},
                )
                conn.commit()
                return is_public

        is_public = await asyncio.to_thread(_delete_post_sync)

        if is_public:
            await _emit({"type": "post_deleted", "post_id": post_id})

        return {"deleted": True, "post_id": post_id}

    @router.patch("/posts/{post_id}/comments/{comment_id}")
    async def update_comment(
        request: Request,
        post_id: int,
        comment_id: int,
        payload: CreateCommentPayload,
    ):
        current_user = _require_user(request)
        uid = current_user["id"]
        cleaned_body = payload.body.strip()
        if not cleaned_body:
            raise HTTPException(status_code=400, detail="Comment cannot be empty")

        def _update_comment_sync() -> bool:
            with get_db_fn() as conn:
                post = conn.execute(
                    "SELECT id, visibility FROM posts WHERE id = %s",
                    (post_id,),
                ).fetchone()
                comment = conn.execute(
                    """
                    SELECT id, post_id, author_id
                    FROM post_comments
                    WHERE id = %s AND post_id = %s
                    """,
                    (comment_id, post_id),
                ).fetchone()
                if not comment:
                    raise HTTPException(status_code=404, detail="Comment not found")
                if comment["author_id"] != uid:
                    raise HTTPException(
                        status_code=403, detail="You can only edit your own comments"
                    )

                is_public = bool(
                    post
                    and (post.get("visibility") or "public").strip().lower() == "public"
                )

                conn.execute(
                    """
                    UPDATE post_comments
                    SET body = %s
                    WHERE id = %s AND post_id = %s AND author_id = %s
                    """,
                    (cleaned_body, comment_id, post_id, uid),
                )
                log_activity(
                    conn,
                    user_id=uid,
                    action="comment.updated",
                    entity_type="comment",
                    entity_id=comment_id,
                    metadata={"post_id": post_id},
                )
                conn.commit()
                return is_public

        is_public = await asyncio.to_thread(_update_comment_sync)

        if is_public:
            await _emit(
                {
                    "type": "post_comment_updated",
                    "post_id": post_id,
                    "comment_id": comment_id,
                    "body": cleaned_body,
                }
            )

        return {"id": comment_id, "post_id": post_id, "body": cleaned_body}

    @router.delete("/posts/{post_id}/comments/{comment_id}")
    async def delete_comment(request: Request, post_id: int, comment_id: int):
        current_user = _require_user(request)
        uid = current_user["id"]

        def _delete_comment_sync() -> bool:
            with get_db_fn() as conn:
                post = conn.execute(
                    "SELECT id, visibility FROM posts WHERE id = %s",
                    (post_id,),
                ).fetchone()
                comment = conn.execute(
                    """
                    SELECT id, post_id, author_id
                    FROM post_comments
                    WHERE id = %s AND post_id = %s
                    """,
                    (comment_id, post_id),
                ).fetchone()
                if not comment:
                    raise HTTPException(status_code=404, detail="Comment not found")
                if comment["author_id"] != uid:
                    raise HTTPException(
                        status_code=403, detail="You can only delete your own comments"
                    )

                is_public = bool(
                    post
                    and (post.get("visibility") or "public").strip().lower() == "public"
                )

                conn.execute(
                    """
                    DELETE FROM post_comments
                    WHERE id = %s AND post_id = %s AND author_id = %s
                    """,
                    (comment_id, post_id, uid),
                )
                log_activity(
                    conn,
                    user_id=uid,
                    action="comment.deleted",
                    entity_type="comment",
                    entity_id=comment_id,
                    metadata={"post_id": post_id},
                )
                conn.commit()
                return is_public

        is_public = await asyncio.to_thread(_delete_comment_sync)

        if is_public:
            await _emit(
                {
                    "type": "post_comment_deleted",
                    "post_id": post_id,
                    "comment_id": comment_id,
                }
            )

        return {"deleted": True, "post_id": post_id, "comment_id": comment_id}

    return router