"""Display-only KMA SYNOP observations. Never passed to flight evaluation."""

import asyncio
from datetime import datetime, timezone
import math
import re
from typing import Optional

import httpx


REFERENCE_URL = "https://uav-api-staging.cctvmonitor-live.workers.dev/api/kma/surface-reference"


def verified_reference(payload: dict, selection_id: str) -> Optional[dict]:
    if not (
        isinstance(payload, dict) and selection_id and payload.get("selection_id") == selection_id
        and payload.get("source") == "kma_wis2_synop" and payload.get("status") == "reference_only"
        and payload.get("authoritative") is False and payload.get("official_available") is False
    ):
        return None
    obs = payload.get("observation")
    if not isinstance(obs, dict):
        return None
    station_id = obs.get("station_id")
    name = obs.get("station_name")
    if not isinstance(station_id, str) or not re.fullmatch(r"0-20000-0-47\d{3}", station_id):
        return None
    if not isinstance(name, str) or not 1 <= len(name.strip()) <= 80:
        return None
    try:
        observed = datetime.fromisoformat(str(obs.get("observed_at_utc")).replace("Z", "+00:00"))
        age = (datetime.now(timezone.utc) - observed).total_seconds()
    except (TypeError, ValueError, OverflowError):
        return None
    if not 0 <= age < 3600:
        return None
    result = {"station_id": station_id, "station_name": name.strip(),
              "observed_at_utc": observed.astimezone(timezone.utc).isoformat()}
    for key, low, high in (
        ("distance_km", 0, 50), ("wind_speed_mps", 0, 150), ("wind_direction_deg", 0, 360),
        ("visibility_km", 0, 200), ("temperature_c", -90, 65),
    ):
        value = obs.get(key)
        if value is None and key in ("visibility_km", "temperature_c"):
            result[key] = None
            continue
        if type(value) not in (int, float) or not low <= value <= high or not math.isfinite(value):
            return None
        result[key] = value
    return result


async def fetch_surface_reference(lat: float, lon: float, selection_id: str) -> Optional[dict]:
    if not selection_id or not (-90 <= lat <= 90 and -180 <= lon <= 180):
        return None
    params = {"lat": lat, "lon": lon, "selection_id": selection_id}
    async with httpx.AsyncClient(timeout=5.5, follow_redirects=False) as client:
        for attempt in range(2):
            try:
                response = await asyncio.wait_for(client.get(REFERENCE_URL, params=params), timeout=5.5)
                if response.status_code == 200:
                    return verified_reference(response.json(), selection_id)
                if response.status_code not in (502, 503, 504) or "retry-after" in response.headers:
                    return None
            except (httpx.TimeoutException, httpx.NetworkError, asyncio.TimeoutError):
                pass
            except (httpx.HTTPError, ValueError):
                return None
            if not attempt:
                await asyncio.sleep(0.2)
    return None
