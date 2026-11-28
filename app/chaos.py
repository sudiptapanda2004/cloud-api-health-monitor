import asyncio
from fastapi import APIRouter, HTTPException
from fastapi.responses import JSONResponse

router = APIRouter(prefix="/chaos", tags=["Chaos Simulator"])

# In-memory switch that controls how /chaos/service behaves right now
CHAOS_STATE = {"mode": "healthy"}
VALID_MODES = {"healthy", "502", "429", "slow"}


@router.get("/mode")
async def get_chaos_mode():
    """Returns the current simulated health mode."""
    return CHAOS_STATE


@router.post("/mode/{mode}")
async def set_chaos_mode(mode: str):
    """Switches /chaos/service between healthy, 502 crash, 429 rate-limit, or slow."""
    if mode not in VALID_MODES:
        raise HTTPException(
            status_code=400,
            detail=f"Invalid mode '{mode}'. Choose from: {sorted(VALID_MODES)}",
        )
    CHAOS_STATE["mode"] = mode
    return {"message": f"Chaos simulator switched to '{mode}'", "mode": mode}


@router.get("/service")
async def simulated_microservice():
    """A demo microservice that breaks or slows down based on CHAOS_STATE."""
    mode = CHAOS_STATE["mode"]

    if mode == "502":
        return JSONResponse(
            status_code=502,
            content={"error": "Upstream payment worker connection refused"},
            headers={"Server": "nginx/1.25.3", "X-Cache": "MISS"},
        )

    if mode == "429":
        return JSONResponse(
            status_code=429,
            content={"error": "API rate limit exceeded for tenant"},
            headers={
                "Server": "cloudflare",
                "Retry-After": "60",
                "X-RateLimit-Remaining": "0",
            },
        )

    if mode == "slow":
        # Non-blocking 2.2-second delay to trigger a latency threshold breach
        await asyncio.sleep(2.2)
        return {"status": "degraded", "detail": "Database query lock caused high latency"}

    return {"status": "ok", "service": "Simulated Checkout Microservice"}