from contextlib import contextmanager
import os
from pathlib import Path

from dotenv import load_dotenv
import psycopg
from psycopg.rows import dict_row
from psycopg_pool import ConnectionPool

load_dotenv(Path(__file__).resolve().parent / ".env")
DATABASE_URL = os.getenv("DATABASE_URL", "").strip()

_pool: ConnectionPool | None = None


def _configure_connection(conn: psycopg.Connection) -> None:
    # Ensure pooled/transaction-mode connections never retain client-side prepared statements.
    conn.prepare_threshold = None


def get_pool() -> ConnectionPool:
    global _pool
    if _pool is None:
        database_url = os.getenv("DATABASE_URL", "").strip() or DATABASE_URL
        if not database_url:
            raise RuntimeError("DATABASE_URL is not set in environment or .env")
        _pool = ConnectionPool(
            conninfo=database_url,
            min_size=2,
            max_size=20,
            max_idle=60.0,
            reconnect_timeout=15.0,
            open=True,
            timeout=15.0,
            configure=_configure_connection,
            kwargs={
                "row_factory": dict_row,
                "autocommit": False,
                "prepare_threshold": None,
            },
        )
    return _pool


@contextmanager
def get_db():
    pool = get_pool()
    with pool.connection() as conn:
        conn.prepare_threshold = None
        if conn.closed or conn.broken:
            try:
                conn.close()
            except psycopg.Error:
                pass
            with pool.connection() as fresh_conn:
                fresh_conn.prepare_threshold = None
                try:
                    yield fresh_conn
                except psycopg.Error:
                    if not fresh_conn.closed and not fresh_conn.broken:
                        try:
                            fresh_conn.rollback()
                        except psycopg.Error:
                            pass
                    raise
            return

        try:
            yield conn
        except psycopg.Error:
            if not conn.closed and not conn.broken:
                try:
                    conn.rollback()
                except psycopg.Error:
                    pass
            raise


def close_pool() -> None:
    global _pool
    if _pool is not None:
        _pool.close()
        _pool = None


def init_db() -> None:
    from notifications_service import ensure_notifications_table

    statements = [
        """
        CREATE TABLE IF NOT EXISTS users (
            id SERIAL PRIMARY KEY,
            username TEXT UNIQUE NOT NULL,
            password_hash TEXT,
            auth_provider TEXT NOT NULL DEFAULT 'local',
            provider_user_id TEXT,
            full_name TEXT DEFAULT '',
            email TEXT DEFAULT '',
            phone TEXT DEFAULT '',
            date_of_birth TEXT DEFAULT '',
            anniversary_date TEXT DEFAULT '',
            city TEXT DEFAULT '',
            favorite_food TEXT DEFAULT '',
            hobbies TEXT DEFAULT '',
            bio TEXT DEFAULT '',
            avatar_url TEXT DEFAULT '',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        )
        """,
        """
        CREATE TABLE IF NOT EXISTS user_sessions (
            id TEXT PRIMARY KEY,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            platform TEXT NOT NULL DEFAULT 'web',
            device_label TEXT NOT NULL DEFAULT '',
            user_agent TEXT NOT NULL DEFAULT '',
            ip_address TEXT NOT NULL DEFAULT '',
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            last_active_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            revoked_at TIMESTAMPTZ
        )
        """,
        """
        CREATE INDEX IF NOT EXISTS idx_user_sessions_user_active
            ON user_sessions(user_id, revoked_at, last_active_at DESC)
        """,
        """
        CREATE TABLE IF NOT EXISTS posts (
            id SERIAL PRIMARY KEY,
            author_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            content TEXT NOT NULL CHECK (char_length(trim(content)) > 0),
            image_url TEXT DEFAULT '',
            visibility TEXT NOT NULL DEFAULT 'public',
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        """,
        """
        CREATE INDEX IF NOT EXISTS idx_posts_created_at_id
            ON posts (created_at DESC, id DESC)
        """,
        """
        CREATE INDEX IF NOT EXISTS idx_posts_visibility_author
            ON posts (visibility, author_id)
        """,
        """
        CREATE INDEX IF NOT EXISTS idx_posts_author_id
            ON posts (author_id)
        """,
        """
        CREATE TABLE IF NOT EXISTS post_likes (
            id SERIAL PRIMARY KEY,
            post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            reaction_type TEXT NOT NULL DEFAULT '❤️',
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            UNIQUE (post_id, user_id)
        )
        """,
        """
        CREATE INDEX IF NOT EXISTS idx_post_likes_post_id
            ON post_likes (post_id)
        """,
        """
        CREATE TABLE IF NOT EXISTS post_comments (
            id SERIAL PRIMARY KEY,
            post_id INTEGER NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
            author_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            body TEXT NOT NULL CHECK (char_length(trim(body)) > 0),
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        """,
        """
        CREATE INDEX IF NOT EXISTS idx_post_comments_post_id_created
            ON post_comments (post_id, created_at ASC, id ASC)
        """,
        """
        CREATE TABLE IF NOT EXISTS friend_requests (
            id SERIAL PRIMARY KEY,
            sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            receiver_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            status TEXT NOT NULL DEFAULT 'pending',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            UNIQUE (sender_id, receiver_id)
        )
        """,
        """
        CREATE INDEX IF NOT EXISTS idx_friend_requests_status_sender
            ON friend_requests (status, sender_id)
        """,
        """
        CREATE INDEX IF NOT EXISTS idx_friend_requests_status_receiver
            ON friend_requests (status, receiver_id)
        """,
        """
        CREATE TABLE IF NOT EXISTS direct_messages (
            id SERIAL PRIMARY KEY,
            sender_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            recipient_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            body TEXT NOT NULL CHECK (char_length(trim(body)) > 0),
            is_read BOOLEAN NOT NULL DEFAULT FALSE,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        """,
        """
        CREATE INDEX IF NOT EXISTS idx_dm_pair_id
            ON direct_messages (sender_id, recipient_id, id DESC)
        """,
        """
        CREATE INDEX IF NOT EXISTS idx_dm_unread_recipient
            ON direct_messages (recipient_id, sender_id, is_read)
        """,
        """
        CREATE TABLE IF NOT EXISTS activity_logs (
            id SERIAL PRIMARY KEY,
            user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            action TEXT NOT NULL,
            entity_type TEXT NOT NULL DEFAULT '',
            entity_id INTEGER,
            metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        """,
        """
        CREATE INDEX IF NOT EXISTS idx_activity_logs_user_created
            ON activity_logs (user_id, created_at DESC, id DESC)
        """,
        """
        CREATE INDEX IF NOT EXISTS idx_activity_logs_created
            ON activity_logs (created_at DESC, id DESC)
        """,
        """
        CREATE TABLE IF NOT EXISTS reports (
            id SERIAL PRIMARY KEY,
            reporter_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            target_type TEXT NOT NULL CHECK (target_type IN ('post', 'comment', 'message', 'user')),
            target_id TEXT NOT NULL,
            reason TEXT NOT NULL CHECK (
                reason IN ('spam', 'harassment', 'hate_speech', 'nsfw', 'misinformation', 'other')
            ),
            details TEXT NOT NULL DEFAULT '',
            status TEXT NOT NULL DEFAULT 'open' CHECK (
                status IN ('open', 'reviewing', 'resolved', 'dismissed')
            ),
            created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            UNIQUE (reporter_id, target_type, target_id)
        )
        """,
        """
        CREATE INDEX IF NOT EXISTS idx_reports_status_created
            ON reports (status, created_at DESC, id DESC)
        """,
    ]

    with get_db() as conn:
        with conn.cursor() as cur:
            for stmt in statements:
                cur.execute(stmt)
        ensure_notifications_table(conn)
        conn.commit()