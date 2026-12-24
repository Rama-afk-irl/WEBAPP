import asyncio
import time
import httpx

BASE_URL = "http://localhost:8000"
POST_ID = 1  # Replace with an existing public post ID
CONCURRENCY = 100
PASSWORD = "123"
REACTION = "❤️"
LOGIN_CONCURRENCY = 16
LOGIN_MIN_SPACING_SEC = 0.03


def build_users(count: int) -> list[tuple[str, str]]:
    return [(f"seed_user_{i:04d}", PASSWORD) for i in range(1, count + 1)]


async def login_user(
    username: str,
    password: str,
    login_sem: asyncio.Semaphore,
    pace_lock: asyncio.Lock,
    last_login: list[float],
) -> httpx.AsyncClient | None:
    async with login_sem:
        client = httpx.AsyncClient(
            base_url=BASE_URL,
            follow_redirects=False,
            timeout=30.0,
            limits=httpx.Limits(max_connections=20, max_keepalive_connections=10),
        )
        try:
            for _ in range(8):
                async with pace_lock:
                    elapsed = time.monotonic() - last_login[0]
                    if elapsed < LOGIN_MIN_SPACING_SEC:
                        await asyncio.sleep(LOGIN_MIN_SPACING_SEC - elapsed)
                    last_login[0] = time.monotonic()

                try:
                    resp = await client.post(
                        "/login/local",
                        data={"username": username, "password": password},
                    )
                except httpx.HTTPError:
                    await asyncio.sleep(0.25)
                    continue

                if resp.status_code in (200, 302, 303):
                    return client

                if resp.status_code == 429:
                    retry_after = float(resp.headers.get("Retry-After", "2.0"))
                    await asyncio.sleep(max(1.0, retry_after))
                    continue

                break

            await client.aclose()
            return None
        except Exception:
            await client.aclose()
            raise


async def send_like(
    client: httpx.AsyncClient,
    burst_sem: asyncio.Semaphore,
) -> tuple[str, float]:
    async with burst_sem:
        t0 = time.perf_counter()
        try:
            resp = await client.post(
                f"/api/posts/{POST_ID}/react",
                json={"reaction_type": REACTION},
            )
            ms = (time.perf_counter() - t0) * 1000
            return str(resp.status_code), ms
        except httpx.TimeoutException:
            return "Timeout", (time.perf_counter() - t0) * 1000
        except httpx.HTTPError:
            return "ConnError", (time.perf_counter() - t0) * 1000


async def main() -> None:
    users = build_users(CONCURRENCY)
    login_sem = asyncio.Semaphore(LOGIN_CONCURRENCY)
    pace_lock = asyncio.Lock()
    last_login = [0.0]

    login_start = time.perf_counter()
    raw_clients = await asyncio.gather(
        *(
            login_user(u, p, login_sem, pace_lock, last_login)
            for u, p in users
        )
    )
    login_ms = (time.perf_counter() - login_start) * 1000
    clients = [c for c in raw_clients if c is not None]
    print(
        f"Authenticated {len(clients)}/{CONCURRENCY} users in {login_ms:.1f} ms."
    )

    if not clients:
        return

    try:
        # Cap simultaneous /react connections slightly so local sockets don't reset
        burst_sem = asyncio.Semaphore(50)
        start_event = asyncio.Event()

        async def worker(c: httpx.AsyncClient) -> tuple[str, float]:
            await start_event.wait()
            return await send_like(c, burst_sem)

        tasks = [asyncio.create_task(worker(c)) for c in clients]
        wall_start = time.perf_counter()
        start_event.set()
        results = await asyncio.gather(*tasks)
        wall_ms = (time.perf_counter() - wall_start) * 1000

        counts: dict[str, int] = {}
        latencies: list[float] = []
        for code, ms in results:
            counts[code] = counts.get(code, 0) + 1
            latencies.append(ms)

        latencies.sort()
        p95 = latencies[int(0.95 * (len(latencies) - 1))] if latencies else 0.0

        print(f"Burst wall time: {wall_ms:.1f} ms")
        print(f"Results: {counts}")
        print(
            f"Latency (ms) -> avg: {sum(latencies)/len(latencies):.1f} | "
            f"p95: {p95:.1f} | max: {max(latencies):.1f}"
        )

        try:
            feed_resp = await clients[0].get(
                "/api/posts", params={"page": 1, "page_size": 20}
            )
            if feed_resp.status_code == 200:
                post = next(
                    (p for p in feed_resp.json().get("posts", []) if p["id"] == POST_ID),
                    None,
                )
                if post:
                    print(
                        f"Post #{POST_ID} -> likes_count: {post['likes_count']} | "
                        f"reactions: {post['reactions']}"
                    )
                else:
                    print(f"Post #{POST_ID} not in first 20 feed items.")
            else:
                print(f"Final feed check returned status {feed_resp.status_code}")
        except httpx.HTTPError as exc:
            print(f"Final feed check failed: {type(exc).__name__}")
    finally:
        await asyncio.gather(*(c.aclose() for c in clients), return_exceptions=True)


if __name__ == "__main__":
    asyncio.run(main())