from typing import Dict, List, Literal, Optional
from pydantic import BaseModel, Field


class EndpointCreate(BaseModel):
    """Data rules for adding a new website/API to monitor."""
    name: str = Field(..., min_length=2, max_length=80)
    url: str = Field(..., pattern=r"^https?://.+")
    expected_status: int = Field(default=200, ge=100, le=599)
    latency_threshold_ms: int = Field(default=1500, ge=100, le=30000)


class PingResult(BaseModel):
    """Forensic telemetry snapshot captured from a single health check."""
    endpoint_id: int
    status_code: Optional[int] = None
    latency_ms: float
    ssl_days_remaining: Optional[int] = None
    ssl_issuer: Optional[str] = None
    tls_version: Optional[str] = None
    is_healthy: bool
    error_signature: Optional[str] = None
    error_detail: Optional[str] = None
    response_headers: Dict[str, str] = Field(default_factory=dict)
    body_snippet: Optional[str] = None


class AITriageReport(BaseModel):
    """Strict form the LLM must fill out when an incident happens."""
    probable_root_cause: str
    failure_layer: Literal[
        "DNS",
        "TLS/SSL",
        "Network/Timeout",
        "Application 5xx",
        "Client/Rate-Limit 4xx",
        "Latency Anomaly",
        "Unknown",
    ]
    severity: Literal["P1-Critical", "P2-High", "P3-Warning"]
    confidence_score: float = Field(..., ge=0.0, le=1.0)
    remediation_steps: List[str] = Field(..., min_length=1, max_length=5)
    curl_reproduce_cmd: str