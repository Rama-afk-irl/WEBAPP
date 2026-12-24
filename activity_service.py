import json
from typing import Any
import psycopg


def log_activity(
    conn: psycopg.Connection,
    *,
    user_id: int,
    action: str,
    entity_type: str = "",
    entity_id: int | None = None,
    metadata: dict[str, Any] | None = None,
) -> None:
    payload = json.dumps(metadata or {})
    conn.execute(
        """
        INSERT INTO activity_logs (user_id, action, entity_type, entity_id, metadata)
        VALUES (%s, %s, %s, %s, %s::jsonb)
        """,
        (user_id, action, entity_type, entity_id, payload),
    )
