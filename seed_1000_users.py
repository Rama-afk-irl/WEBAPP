import os
import psycopg
from auth_helpers import hash_password

DATABASE_URL = os.environ["DATABASE_URL"]
SHARED_PASSWORD = "123"
SHARED_HASH = hash_password(SHARED_PASSWORD)

CITIES = [
    "Nagercoil",
    "Chennai",
    "Bengaluru",
    "Coimbatore",
    "Madurai",
    "Kochi",
    "Hyderabad",
    "Mumbai",
]
FOODS = ["Dosa", "Biryani", "Idli", "Parotta", "Pongal", "Fried Rice"]
HOBBIES = ["Coding", "Reading", "Photography", "Cycling", "Music", "Gaming"]

rows = []
for i in range(1, 1001):
    num = f"{i:04d}"
    username = f"seed_user_{num}"
    full_name = f"Seed User {i}"
    city = CITIES[i % len(CITIES)]
    rows.append(
        (
            username,
            f"{username}@example.test",
            SHARED_HASH,
            "local",
            None,
            full_name,
            f"900000{num}",
            "1999-05-15",
            "",
            city,
            FOODS[i % len(FOODS)],
            HOBBIES[i % len(HOBBIES)],
            f"Seed profile #{i} in {city}.",
            "",
        )
    )

insert_sql = """
INSERT INTO public.users (
    username,
    email,
    password_hash,
    auth_provider,
    provider_user_id,
    full_name,
    phone,
    date_of_birth,
    anniversary_date,
    city,
    favorite_food,
    hobbies,
    bio,
    avatar_url
)
VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
ON CONFLICT (username) DO UPDATE SET
    password_hash = EXCLUDED.password_hash,
    auth_provider = 'local'
"""

with psycopg.connect(DATABASE_URL) as conn:
    with conn.cursor() as cur:
        cur.executemany(insert_sql, rows)
    conn.commit()

print(f"Seeded 1,000 users with password: {SHARED_PASSWORD}")