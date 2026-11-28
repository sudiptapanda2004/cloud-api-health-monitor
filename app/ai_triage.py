import asyncio
import json
import os
from dotenv import load_dotenv
from google import genai
from groq import AsyncGroq

from app.models import AITriageReport, PingResult

# Load GROQ_API_KEY and GEMINI_API_KEY from .env into environment variables
load_dotenv()

GROQ_MODEL = "openai/gpt-oss-120b"
GEMINI_MODEL = "gemini-3.8-flash"

SYSTEM_PROMPT = """You are a senior Site Reliability Engineer (SRE) performing automated incident triage.
Analyze the HTTP/TLS diagnostic evidence and return ONLY a valid JSON object matching this exact schema:
{
  "probable_root_cause": "concise 1-2 sentence technical diagnosis",
  "failure_layer": "one of: DNS | TLS/SSL | Network/Timeout | Application 5xx | Client/Rate-Limit 4xx | Latency Anomaly | Unknown",
  "severity": "one of: P1-Critical | P2-High | P3-Warning",
  "confidence_score": 0.0 to 1.0,
  "remediation_steps": ["concrete step 1", "concrete step 2", "concrete step 3"],
  "curl_reproduce_cmd": "exact curl -i command to reproduce the issue"
}"""


def _build_evidence_prompt(endpoint_name: str, url: str, ping: PingResult) -> str:
    """Packages raw telemetry into a structured forensic brief for the LLM."""
    evidence = {
        "service_name": endpoint_name,
        "target_url": url,
        "status_code": ping.status_code,
        "latency_ms": round(ping.latency_ms, 2),
        "ssl_days_remaining": ping.ssl_days_remaining,
        "ssl_issuer": ping.ssl_issuer,
        "tls_version": ping.tls_version,
        "error_signature": ping.error_signature,
        "error_detail": ping.error_detail,
        "response_headers": ping.response_headers,
        "body_snippet": ping.body_snippet,
    }
    return f"Diagnose this live API incident:\n{json.dumps(evidence, indent=2)}"


async def _triage_with_groq(prompt: str) -> AITriageReport:
    """Tier 1: Fast structured JSON diagnosis via Groq."""
    api_key = os.getenv("GROQ_API_KEY")
    if not api_key or "paste_your" in api_key:
        raise ValueError("GROQ_API_KEY is missing")

    client = AsyncGroq(api_key=api_key)
    response = await client.chat.completions.create(
        model=GROQ_MODEL,
        messages=[
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": prompt},
        ],
        response_format={"type": "json_object"},
        temperature=0.2,
    )
    raw_json = response.choices[0].message.content
    return AITriageReport.model_validate_json(raw_json)


def _call_gemini_sync(api_key: str, prompt: str) -> AITriageReport:
    """Synchronous Gemini SDK call wrapped in a thread below so it never blocks FastAPI."""
    client = genai.Client(api_key=api_key)
    response = client.models.generate_content(
        model=GEMINI_MODEL,
        contents=f"{SYSTEM_PROMPT}\n\n{prompt}",
        config={
            "response_mime_type": "application/json",
            "response_json_schema": AITriageReport.model_json_schema(),
            "temperature": 0.2,
        },
    )
    return AITriageReport.model_validate_json(response.text)


async def _triage_with_gemini(prompt: str) -> AITriageReport:
    """Tier 2: Backup structured diagnosis via Gemini."""
    api_key = os.getenv("GEMINI_API_KEY")
    if not api_key or "paste_your" in api_key:
        raise ValueError("GEMINI_API_KEY is missing")

    return await asyncio.to_thread(_call_gemini_sync, api_key, prompt)


def _fallback_report(url: str, ping: PingResult) -> AITriageReport:
    """Tier 3: Deterministic safety net if both cloud LLMs are unavailable."""
    return AITriageReport(
        probable_root_cause=f"Automated fallback: endpoint failed with {ping.error_signature} ({ping.error_detail or 'no details'}).",
        failure_layer="Unknown",
        severity="P2-High",
        confidence_score=0.4,
        remediation_steps=[
            f"Run a manual HTTP probe against {url} to verify reachability.",
            "Inspect upstream reverse-proxy and application logs for matching timestamps.",
            "Check network connectivity and TLS certificate validity.",
        ],
        curl_reproduce_cmd=f"curl -i -sS --max-time 10 {url}",
    )


async def analyze_incident(
    endpoint_name: str, url: str, ping: PingResult
) -> AITriageReport:
    """Main entry point: tries Groq -> fails over to Gemini -> falls back safely."""
    prompt = _build_evidence_prompt(endpoint_name, url, ping)

    try:
        report = await _triage_with_groq(prompt)
        print(f"[AI Triage] Diagnosed '{endpoint_name}' using Groq ({GROQ_MODEL})")
        return report
    except Exception as groq_err:
        print(f"[AI Triage] Groq unavailable ({groq_err}). Failing over to Gemini...")

    try:
        report = await _triage_with_gemini(prompt)
        print(f"[AI Triage] Diagnosed '{endpoint_name}' using Gemini ({GEMINI_MODEL})")
        return report
    except Exception as gemini_err:
        print(f"[AI Triage] Gemini unavailable ({gemini_err}). Using deterministic fallback.")
        return _fallback_report(url, ping)