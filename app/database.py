import aiosqlite

DB_PATH = "monitor.db"


async def init_db() -> None:
    """Creates the SQLite database file and all 3 tables if they do not exist."""
    async with aiosqlite.connect(DB_PATH) as db:
        # WAL mode lets readers (dashboard) and writers (background pinger) run concurrently
        await db.execute("PRAGMA journal_mode=WAL;")
        # SQLite disables foreign-key rules by default; this switches them ON
        await db.execute("PRAGMA foreign_keys=ON;")

        # Table 1: Registered microservices/URLs to monitor
        await db.execute("""
            CREATE TABLE IF NOT EXISTS endpoints (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                url TEXT NOT NULL UNIQUE,
                expected_status INTEGER DEFAULT 200,
                latency_threshold_ms INTEGER DEFAULT 1500,
                is_active INTEGER DEFAULT 1,
                created_at TEXT DEFAULT CURRENT_TIMESTAMP
            )
        """)

        # Table 2: Historical ping telemetry (heartbeats)
        await db.execute("""
            CREATE TABLE IF NOT EXISTS ping_logs (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                endpoint_id INTEGER NOT NULL,
                status_code INTEGER,
                latency_ms REAL NOT NULL,
                ssl_days_remaining INTEGER,
                ssl_issuer TEXT,
                tls_version TEXT,
                is_healthy INTEGER NOT NULL,
                error_signature TEXT,
                checked_at TEXT DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (endpoint_id) REFERENCES endpoints(id) ON DELETE CASCADE
            )
        """)

        # Table 3: Stateful outages + structured AI triage reports
        await db.execute("""
            CREATE TABLE IF NOT EXISTS incidents (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                endpoint_id INTEGER NOT NULL,
                status TEXT NOT NULL DEFAULT 'OPEN',
                error_signature TEXT NOT NULL,
                started_at TEXT DEFAULT CURRENT_TIMESTAMP,
                resolved_at TEXT,
                downtime_seconds REAL,
                probable_root_cause TEXT,
                failure_layer TEXT,
                severity TEXT,
                confidence_score REAL,
                remediation_steps TEXT,
                curl_reproduce_cmd TEXT,
                FOREIGN KEY (endpoint_id) REFERENCES endpoints(id) ON DELETE CASCADE
            )
        """)

        await db.commit()