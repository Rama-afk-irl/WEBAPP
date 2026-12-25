from collections import defaultdict, deque
import os
import time
from typing import Callable
from urllib.parse import urlencode

import psycopg
from fastapi import APIRouter, File, Form, Header, HTTPException, Request, UploadFile
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse
from fastapi.templating import Jinja2Templates

from friends_service import (
    are_friends,
    get_accepted_friend_ids,
    get_mutual_counts_batch,
    get_mutual_friends,
    get_people_you_may_know,
    get_upcoming_notifications,
)

try:
    from psycopg_pool import PoolTimeout
except ImportError:  # pragma: no cover
    PoolTimeout = Exception

DB_CONN_ERRORS = (
    psycopg.OperationalError,
    psycopg.InterfaceError,
    PoolTimeout,
    OSError,
)


def _offline_http_error(exc: Exception) -> HTTPException:
    return HTTPException(
        status_code=503,
        detail="Database temporarily unavailable (offline)",
    )


class _FriendRateLimiter:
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


def build_social_router(
    *,
    get_db_fn: Callable,
    get_current_user_fn: Callable,
    templates: Jinja2Templates,
    upload_avatar_fn: Callable,
) -> APIRouter:
    router = APIRouter()
    friend_req_limiter = _FriendRateLimiter(max_requests=25, window_seconds=60)
    profile_update_limiter = _FriendRateLimiter(max_requests=15, window_seconds=60)

    @router.get("/dashboard", response_class=HTMLResponse)
    def dashboard(
        request: Request,
        q: str = "",
        msg: str = "",
        err: str = "",
        section: str = "feed",
    ):
        try:
            current_user = get_current_user_fn(request)
            if not current_user:
                return RedirectResponse(url="/", status_code=302)

            uid = current_user["id"]
            with get_db_fn() as conn:
                incoming_requests = conn.execute(
                    """
                    SELECT fr.id AS request_id, u.id AS user_id, u.username, u.full_name, u.city, u.avatar_url
                    FROM friend_requests fr
                    JOIN users u ON u.id = fr.sender_id
                    WHERE fr.receiver_id = %s AND fr.status = 'pending'
                    ORDER BY fr.created_at DESC
                    """,
                    (uid,),
                ).fetchall()

                outgoing_requests = conn.execute(
                    """
                    SELECT fr.id AS request_id, u.id AS user_id, u.username, u.full_name, u.avatar_url
                    FROM friend_requests fr
                    JOIN users u ON u.id = fr.receiver_id
                    WHERE fr.sender_id = %s AND fr.status = 'pending'
                    ORDER BY fr.created_at DESC
                    """,
                    (uid,),
                ).fetchall()

                friends_rows = conn.execute(
                    """
                    SELECT u.id, u.username, u.full_name, u.city, u.date_of_birth, u.anniversary_date, u.avatar_url
                    FROM friend_requests fr
                    JOIN users u ON u.id = CASE
                        WHEN fr.sender_id = %s THEN fr.receiver_id
                        ELSE fr.sender_id
                    END
                    WHERE fr.status = 'accepted'
                      AND (fr.sender_id = %s OR fr.receiver_id = %s)
                    ORDER BY u.username ASC
                    """,
                    (uid, uid, uid),
                ).fetchall()

                my_friend_ids = {f["id"] for f in friends_rows}
                search_term = q.strip()
                if search_term:
                    like_term = f"%{search_term}%"
                    people = conn.execute(
                        """
                        SELECT id, username, full_name, city, avatar_url
                        FROM users
                        WHERE id != %s AND (username ILIKE %s OR full_name ILIKE %s)
                        ORDER BY username ASC
                        LIMIT 20
                        """,
                        (uid, like_term, like_term),
                    ).fetchall()
                else:
                    people = conn.execute(
                        """
                        SELECT id, username, full_name, city, avatar_url
                        FROM users
                        WHERE id != %s
                        ORDER BY id DESC
                        LIMIT 10
                        """,
                        (uid,),
                    ).fetchall()

                batch_target_ids = [f["id"] for f in friends_rows] + [
                    p["id"] for p in people
                ]
                mutual_counts_map = get_mutual_counts_batch(
                    conn, uid, my_friend_ids, batch_target_ids
                )

                friends = [
                    {
                        **dict(f),
                        "mutual_count": mutual_counts_map.get(f["id"], 0),
                    }
                    for f in friends_rows
                ]

                notifications = get_upcoming_notifications(friends, days_ahead=7)
                show_celebration_popup = bool(
                    request.session.pop("show_celebration_popup", False)
                )

                friend_ids = my_friend_ids
                incoming_ids = {r["user_id"] for r in incoming_requests}
                outgoing_ids = {r["user_id"] for r in outgoing_requests}

                directory = []
                for person in people:
                    pid = person["id"]
                    if pid in friend_ids:
                        relation = "friend"
                    elif pid in incoming_ids:
                        relation = "incoming"
                    elif pid in outgoing_ids:
                        relation = "outgoing"
                    else:
                        relation = "none"

                    directory.append(
                        {
                            **dict(person),
                            "relation": relation,
                            "mutual_count": mutual_counts_map.get(pid, 0),
                        }
                    )

            clean_section = (section or "feed").strip().lower()
            if clean_section not in {"feed", "profile", "settings"}:
                clean_section = "feed"

            return templates.TemplateResponse(
                request,
                "dashboard.html",
                context={
                    "user": current_user,
                    "friends": friends,
                    "notifications": notifications,
                    "show_celebration_popup": show_celebration_popup,
                    "incoming_requests": incoming_requests,
                    "outgoing_requests": outgoing_requests,
                    "directory": directory,
                    "search_query": search_term,
                    "section": clean_section,
                    "msg": msg,
                    "err": err,
                    "frontend_url": os.getenv(
                        "FRONTEND_URL", ""
                    ).rstrip("/"),
                },
            )
        except DB_CONN_ERRORS:
            return HTMLResponse(
                content=(
                    "<h3>Offline / Database Unavailable</h3>"
                    "<p>Cannot reach the database right now. If you visited this page before, "
                    "reload once your Service Worker is active.</p>"
                ),
                status_code=503,
            )

    @router.post("/profile/update")
    async def update_profile(
        request: Request,
        full_name: str = Form(""),
        email: str = Form(""),
        phone: str = Form(""),
        date_of_birth: str = Form(""),
        anniversary_date: str = Form(""),
        city: str = Form(""),
        favorite_food: str = Form(""),
        hobbies: str = Form(""),
        bio: str = Form(""),
        avatar: UploadFile | None = File(None),
        x_client_platform: str | None = Header(default=None, alias="X-Client-Platform"),
    ):
        current_user = get_current_user_fn(request)
        if not current_user:
            if x_client_platform == "mobile" or "application/json" in request.headers.get(
                "accept", ""
            ):
                return JSONResponse({"detail": "Authentication required"}, status_code=401)
            return RedirectResponse(url="/", status_code=302)

        if not profile_update_limiter.allow(f"profile:{current_user['id']}"):
            detail = "Too many profile updates. Please wait a minute and try again."
            if x_client_platform == "mobile" or "application/json" in request.headers.get(
                "accept", ""
            ):
                return JSONResponse({"detail": detail}, status_code=429)
            return RedirectResponse(
                url=f"/dashboard?section=profile&err={urlencode({'': detail})[1:]}",
                status_code=303,
            )

        avatar_url, upload_err = await upload_avatar_fn(current_user["id"], avatar)
        if upload_err:
            if x_client_platform == "mobile" or "application/json" in request.headers.get(
                "accept", ""
            ):
                return JSONResponse({"detail": upload_err}, status_code=400)
            return RedirectResponse(
                url=f"/dashboard?section=profile&err={urlencode({'': upload_err})[1:]}",
                status_code=303,
            )

        clean_full_name = full_name.strip()[:120]
        clean_email = email.strip()[:160]
        clean_phone = phone.strip()[:30]
        clean_dob = date_of_birth.strip()[:20]
        clean_anniversary = anniversary_date.strip()[:20]
        clean_city = city.strip()[:80]
        clean_food = favorite_food.strip()[:120]
        clean_hobbies = hobbies.strip()[:200]
        clean_bio = bio.strip()[:600]
        final_avatar_url = (
            avatar_url if avatar_url else (current_user.get("avatar_url") or "")
        )

        try:
            with get_db_fn() as conn:
                conn.execute(
                    """
                    UPDATE users
                    SET full_name = %s,
                        email = %s,
                        phone = %s,
                        date_of_birth = %s,
                        anniversary_date = %s,
                        city = %s,
                        favorite_food = %s,
                        hobbies = %s,
                        bio = %s,
                        avatar_url = %s
                    WHERE id = %s
                    """,
                    (
                        clean_full_name,
                        clean_email,
                        clean_phone,
                        clean_dob,
                        clean_anniversary,
                        clean_city,
                        clean_food,
                        clean_hobbies,
                        clean_bio,
                        final_avatar_url,
                        current_user["id"],
                    ),
                )
                conn.commit()
        except DB_CONN_ERRORS as exc:
            raise _offline_http_error(exc) from exc

        if x_client_platform == "mobile" or "application/json" in request.headers.get(
            "accept", ""
        ):
            return JSONResponse(
                {
                    "ok": True,
                    "message": "Profile details saved successfully",
                    "user": {
                        "id": current_user["id"],
                        "username": current_user["username"],
                        "full_name": clean_full_name,
                        "email": clean_email,
                        "phone": clean_phone,
                        "date_of_birth": clean_dob,
                        "anniversary_date": clean_anniversary,
                        "city": clean_city,
                        "favorite_food": clean_food,
                        "hobbies": clean_hobbies,
                        "bio": clean_bio,
                        "avatar_url": final_avatar_url,
                    },
                }
            )

        return RedirectResponse(
            url="/dashboard?section=profile&msg=Profile+details+saved+successfully",
            status_code=303,
        )

    @router.post("/friends/request/{target_user_id}")
    def send_friend_request(request: Request, target_user_id: int):
        current_user = get_current_user_fn(request)
        if not current_user:
            return RedirectResponse(url="/", status_code=302)

        uid = current_user["id"]
        if not friend_req_limiter.allow(f"friend_req:{uid}"):
            return RedirectResponse(
                url="/dashboard?section=profile&err=Too+many+friend+requests.+Please+wait+a+minute.",
                status_code=303,
            )

        if uid == target_user_id:
            return RedirectResponse(
                url="/dashboard?section=profile&err=You+cannot+add+yourself+as+a+friend",
                status_code=303,
            )

        try:
            with get_db_fn() as conn:
                target = conn.execute(
                    "SELECT id FROM users WHERE id = %s", (target_user_id,)
                ).fetchone()
                if not target:
                    return RedirectResponse(
                        url="/dashboard?section=profile&err=User+not+found",
                        status_code=303,
                    )

                existing = conn.execute(
                    """
                    SELECT id, status, sender_id FROM friend_requests
                    WHERE (sender_id = %s AND receiver_id = %s)
                       OR (sender_id = %s AND receiver_id = %s)
                    """,
                    (uid, target_user_id, target_user_id, uid),
                ).fetchone()

                if existing:
                    if (
                        existing["status"] == "pending"
                        and existing["sender_id"] == target_user_id
                    ):
                        conn.execute(
                            "UPDATE friend_requests SET status = 'accepted' WHERE id = %s",
                            (existing["id"],),
                        )
                        conn.commit()
                        return RedirectResponse(
                            url="/dashboard?section=profile&msg=Friend+request+accepted",
                            status_code=303,
                        )
                    return RedirectResponse(
                        url="/dashboard?section=profile&err=Friend+request+already+exists",
                        status_code=303,
                    )

                conn.execute(
                    """
                    INSERT INTO friend_requests (sender_id, receiver_id, status)
                    VALUES (%s, %s, 'pending')
                    """,
                    (uid, target_user_id),
                )
                conn.commit()
        except DB_CONN_ERRORS as exc:
            raise _offline_http_error(exc) from exc

        return RedirectResponse(
            url="/dashboard?section=profile&msg=Friend+request+sent", status_code=303
        )

    @router.post("/friends/accept/{request_id}")
    def accept_friend_request(request: Request, request_id: int):
        current_user = get_current_user_fn(request)
        if not current_user:
            return RedirectResponse(url="/", status_code=302)

        if not friend_req_limiter.allow(f"friend_act:{current_user['id']}"):
            return RedirectResponse(
                url="/dashboard?section=profile&err=Too+many+friend+actions.+Please+wait+a+minute.",
                status_code=303,
            )

        try:
            with get_db_fn() as conn:
                cur = conn.execute(
                    """
                    UPDATE friend_requests
                    SET status = 'accepted'
                    WHERE id = %s AND receiver_id = %s AND status = 'pending'
                    """,
                    (request_id, current_user["id"]),
                )
                conn.commit()
        except DB_CONN_ERRORS as exc:
            raise _offline_http_error(exc) from exc

        if cur.rowcount == 0:
            return RedirectResponse(
                url="/dashboard?section=profile&err=Friend+request+not+found+or+already+handled",
                status_code=303,
            )

        return RedirectResponse(
            url="/dashboard?section=profile&msg=Friend+request+accepted", status_code=303
        )

    @router.post("/friends/decline/{request_id}")
    def decline_friend_request(request: Request, request_id: int):
        current_user = get_current_user_fn(request)
        if not current_user:
            return RedirectResponse(url="/", status_code=302)

        if not friend_req_limiter.allow(f"friend_act:{current_user['id']}"):
            return RedirectResponse(
                url="/dashboard?section=profile&err=Too+many+friend+actions.+Please+wait+a+minute.",
                status_code=303,
            )

        try:
            with get_db_fn() as conn:
                conn.execute(
                    """
                    DELETE FROM friend_requests
                    WHERE id = %s AND (receiver_id = %s OR sender_id = %s)
                    """,
                    (request_id, current_user["id"], current_user["id"]),
                )
                conn.commit()
        except DB_CONN_ERRORS as exc:
            raise _offline_http_error(exc) from exc

        return RedirectResponse(
            url="/dashboard?section=profile&msg=Request+removed", status_code=303
        )

    @router.post("/friends/remove/{friend_user_id}")
    def remove_friend(request: Request, friend_user_id: int):
        current_user = get_current_user_fn(request)
        if not current_user:
            return RedirectResponse(url="/", status_code=302)

        uid = current_user["id"]
        if not friend_req_limiter.allow(f"friend_act:{uid}"):
            return RedirectResponse(
                url="/dashboard?section=profile&err=Too+many+friend+actions.+Please+wait+a+minute.",
                status_code=303,
            )

        try:
            with get_db_fn() as conn:
                conn.execute(
                    """
                    DELETE FROM friend_requests
                    WHERE (sender_id = %s AND receiver_id = %s)
                       OR (sender_id = %s AND receiver_id = %s)
                    """,
                    (uid, friend_user_id, friend_user_id, uid),
                )
                conn.commit()
        except DB_CONN_ERRORS as exc:
            raise _offline_http_error(exc) from exc

        return RedirectResponse(
            url="/dashboard?section=profile&msg=Friend+removed", status_code=303
        )

    @router.get("/friend/{friend_username}", response_class=HTMLResponse)
    def view_friend_profile(request: Request, friend_username: str):
        try:
            current_user = get_current_user_fn(request)
            if not current_user:
                return RedirectResponse(url="/", status_code=302)

            uid = current_user["id"]
            with get_db_fn() as conn:
                friend = conn.execute(
                    "SELECT * FROM users WHERE username = %s", (friend_username,)
                ).fetchone()
                if not friend:
                    return RedirectResponse(
                        url="/dashboard?section=profile&err=User+not+found",
                        status_code=303,
                    )

                fid = friend["id"]
                is_self = fid == uid
                is_friend = is_self or are_friends(conn, uid, fid)

                relation = "self" if is_self else ("friend" if is_friend else "none")
                pending_request_id = None

                if not is_friend:
                    req_row = conn.execute(
                        """
                        SELECT id, sender_id, receiver_id, status
                        FROM friend_requests
                        WHERE (sender_id = %s AND receiver_id = %s)
                           OR (sender_id = %s AND receiver_id = %s)
                        ORDER BY id DESC
                        LIMIT 1
                        """,
                        (uid, fid, fid, uid),
                    ).fetchone()
                    if req_row and req_row["status"] == "pending":
                        pending_request_id = req_row["id"]
                        relation = (
                            "outgoing" if req_row["sender_id"] == uid else "incoming"
                        )

                mutual_friends = get_mutual_friends(conn, uid, fid)

            return templates.TemplateResponse(
                request,
                "friend_profile.html",
                context={
                    "user": current_user,
                    "friend": friend,
                    "mutual_friends": mutual_friends,
                    "is_friend": is_friend,
                    "is_self": is_self,
                    "relation": relation,
                    "pending_request_id": pending_request_id,
                    "frontend_url": os.getenv(
                        "FRONTEND_URL", ""
                    ).rstrip("/"),
                },
            )
        except DB_CONN_ERRORS:
            return HTMLResponse(
                content=(
                    "<h3>Offline / Database Unavailable</h3>"
                    "<p>Cannot reach the database right now. If you visited this page before, "
                    "reload once your Service Worker is active.</p>"
                ),
                status_code=503,
            )

    @router.get("/api/users/{target_username}")
    def get_user_profile_api(request: Request, target_username: str):
        current_user = get_current_user_fn(request)
        if not current_user:
            raise HTTPException(status_code=401, detail="Authentication required")

        uid = current_user["id"]
        try:
            with get_db_fn() as conn:
                target = conn.execute(
                    "SELECT * FROM users WHERE username = %s",
                    (target_username.strip(),),
                ).fetchone()
                if not target:
                    raise HTTPException(status_code=404, detail="User not found")

                tid = target["id"]
                is_self = tid == uid
                is_friend = is_self or are_friends(conn, uid, tid)

                relation = "self" if is_self else ("friends" if is_friend else "none")
                request_id = None

                if not is_friend:
                    req_row = conn.execute(
                        """
                        SELECT id, sender_id, status
                        FROM friend_requests
                        WHERE (sender_id = %s AND receiver_id = %s)
                           OR (sender_id = %s AND receiver_id = %s)
                        ORDER BY id DESC
                        LIMIT 1
                        """,
                        (uid, tid, tid, uid),
                    ).fetchone()
                    if req_row and req_row["status"] == "pending":
                        request_id = req_row["id"]
                        relation = (
                            "outgoing_pending"
                            if req_row["sender_id"] == uid
                            else "incoming_pending"
                        )

                mutuals = get_mutual_friends(conn, uid, tid)
        except DB_CONN_ERRORS as exc:
            raise _offline_http_error(exc) from exc

        return {
            "id": target["id"],
            "username": target["username"],
            "full_name": target.get("full_name") or "",
            "avatar_url": target.get("avatar_url") or "",
            "city": target.get("city") or "",
            "bio": target.get("bio") or "",
            "email": (target.get("email") or "") if is_friend else "",
            "phone": (target.get("phone") or "") if is_friend else "",
            "favorite_food": (target.get("favorite_food") or "") if is_friend else "",
            "hobbies": (target.get("hobbies") or "") if is_friend else "",
            "date_of_birth": (target.get("date_of_birth") or "") if is_friend else "",
            "anniversary_date": (target.get("anniversary_date") or "") if is_friend else "",
            "is_friend": is_friend,
            "is_self": is_self,
            "relation": relation,
            "request_id": request_id,
            "mutual_friends": [
                {
                    "id": m["id"],
                    "username": m["username"],
                    "full_name": m.get("full_name") or "",
                    "city": m.get("city") or "",
                    "avatar_url": m.get("avatar_url") or "",
                }
                for m in mutuals
            ],
        }

    @router.get("/api/friends/search")
    def search_friends_api(request: Request, q: str = ""):
        current_user = get_current_user_fn(request)
        if not current_user:
            raise HTTPException(status_code=401, detail="Authentication required")

        uid = current_user["id"]
        term = q.strip()[:100]
        like_pattern = f"%{term}%"

        try:
            with get_db_fn() as conn:
                rows = conn.execute(
                    """
                    SELECT DISTINCT ON (u.id)
                        u.id,
                        u.username,
                        u.full_name,
                        u.city,
                        u.avatar_url,
                        fr.id AS request_id,
                        fr.sender_id,
                        fr.receiver_id,
                        fr.status
                    FROM users u
                    LEFT JOIN friend_requests fr
                    ON (fr.sender_id = %s AND fr.receiver_id = u.id)
                    OR (fr.receiver_id = %s AND fr.sender_id = u.id)
                    WHERE u.id != %s
                    AND (
                        %s = ''
                        OR u.username ILIKE %s
                        OR COALESCE(u.full_name, '') ILIKE %s
                        OR COALESCE(u.city, '') ILIKE %s
                    )
                    ORDER BY u.id ASC, fr.id DESC NULLS LAST
                    LIMIT 20
                    """,
                    (uid, uid, uid, term, like_pattern, like_pattern, like_pattern),
                ).fetchall()
        except DB_CONN_ERRORS as exc:
            raise _offline_http_error(exc) from exc

        results = []
        for r in rows:
            if r["status"] == "accepted":
                relation = "friends"
            elif r["status"] == "pending" and r["sender_id"] == uid:
                relation = "outgoing_pending"
            elif r["status"] == "pending" and r["receiver_id"] == uid:
                relation = "incoming_pending"
            else:
                relation = "none"

            results.append(
                {
                    "id": r["id"],
                    "username": r["username"],
                    "full_name": r["full_name"] or "",
                    "city": r["city"] or "",
                    "avatar_url": r["avatar_url"] or "",
                    "relation": relation,
                    "request_id": r["request_id"],
                }
            )

        return {"results": results}

    @router.post("/api/friends/request/{target_id}")
    def send_friend_request_api(request: Request, target_id: int):
        current_user = get_current_user_fn(request)
        if not current_user:
            raise HTTPException(status_code=401, detail="Authentication required")

        uid = current_user["id"]
        if not friend_req_limiter.allow(f"friend_req:{uid}"):
            raise HTTPException(
                status_code=429,
                detail="Too many friend requests. Please wait a minute and try again.",
            )

        if uid == target_id:
            raise HTTPException(status_code=400, detail="Cannot add yourself")

        try:
            with get_db_fn() as conn:
                target = conn.execute(
                    "SELECT id FROM users WHERE id = %s", (target_id,)
                ).fetchone()
                if not target:
                    raise HTTPException(status_code=404, detail="User not found")

                existing = conn.execute(
                    """
                    SELECT id, status FROM friend_requests
                    WHERE (sender_id = %s AND receiver_id = %s)
                       OR (sender_id = %s AND receiver_id = %s)
                    """,
                    (uid, target_id, target_id, uid),
                ).fetchone()

                if existing:
                    return {"status": existing["status"]}

                conn.execute(
                    """
                    INSERT INTO friend_requests (sender_id, receiver_id, status)
                    VALUES (%s, %s, 'pending')
                    """,
                    (uid, target_id),
                )
                conn.commit()
        except DB_CONN_ERRORS as exc:
            raise _offline_http_error(exc) from exc

        return {"status": "outgoing_pending"}

    @router.post("/api/friends/accept/{request_id}")
    def accept_friend_request_api(request: Request, request_id: int):
        current_user = get_current_user_fn(request)
        if not current_user:
            raise HTTPException(status_code=401, detail="Authentication required")

        if not friend_req_limiter.allow(f"friend_act:{current_user['id']}"):
            raise HTTPException(
                status_code=429,
                detail="Too many friend actions. Please wait a minute and try again.",
            )

        try:
            with get_db_fn() as conn:
                cur = conn.execute(
                    """
                    UPDATE friend_requests
                    SET status = 'accepted'
                    WHERE id = %s AND receiver_id = %s AND status = 'pending'
                    """,
                    (request_id, current_user["id"]),
                )
                conn.commit()
        except DB_CONN_ERRORS as exc:
            raise _offline_http_error(exc) from exc

        if cur.rowcount == 0:
            raise HTTPException(
                status_code=404, detail="Pending friend request not found"
            )

        return {"status": "friends"}

    @router.post("/api/friends/decline/{request_id}")
    def decline_friend_request_api(request: Request, request_id: int):
        current_user = get_current_user_fn(request)
        if not current_user:
            raise HTTPException(status_code=401, detail="Authentication required")

        if not friend_req_limiter.allow(f"friend_act:{current_user['id']}"):
            raise HTTPException(
                status_code=429,
                detail="Too many friend actions. Please wait a minute and try again.",
            )

        try:
            with get_db_fn() as conn:
                conn.execute(
                    """
                    DELETE FROM friend_requests
                    WHERE id = %s AND (receiver_id = %s OR sender_id = %s)
                    """,
                    (request_id, current_user["id"], current_user["id"]),
                )
                conn.commit()
        except DB_CONN_ERRORS as exc:
            raise _offline_http_error(exc) from exc

        return {"status": "none"}

    @router.get("/api/me/session-bootstrap")
    def get_session_bootstrap(request: Request):
        current_user = get_current_user_fn(request)
        if not current_user:
            raise HTTPException(status_code=401, detail="Authentication required")

        uid = current_user["id"]
        try:
            with get_db_fn() as conn:
                friends_rows = conn.execute(
                    """
                    SELECT u.id, u.username, u.full_name, u.date_of_birth, u.anniversary_date, u.avatar_url
                    FROM friend_requests fr
                    JOIN users u ON u.id = CASE
                        WHEN fr.sender_id = %s THEN fr.receiver_id
                        ELSE fr.sender_id
                    END
                    WHERE fr.status = 'accepted'
                      AND (fr.sender_id = %s OR fr.receiver_id = %s)
                    """,
                    (uid, uid, uid),
                ).fetchall()
        except DB_CONN_ERRORS as exc:
            raise _offline_http_error(exc) from exc

        friends = [dict(f) for f in friends_rows]
        notifications = get_upcoming_notifications(friends, days_ahead=7)
        show_celebration_popup = bool(
            request.session.pop("show_celebration_popup", False)
        )

        return {
            "user": {
                "id": current_user["id"],
                "username": current_user["username"],
                "auth_provider": current_user.get("auth_provider") or "local",
                "full_name": current_user.get("full_name") or "",
                "email": current_user.get("email") or "",
                "phone": current_user.get("phone") or "",
                "date_of_birth": current_user.get("date_of_birth") or "",
                "anniversary_date": current_user.get("anniversary_date") or "",
                "city": current_user.get("city") or "",
                "favorite_food": current_user.get("favorite_food") or "",
                "hobbies": current_user.get("hobbies") or "",
                "bio": current_user.get("bio") or "",
                "avatar_url": current_user.get("avatar_url") or "",
            },
            "notifications": notifications,
            "show_celebration_popup": show_celebration_popup,
        }

    @router.get("/api/friends/suggestions")
    def get_friend_suggestions(request: Request):
        current_user = get_current_user_fn(request)
        if not current_user:
            raise HTTPException(status_code=401, detail="Authentication required")

        current_id = current_user["id"]
        try:
            with get_db_fn() as conn:
                suggestions = get_people_you_may_know(conn, current_id, limit=20)
                if not suggestions:
                    return {"results": []}

                candidate_ids = [row["id"] for row in suggestions]
                pending_rows = conn.execute(
                    """
                    SELECT id, sender_id, receiver_id, status
                    FROM friend_requests
                    WHERE (sender_id = %s AND receiver_id = ANY(%s))
                       OR (receiver_id = %s AND sender_id = ANY(%s))
                    """,
                    (current_id, candidate_ids, current_id, candidate_ids),
                ).fetchall()

                pending_by_other: dict[int, tuple[str, int]] = {}
                for pr in pending_rows:
                    if pr["status"] == "pending":
                        if pr["sender_id"] == current_id:
                            pending_by_other[pr["receiver_id"]] = (
                                "outgoing_pending",
                                pr["id"],
                            )
                        else:
                            pending_by_other[pr["sender_id"]] = (
                                "incoming_pending",
                                pr["id"],
                            )

                enriched = []
                for person in suggestions:
                    rel, req_id = pending_by_other.get(person["id"], ("none", None))
                    item = dict(person)
                    item["relation"] = rel
                    item["request_id"] = req_id
                    enriched.append(item)
        except DB_CONN_ERRORS as exc:
            raise _offline_http_error(exc) from exc

        return {"results": enriched}

    @router.get("/api/friends/requests/incoming")
    def list_incoming_friend_requests(request: Request):
        current_user = get_current_user_fn(request)
        if not current_user:
            raise HTTPException(status_code=401, detail="Authentication required")

        rows = []
        try:
            with get_db_fn() as conn:
                db_rows = conn.execute(
                    """
                    SELECT
                        fr.id AS request_id,
                        u.id,
                        u.username,
                        u.full_name,
                        u.avatar_url,
                        u.city
                    FROM friend_requests fr
                    JOIN users u ON u.id = fr.sender_id
                    WHERE fr.receiver_id = %s AND fr.status = 'pending'
                    ORDER BY fr.id DESC
                    """,
                    (current_user["id"],),
                ).fetchall()

                for r in db_rows:
                    rows.append(
                        {
                            "id": r["id"],
                            "username": r["username"],
                            "full_name": r["full_name"] or "",
                            "avatar_url": r["avatar_url"] or "",
                            "city": r["city"] or "",
                            "relation": "incoming_pending",
                            "request_id": r["request_id"],
                        }
                    )
        except DB_CONN_ERRORS as exc:
            raise _offline_http_error(exc) from exc

        return {"results": rows}

    @router.get("/api/friends")
    def list_friends_api(request: Request):
        current_user = get_current_user_fn(request)
        if not current_user:
            raise HTTPException(status_code=401, detail="Authentication required")

        uid = current_user["id"]
        try:
            with get_db_fn() as conn:
                friends_rows = conn.execute(
                    """
                    SELECT u.id, u.username, u.full_name, u.city, u.avatar_url
                    FROM friend_requests fr
                    JOIN users u ON u.id = CASE
                        WHEN fr.sender_id = %s THEN fr.receiver_id
                        ELSE fr.sender_id
                    END
                    WHERE fr.status = 'accepted'
                      AND (fr.sender_id = %s OR fr.receiver_id = %s)
                    ORDER BY u.username ASC
                    """,
                    (uid, uid, uid),
                ).fetchall()

                my_friend_ids = {f["id"] for f in friends_rows}
                mutual_counts_map = get_mutual_counts_batch(
                    conn, uid, my_friend_ids, list(my_friend_ids)
                )

                results = [
                    {
                        "id": f["id"],
                        "username": f["username"],
                        "full_name": f.get("full_name") or "",
                        "avatar_url": f.get("avatar_url") or "",
                        "city": f.get("city") or "",
                        "relation": "friends",
                        "request_id": None,
                        "mutual_count": mutual_counts_map.get(f["id"], 0),
                    }
                    for f in friends_rows
                ]
        except DB_CONN_ERRORS as exc:
            raise _offline_http_error(exc) from exc

        return {"results": results}

    @router.post("/api/friends/remove/{friend_user_id}")
    def remove_friend_api(request: Request, friend_user_id: int):
        current_user = get_current_user_fn(request)
        if not current_user:
            raise HTTPException(status_code=401, detail="Authentication required")

        uid = current_user["id"]
        if not friend_req_limiter.allow(f"friend_act:{uid}"):
            raise HTTPException(
                status_code=429,
                detail="Too many friend actions. Please wait a minute and try again.",
            )

        try:
            with get_db_fn() as conn:
                conn.execute(
                    """
                    DELETE FROM friend_requests
                    WHERE (sender_id = %s AND receiver_id = %s)
                       OR (sender_id = %s AND receiver_id = %s)
                    """,
                    (uid, friend_user_id, friend_user_id, uid),
                )
                conn.commit()
        except DB_CONN_ERRORS as exc:
            raise _offline_http_error(exc) from exc

        return {"status": "none"}

    return router