from datetime import date

import psycopg


def are_friends(conn: psycopg.Connection, user_id_1: int, user_id_2: int) -> bool:
    row = conn.execute(
        """
        SELECT 1 FROM friend_requests
        WHERE status = 'accepted'
          AND (
              (sender_id = %s AND receiver_id = %s)
              OR (sender_id = %s AND receiver_id = %s)
          )
        LIMIT 1
        """,
        (user_id_1, user_id_2, user_id_2, user_id_1),
    ).fetchone()
    return row is not None


def get_accepted_friend_ids(conn: psycopg.Connection, user_id: int) -> set[int]:
    rows = conn.execute(
        """
        SELECT CASE
            WHEN sender_id = %s THEN receiver_id
            ELSE sender_id
        END AS friend_id
        FROM friend_requests
        WHERE status = 'accepted'
          AND (sender_id = %s OR receiver_id = %s)
        """,
        (user_id, user_id, user_id),
    ).fetchall()
    return {row["friend_id"] for row in rows}


def get_people_you_may_know(
    conn: psycopg.Connection,
    current_user_id: int,
    limit: int = 20,
) -> list[dict]:
    me = conn.execute(
        """
        SELECT id, city
        FROM users
        WHERE id = %s
        """,
        (current_user_id,),
    ).fetchone()
    if not me:
        return []

    raw_city = (me.get("city") or "").strip()
    my_city = raw_city.lower()
    my_friends = get_accepted_friend_ids(conn, current_user_id)

    mutual_counts: dict[int, int] = {}
    fof_counts: dict[int, int] = {}

    if my_friends:
        friend_list = list(my_friends)
        fof_rows = conn.execute(
            """
            SELECT
                CASE WHEN sender_id = ANY(%s) THEN sender_id ELSE receiver_id END AS direct_friend_id,
                CASE WHEN sender_id = ANY(%s) THEN receiver_id ELSE sender_id END AS candidate_id
            FROM friend_requests
            WHERE status = 'accepted'
              AND (sender_id = ANY(%s) OR receiver_id = ANY(%s))
            """,
            (friend_list, friend_list, friend_list, friend_list),
        ).fetchall()

        direct_links_per_candidate: dict[int, set[int]] = {}
        for row in fof_rows:
            cand_id = row["candidate_id"]
            friend_id = row["direct_friend_id"]
            if cand_id == current_user_id or cand_id in my_friends:
                continue
            fof_counts[cand_id] = fof_counts.get(cand_id, 0) + 1
            direct_links_per_candidate.setdefault(cand_id, set()).add(friend_id)

        for cand_id, linked_friends in direct_links_per_candidate.items():
            mutual_counts[cand_id] = len(linked_friends)

    excluded_ids = list(set(my_friends) | {current_user_id})
    priority_ids = list(mutual_counts.keys())
    candidate_pool_size = max(limit * 3, 60)

    candidates = conn.execute(
        """
        SELECT id, username, full_name, city, avatar_url
        FROM users
        WHERE NOT (id = ANY(%s))
        ORDER BY
            (id = ANY(%s)) DESC,
            (LOWER(TRIM(COALESCE(city, ''))) = %s AND %s <> '') DESC,
            id DESC
        LIMIT %s
        """,
        (excluded_ids, priority_ids, my_city, my_city, candidate_pool_size),
    ).fetchall()

    scored: list[dict] = []
    for person in candidates:
        pid = person["id"]
        mutuals = mutual_counts.get(pid, 0)
        fofs = fof_counts.get(pid, 0)
        their_city = (person.get("city") or "").strip().lower()
        same_city = bool(my_city and their_city and my_city == their_city)

        score = (mutuals * 30) + (fofs * 10) + (20 if same_city else 0)

        reasons: list[str] = []
        if mutuals > 0:
            reasons.append(
                f"{mutuals} mutual friend{'s' if mutuals != 1 else ''}"
            )
        elif fofs > 0:
            reasons.append("Friend of a friend")
        if same_city and person.get("city"):
            reasons.append(f"Lives in {person['city']}")

        item = dict(person)
        item["suggestion_score"] = score
        item["suggestion_reason"] = " · ".join(reasons)
        scored.append(item)

    scored.sort(
        key=lambda row: (row["suggestion_score"], row["id"]),
        reverse=True,
    )
    return scored[:limit]


def get_mutual_counts_batch(
    conn: psycopg.Connection,
    current_user_id: int,
    my_friends: set[int],
    target_ids: list[int],
) -> dict[int, int]:
    """Return {target_id: mutual_friend_count} in a single batch query."""
    clean_targets = [tid for tid in set(target_ids) if tid != current_user_id]
    if not clean_targets or not my_friends:
        return {}

    friend_list = list(my_friends)
    rows = conn.execute(
        """
        SELECT sender_id, receiver_id
        FROM friend_requests
        WHERE status = 'accepted'
          AND (
              (sender_id = ANY(%s) AND receiver_id = ANY(%s))
              OR (receiver_id = ANY(%s) AND sender_id = ANY(%s))
          )
        """,
        (clean_targets, friend_list, clean_targets, friend_list),
    ).fetchall()

    target_set = set(clean_targets)
    mutuals_by_target: dict[int, set[int]] = {}
    for row in rows:
        s = row["sender_id"]
        r = row["receiver_id"]
        if s in target_set and r in my_friends and r != current_user_id and r != s:
            mutuals_by_target.setdefault(s, set()).add(r)
        if r in target_set and s in my_friends and s != current_user_id and s != r:
            mutuals_by_target.setdefault(r, set()).add(s)

    return {tid: len(mset) for tid, mset in mutuals_by_target.items()}


def get_mutual_friends(
    conn: psycopg.Connection, current_user_id: int, other_user_id: int
) -> list[dict]:
    my_friends = get_accepted_friend_ids(conn, current_user_id)
    their_friends = get_accepted_friend_ids(conn, other_user_id)
    mutual_ids = (my_friends & their_friends) - {current_user_id, other_user_id}

    if not mutual_ids:
        return []

    return conn.execute(
        """
        SELECT id, username, full_name, city, avatar_url
        FROM users
        WHERE id = ANY(%s)
        ORDER BY username ASC
        """,
        (list(mutual_ids),),
    ).fetchall()


def get_upcoming_notifications(
    friends: list[dict], days_ahead: int = 7
) -> list[dict]:
    today = date.today()
    notifications: list[dict] = []

    def days_until_next_occurrence(raw_date: str) -> tuple[int, date] | None:
        if not raw_date:
            return None
        try:
            parts = raw_date.strip().split("-")
            month, day = int(parts[1]), int(parts[2])
        except (IndexError, ValueError):
            return None

        for year in (today.year, today.year + 1):
            try:
                candidate = date(year, month, day)
            except ValueError:
                if month == 2 and day == 29:
                    candidate = date(year, 2, 28)
                else:
                    return None
            if candidate >= today:
                return (candidate - today).days, candidate
        return None

    for friend in friends:
        display_name = friend.get("full_name") or friend["username"]

        for field, event_label in (
            ("date_of_birth", "Birthday"),
            ("anniversary_date", "Anniversary"),
        ):
            result = days_until_next_occurrence(friend.get(field, ""))
            if result is None:
                continue
            days_left, next_date = result
            if 0 <= days_left <= days_ahead:
                notifications.append(
                    {
                        "username": friend["username"],
                        "display_name": display_name,
                        "avatar_url": friend.get("avatar_url", ""),
                        "event_type": event_label,
                        "days_left": days_left,
                        "event_date": next_date.strftime("%b %d"),
                    }
                )

    notifications.sort(key=lambda item: (item["days_left"], item["display_name"].lower()))
    return notifications