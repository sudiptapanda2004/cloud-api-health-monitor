import asyncio
import json
import os
from contextlib import asynccontextmanager

import aiosqlite
from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse
from fastapi.staticfiles import StaticFiles
from fastapi.templating import Jinja2Templates

from app.chaos import CHAOS_STATE, router as chaos_router
from app.database import DB_PATH, init_db
from app.models import EndpointCreate
from app.monitor import check_and_record_endpoint, run_all_checks

load_dotenv()
CHECK_INTERVAL = int(os.getenv("CHECK_INTERVAL_SECONDS", "30"))


async def _seed_default_endpoints() -> None:
    """Adds 3 starter endpoints on first boot so the dashboard is live immediately."""
    async with aiosqlite.connect(DB_PATH) as db:
        cursor = await db.execute("SELECT COUNT(*) FROM endpoints")
        (count,) = await cursor.fetchone()
        if count > 0:
            return

        defaults = [
            ("GitHub Status API", "https://www.githubstatus.com/api/v2/status.json", 200, 1500),
            ("JSONPlaceholder API", "https://jsonplaceholder.typicode.com/posts/1", 200, 1500),
            ("Checkout Service (Chaos Demo)", "http://127.0.0.1:8000/chaos/service", 200, 1500),
        ]
        await db.executemany(
            """
            INSERT OR IGNORE INTO endpoints (name, url, expected_status, latency_threshold_ms)
            VALUES (?, ?, ?, ?)
            """,
            defaults,
        )
        await db.commit()


async def _monitoring_loop() -> None:
    """Background watchdog that runs all health checks on a fixed interval."""
    # Wait 2 seconds so Uvicorn finishes opening port 8000 before pinging localhost
    await asyncio.sleep(2)
    while True:
        try:
            await run_all_checks()
        except Exception as err:
            print(f"[Monitor Loop] Error during check cycle: {err}")
        await asyncio.sleep(CHECK_INTERVAL)


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Handles startup setup (DB + background loop) and clean shutdown."""
    await init_db()
    await _seed_default_endpoints()
    task = asyncio.create_task(_monitoring_loop())
    print(f"[Startup] Health Monitor active (interval: {CHECK_INTERVAL}s)")
    try:
        yield
    finally:
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass
        print("[Shutdown] Background monitor stopped cleanly.")


app = FastAPI(
    title="Automated Cloud & API Health Monitor",
    description="Async API telemetry, SSL expiry tracking, and structured LLM incident triage.",
    version="1.0.0",
    lifespan=lifespan,
)

# Attach the /chaos/* demo routes, HTML templates, and static assets
app.include_router(chaos_router)
templates = Jinja2Templates(directory="templates")
app.mount("/static", StaticFiles(directory="static"), name="static")


@app.get("/health", tags=["System"])
async def self_health():
    """Lightweight liveness check used by Docker and load balancers."""
    return {"status": "ok", "check_interval_seconds": CHECK_INTERVAL}


@app.get("/", response_class=HTMLResponse, include_in_schema=False)
async def dashboard_page(request: Request):
    """Serves the live SRE web dashboard."""
    return templates.TemplateResponse(request=request, name="index.html")


@app.get("/api/dashboard", tags=["Monitoring"])
async def get_dashboard_data():
    """Returns summary KPIs, endpoint telemetry, uptime %, 30-ping history, and AI incident reports."""
    async with aiosqlite.connect(DB_PATH) as db:
        db.row_factory = aiosqlite.Row

        ep_cursor = await db.execute("SELECT * FROM endpoints ORDER BY id ASC")
        endpoints_raw = [dict(r) for r in await ep_cursor.fetchall()]

        endpoints = []
        latencies = []
        healthy_count = 0

        for ep in endpoints_raw:
            # Fetch most recent ping for this endpoint
            latest_cur = await db.execute(
                "SELECT * FROM ping_logs WHERE endpoint_id = ? ORDER BY id DESC LIMIT 1",
                (ep["id"],),
            )
            latest = await latest_cur.fetchone()

            # Calculate uptime % over the last 100 pings
            stats_cur = await db.execute(
                """
                SELECT COUNT(*) as total, SUM(is_healthy) as ok_count
                FROM (SELECT is_healthy FROM ping_logs WHERE endpoint_id = ? ORDER BY id DESC LIMIT 100)
                """,
                (ep["id"],),
            )
            stats = await stats_cur.fetchone()
            total_pings = stats["total"] or 0
            ok_pings = stats["ok_count"] or 0
            uptime_pct = round((ok_pings / total_pings) * 100, 1) if total_pings else 100.0

            # Fetch last 30 pings (oldest -> newest) for the UI uptime heartbeat bar
            hist_cur = await db.execute(
                """
                SELECT is_healthy, latency_ms, status_code, checked_at
                FROM (
                    SELECT id, is_healthy, latency_ms, status_code, checked_at
                    FROM ping_logs
                    WHERE endpoint_id = ?
                    ORDER BY id DESC LIMIT 30
                )
                ORDER BY id ASC
                """,
                (ep["id"],),
            )
            recent_pings = [
                {
                    "is_healthy": bool(r["is_healthy"]),
                    "latency_ms": r["latency_ms"],
                    "status_code": r["status_code"],
                    "checked_at": r["checked_at"],
                }
                for r in await hist_cur.fetchall()
            ]

            is_healthy = bool(latest["is_healthy"]) if latest else None
            if is_healthy is True:
                healthy_count += 1
            if latest:
                latencies.append(latest["latency_ms"])

            endpoints.append(
                {
                    **ep,
                    "uptime_pct": uptime_pct,
                    "total_pings": total_pings,
                    "is_healthy": is_healthy,
                    "last_status_code": latest["status_code"] if latest else None,
                    "last_latency_ms": latest["latency_ms"] if latest else None,
                    "ssl_days_remaining": latest["ssl_days_remaining"] if latest else None,
                    "ssl_issuer": latest["ssl_issuer"] if latest else None,
                    "tls_version": latest["tls_version"] if latest else None,
                    "last_error": latest["error_signature"] if latest else None,
                    "last_checked_at": latest["checked_at"] if latest else None,
                    "recent_pings": recent_pings,
                }
            )

        # Fetch the 25 most recent incidents joined with endpoint names
        inc_cur = await db.execute(
            """
            SELECT i.*, e.name as endpoint_name, e.url as endpoint_url
            FROM incidents i
            JOIN endpoints e ON e.id = i.endpoint_id
            ORDER BY i.id DESC LIMIT 25
            """
        )
        incidents = []
        open_incidents = 0
        for row in await inc_cur.fetchall():
            item = dict(row)
            if item["status"] == "OPEN":
                open_incidents += 1
            try:
                item["remediation_steps"] = json.loads(item["remediation_steps"] or "[]")
            except json.JSONDecodeError:
                item["remediation_steps"] = []
            incidents.append(item)

    avg_latency = round(sum(latencies) / len(latencies), 1) if latencies else 0.0

    return {
        "summary": {
            "total_endpoints": len(endpoints),
            "healthy_endpoints": healthy_count,
            "open_incidents": open_incidents,
            "avg_latency_ms": avg_latency,
            "chaos_mode": CHAOS_STATE["mode"],
            "check_interval_seconds": CHECK_INTERVAL,
        },
        "endpoints": endpoints,
        "incidents": incidents,
    }


@app.post("/api/endpoints", tags=["Endpoints"], status_code=201)
async def add_endpoint(payload: EndpointCreate):
    """Registers a new API/URL and immediately runs its first health check."""
    async with aiosqlite.connect(DB_PATH) as db:
        try:
            cursor = await db.execute(
                """
                INSERT INTO endpoints (name, url, expected_status, latency_threshold_ms)
                VALUES (?, ?, ?, ?)
                """,
                (
                    payload.name,
                    payload.url,
                    payload.expected_status,
                    payload.latency_threshold_ms,
                ),
            )
            await db.commit()
            new_id = cursor.lastrowid
        except aiosqlite.IntegrityError:
            raise HTTPException(status_code=400, detail="This URL is already being monitored.")

    endpoint_dict = {
        "id": new_id,
        "name": payload.name,
        "url": payload.url,
        "expected_status": payload.expected_status,
        "latency_threshold_ms": payload.latency_threshold_ms,
    }
    first_ping = await check_and_record_endpoint(endpoint_dict)
    return {"id": new_id, "message": "Endpoint added and checked", "initial_ping": first_ping}


@app.delete("/api/endpoints/{endpoint_id}", tags=["Endpoints"])
async def delete_endpoint(endpoint_id: int):
    """Removes a monitored endpoint and cascades deletion to its logs and incidents."""
    async with aiosqlite.connect(DB_PATH) as db:
        await db.execute("PRAGMA foreign_keys=ON;")
        cursor = await db.execute("DELETE FROM endpoints WHERE id = ?", (endpoint_id,))
        await db.commit()
        if cursor.rowcount == 0:
            raise HTTPException(status_code=404, detail="Endpoint not found.")
    return {"message": f"Endpoint {endpoint_id} deleted."}


@app.post("/api/check-now", tags=["Monitoring"])
async def trigger_manual_check():
    """Immediately probes every active endpoint without waiting for the 30s timer."""
    await run_all_checks()
    return {"message": "Manual health check cycle completed."}