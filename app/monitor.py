import asyncio
import json
import socket
import ssl
import time
from datetime import datetime, timezone
from typing import Dict, Optional, Tuple
from urllib.parse import urlparse

import aiosqlite
import httpx

from app.ai_triage import analyze_incident
from app.database import DB_PATH
from app.models import PingResult

# Only capture headers useful for diagnosing network/server issues
DIAGNOSTIC_HEADERS = {
    "server",
    "via",
    "cf-ray",
    "x-cache",
    "retry-after",
    "content-type",
    "x-ratelimit-remaining",
}


def _utc_now_str() -> str:
    """Returns current UTC time formatted identically to SQLite CURRENT_TIMESTAMP."""
    return datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S")


def _inspect_ssl_sync(
    hostname: str, port: int = 443
) -> Tuple[Optional[int], Optional[str], Optional[str]]:
    """Opens a low-level TLS connection to check certificate expiry, issuer, and version."""
    context = ssl.create_default_context()
    try:
        with socket.create_connection((hostname, port), timeout=5) as sock:
            with context.wrap_socket(sock, server_hostname=hostname) as ssock:
                cert = ssock.getpeercert()
                tls_version = ssock.version()

                not_after = cert.get("notAfter")
                days_remaining = None
                if not_after:
                    expiry_dt = datetime.strptime(
                        not_after, "%b %d %H:%M:%S %Y %Z"
                    ).replace(tzinfo=timezone.utc)
                    days_remaining = (expiry_dt - datetime.now(timezone.utc)).days

                issuer_pairs = dict(item[0] for item in cert.get("issuer", ()))
                issuer = issuer_pairs.get("organizationName") or issuer_pairs.get(
                    "commonName"
                )
                return days_remaining, issuer, tls_version
    except Exception:
        return None, None, None


async def probe_endpoint(endpoint: Dict) -> PingResult:
    """Sends an async HTTP request + TLS inspection and returns a forensic PingResult."""
    url = endpoint["url"]
    expected_status = endpoint["expected_status"]
    latency_threshold_ms = endpoint["latency_threshold_ms"]

    # 1. Inspect SSL certificate only for HTTPS URLs
    ssl_days, ssl_issuer, tls_version = None, None, None
    parsed = urlparse(url)
    if parsed.scheme == "https" and parsed.hostname:
        ssl_days, ssl_issuer, tls_version = await asyncio.to_thread(
            _inspect_ssl_sync, parsed.hostname, parsed.port or 443
        )

    # 2. Send async HTTP probe and measure exact response time
    start = time.perf_counter()
    try:
        async with httpx.AsyncClient(timeout=10.0, follow_redirects=True) as client:
            resp = await client.get(url)
        latency_ms = round((time.perf_counter() - start) * 1000, 2)

        headers = {
            k: v for k, v in resp.headers.items() if k.lower() in DIAGNOSTIC_HEADERS
        }

        # Check A: Unexpected HTTP status code (e.g., 502, 503, 429, 404)
        if resp.status_code != expected_status:
            return PingResult(
                endpoint_id=endpoint["id"],
                status_code=resp.status_code,
                latency_ms=latency_ms,
                ssl_days_remaining=ssl_days,
                ssl_issuer=ssl_issuer,
                tls_version=tls_version,
                is_healthy=False,
                error_signature=f"HTTP_{resp.status_code}",
                error_detail=f"Expected HTTP {expected_status}, received {resp.status_code}",
                response_headers=headers,
                body_snippet=resp.text[:500],
            )

        # Check B: SSL certificate expiring within 14 days
        if ssl_days is not None and ssl_days <= 14:
            return PingResult(
                endpoint_id=endpoint["id"],
                status_code=resp.status_code,
                latency_ms=latency_ms,
                ssl_days_remaining=ssl_days,
                ssl_issuer=ssl_issuer,
                tls_version=tls_version,
                is_healthy=False,
                error_signature="SSL_EXPIRING_SOON",
                error_detail=f"SSL certificate expires in {ssl_days} days (Issuer: {ssl_issuer})",
                response_headers=headers,
            )

        # Check C: Hard latency limit breached
        if latency_ms > latency_threshold_ms:
            return PingResult(
                endpoint_id=endpoint["id"],
                status_code=resp.status_code,
                latency_ms=latency_ms,
                ssl_days_remaining=ssl_days,
                ssl_issuer=ssl_issuer,
                tls_version=tls_version,
                is_healthy=False,
                error_signature="LATENCY_THRESHOLD_BREACH",
                error_detail=f"Latency {latency_ms}ms exceeded threshold of {latency_threshold_ms}ms",
                response_headers=headers,
            )

        # All checks passed
        return PingResult(
            endpoint_id=endpoint["id"],
            status_code=resp.status_code,
            latency_ms=latency_ms,
            ssl_days_remaining=ssl_days,
            ssl_issuer=ssl_issuer,
            tls_version=tls_version,
            is_healthy=True,
            response_headers=headers,
        )

    except httpx.TimeoutException as err:
        latency_ms = round((time.perf_counter() - start) * 1000, 2)
        return PingResult(
            endpoint_id=endpoint["id"],
            latency_ms=latency_ms,
            ssl_days_remaining=ssl_days,
            ssl_issuer=ssl_issuer,
            tls_version=tls_version,
            is_healthy=False,
            error_signature="TIMEOUT",
            error_detail=f"Request timed out after {latency_ms}ms: {err}",
        )
    except httpx.ConnectError as err:
        latency_ms = round((time.perf_counter() - start) * 1000, 2)
        err_text = str(err)
        sig = (
            "TLS_SSL_ERROR"
            if ("ssl" in err_text.lower() or "certificate" in err_text.lower())
            else "CONNECTION_ERROR"
        )
        return PingResult(
            endpoint_id=endpoint["id"],
            latency_ms=latency_ms,
            is_healthy=False,
            error_signature=sig,
            error_detail=err_text[:500],
        )
    except Exception as err:
        latency_ms = round((time.perf_counter() - start) * 1000, 2)
        return PingResult(
            endpoint_id=endpoint["id"],
            latency_ms=latency_ms,
            is_healthy=False,
            error_signature="REQUEST_ERROR",
            error_detail=str(err)[:500],
        )


async def _get_rolling_baseline(db: aiosqlite.Connection, endpoint_id: int) -> Optional[float]:
    """Calculates average latency of the last 20 healthy pings (needs at least 5 samples)."""
    cursor = await db.execute(
        """
        SELECT latency_ms FROM ping_logs
        WHERE endpoint_id = ? AND is_healthy = 1
        ORDER BY id DESC LIMIT 20
        """,
        (endpoint_id,),
    )
    rows = await cursor.fetchall()
    if len(rows) < 5:
        return None
    return sum(r[0] for r in rows) / len(rows)


async def check_and_record_endpoint(endpoint: Dict) -> PingResult:
    """Probes an endpoint, checks rolling latency anomalies, logs telemetry, and manages incidents."""
    ping = await probe_endpoint(endpoint)
    now_str = _utc_now_str()

    async with aiosqlite.connect(DB_PATH) as db:
        db.row_factory = aiosqlite.Row

        # Statistical Latency Spike Check (> 3x rolling baseline and > 300ms)
        if ping.is_healthy:
            baseline = await _get_rolling_baseline(db, endpoint["id"])
            if baseline and ping.latency_ms > max(baseline * 3.0, 300.0):
                ping.is_healthy = False
                ping.error_signature = "LATENCY_SPIKE"
                ping.error_detail = (
                    f"Latency {ping.latency_ms}ms spiked >3x above rolling baseline ({baseline:.1f}ms)"
                )

        # Save heartbeat row into ping_logs
        await db.execute(
            """
            INSERT INTO ping_logs (
                endpoint_id, status_code, latency_ms, ssl_days_remaining,
                ssl_issuer, tls_version, is_healthy, error_signature, checked_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                ping.endpoint_id,
                ping.status_code,
                ping.latency_ms,
                ping.ssl_days_remaining,
                ping.ssl_issuer,
                ping.tls_version,
                1 if ping.is_healthy else 0,
                ping.error_signature,
                now_str,
            ),
        )

        # Look for an existing OPEN incident for this endpoint
        cursor = await db.execute(
            """
            SELECT id, error_signature, started_at FROM incidents
            WHERE endpoint_id = ? AND status = 'OPEN'
            ORDER BY id DESC LIMIT 1
            """,
            (endpoint["id"],),
        )
        open_incident = await cursor.fetchone()

        if not ping.is_healthy:
            # Deduplication: only call AI if there is NO open incident, OR the error type changed
            if open_incident and open_incident["error_signature"] == ping.error_signature:
                pass  # Same ongoing outage -> skip LLM call to avoid spam & token burn
            else:
                # Close old open incident if error signature shifted (e.g., Slow -> 502 Crash)
                if open_incident:
                    started_dt = datetime.strptime(
                        open_incident["started_at"], "%Y-%m-%d %H:%M:%S"
                    ).replace(tzinfo=timezone.utc)
                    downtime = round(
                        (datetime.now(timezone.utc) - started_dt).total_seconds(), 1
                    )
                    await db.execute(
                        """
                        UPDATE incidents
                        SET status = 'RESOLVED', resolved_at = ?, downtime_seconds = ?
                        WHERE id = ?
                        """,
                        (now_str, downtime, open_incident["id"]),
                    )

                # Trigger AI Incident Triage ONCE for the new outage
                report = await analyze_incident(endpoint["name"], endpoint["url"], ping)
                await db.execute(
                    """
                    INSERT INTO incidents (
                        endpoint_id, status, error_signature, started_at,
                        probable_root_cause, failure_layer, severity,
                        confidence_score, remediation_steps, curl_reproduce_cmd
                    ) VALUES (?, 'OPEN', ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        endpoint["id"],
                        ping.error_signature or "UNKNOWN",
                        now_str,
                        report.probable_root_cause,
                        report.failure_layer,
                        report.severity,
                        report.confidence_score,
                        json.dumps(report.remediation_steps),
                        report.curl_reproduce_cmd,
                    ),
                )

        elif open_incident:
            # Endpoint recovered -> automatically close the incident and record total downtime
            started_dt = datetime.strptime(
                open_incident["started_at"], "%Y-%m-%d %H:%M:%S"
            ).replace(tzinfo=timezone.utc)
            downtime = round(
                (datetime.now(timezone.utc) - started_dt).total_seconds(), 1
            )
            await db.execute(
                """
                UPDATE incidents
                SET status = 'RESOLVED', resolved_at = ?, downtime_seconds = ?
                WHERE id = ?
                """,
                (now_str, downtime, open_incident["id"]),
            )

        await db.commit()

    return ping


async def run_all_checks() -> None:
    """Fetches all active endpoints and probes them concurrently in parallel."""
    async with aiosqlite.connect(DB_PATH) as db:
        db.row_factory = aiosqlite.Row
        cursor = await db.execute(
            "SELECT id, name, url, expected_status, latency_threshold_ms FROM endpoints WHERE is_active = 1"
        )
        endpoints = [dict(row) for row in await cursor.fetchall()]

    if not endpoints:
        return

    # Launch every endpoint check at the exact same instant
    await asyncio.gather(
        *(check_and_record_endpoint(ep) for ep in endpoints),
        return_exceptions=True,
    )