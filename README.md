# Automated Cloud & API Health Monitor with AI Incident Triage

A lightweight, self-hosted Site Reliability Engineering (SRE) observability tool built with **FastAPI**, **SQLite (WAL mode)**, **Async HTTP/TLS Telemetry**, and **Structured Multi-LLM Incident Triage (Groq + Gemini failover)**.

Unlike traditional uptime monitors that only alert with raw status codes (e.g., `502 Bad Gateway`), this system captures forensic network/TLS evidence, detects statistical latency anomalies, prevents alert spam via stateful incident deduplication, and generates structured root-cause diagnoses with actionable remediation commands.

---

## Key Engineering Highlights

* **Concurrent Async Probing:** Uses `asyncio.gather` and `httpx.AsyncClient` to probe multiple microservices simultaneously without blocking the web server.
* **Low-Level TLS/SSL Inspection:** Opens raw `socket`/`ssl` connections on HTTPS endpoints to track certificate expiration countdowns, issuers, and TLS protocol versions (`TLSv1.2`/`TLSv1.3`).
* **Statistical Latency Anomaly Detection:** Computes a rolling 20-ping healthy baseline per endpoint in SQLite and flags `LATENCY_SPIKE` incidents when response times exceed $3\times$ the baseline—catching degradation before hard crashes.
* **Stateful Incident Deduplication:** Tracks incidents across `OPEN` $\rightarrow$ `RESOLVED` states, invoking the LLM **once** per unique outage signature to eliminate token burn and alert fatigue while automatically calculating exact downtime on recovery.
* **3-Tier Resilient AI Triage:** Uses strict Pydantic JSON guardrails (`AITriageReport`) with automatic failover:
  1. **Primary:** Groq (`openai/gpt-oss-120b`) for low-latency triage.
  2. **Backup:** Google Gemini (`gemini-3.8-flash`) on primary error/rate-limit.
  3. **Safety Net:** Deterministic local fallback so monitoring never crashes during third-party AI outages.
* **Built-in Chaos Simulator:** Exposes `/chaos/mode/{healthy|502|429|slow}` endpoints to inject realistic server crashes, rate limits, and latency spikes for live demonstrations.

---

## System Architecture

```text
Background Async Scheduler (FastAPI Lifespan, every 30s)
        │
        ▼
[ Async HTTPX + Raw SSL/TLS Probe ] ──▶ Records Telemetry ──▶ [ SQLite (WAL Mode) ]
        │                                                            ▲
   Failure or >3x Latency Spike?                                     │
        │                                                            │
        ▼                                                            │
[ Stateful Deduplication Gate ] ──(New Outage)──▶ [ 3-Tier AI Triage ]
                                                   Groq -> Gemini -> Fallback
                                                           │
                                                           ▼
                                               [ Live Dark-Mode SRE Dashboard ]
                                               
                                               
Tech Stack

Backend: Python 3.12, FastAPI, Uvicorn, HTTPX, Pydantic v2

Database: SQLite (aiosqlite) with Write-Ahead Logging (WAL) & foreign-key cascades

AI Triage: Groq SDK (AsyncGroq), Google GenAI SDK (google-genai)

Frontend: Server-rendered Jinja2 + Vanilla JS live-polling dashboard

Containerization: Docker (python:3.12-slim)

Quick Start (Local)

# 1. Clone the repository
git clone [https://github.com/sudiptapanda2004/cloud-api-health-monitor.git](https://github.com/sudiptapanda2004/cloud-api-health-monitor.git)
cd cloud-api-health-monitor

# 2. Create and activate virtual environment
python -m venv venv
# Windows PowerShell:
.\venv\Scripts\Activate.ps1
# macOS / Linux:
source venv/bin/activate

# 3. Install dependencies
pip install -r requirements.txt

# 4. Configure environment variables
cp .env.example .env
# Add your GROQ_API_KEY and/or GEMINI_API_KEY in .env

# 5. Run the application
uvicorn app.main:app --reload

Open http://127.0.0.1:8000 for the live SRE dashboard, or http://127.0.0.1:8000/docs for Swagger API documentation.

Quick Start (Docker)

docker build -t cloud-api-health-monitor .
docker run -p 8000:8000 --env-file .env cloud-api-health-monitor

