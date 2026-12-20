"""Read the existing Render registry only for a verified match on Korean staging."""

import asyncio
import hashlib
import json
import math
import os
import re
from typing import Optional

import httpx

from building_footprint import FIELD_SOURCE_KEYS, _point_in_polygon
from official_building_registry import building_hub_query_from_management_number


REGISTRY_URL = "https://uav-dashboard.onrender.com/api/building-footprint"
STAGING_HOST = "uav-dashboard-staging.onrender.com"
FIELDS = {
    "height_m": ("heit", "buld_hg"),
    "floor_count": ("grndFlrCnt", "gro_flo_co"),
    "building_name": ("bldNm", "buld_nm"),
    "far_percent": ("vlRat", "far_percent"),
    "bcr_percent": ("bcRat", "bcr_percent"),
}


def _mapping(value):
    return value if isinstance(value, dict) else {}


_DIMENSIONS = ("height_m", "floor_count", "far_percent", "bcr_percent")
_DIMENSION_KEYS = frozenset(key for field in _DIMENSIONS for key in FIELD_SOURCE_KEYS[field])


def _geometry_properties(properties):
    return {k: v for k, v in _mapping(properties).items() if k not in _DIMENSION_KEYS}


def _valid_footprint(data):
    return (
        data.get("available") is True and data.get("official_selection_match") is True
        and data.get("official_footprint_available") is True and data.get("official_geometry_receipt") is True
        and data.get("stale_cache") is False and data.get("source_origin") == "vworld_wfs"
        and data.get("source") in ("vworld_wfs", "vworld_cache_receipt")
        and isinstance(data.get("geometry"), list) and len(data["geometry"]) >= 4
    )


def _valid_value(key, value):
    if key == "building_name":
        return isinstance(value, str) and 0 < len(value.strip()) <= 200
    if key == "floor_count":
        return type(value) is int and value > 0
    if type(value) not in (float, int) or not 0 <= value <= 1e6 or not math.isfinite(value):
        return False
    return key != "height_m" or value > 0


def map_geometry_receipt(data, lat, lon, sid):
    """Bind the public map outline to the exact selected ring. This is not flight evidence."""
    selection = _mapping(data.get("building_selection"))
    polygon = _mapping(selection.get("official_footprint_receipt"))
    ring = data.get("geometry")
    management = selection.get("bd_mgt_sn")
    if not (
        sid and sid == data.get("selection_id") == selection.get("selection_id")
        and _valid_footprint(data) and polygon.get("kind") == "verified_building_footprint"
        and polygon.get("source_origin") == "vworld_wfs" and polygon.get("point_inside") is True
        and polygon.get("geometry") == ring and ring[0] == ring[-1]
        and isinstance(management, str) and re.fullmatch("[0-9]{25}", management)
        and management == _mapping(data.get("properties")).get("bd_mgt_sn")
    ):
        return None
    if not all(isinstance(p, list) and len(p) == 2
               and all(type(v) in (int, float) and math.isfinite(v) for v in p)
               and -180 <= p[0] <= 180 and -90 <= p[1] <= 90 for p in ring):
        return None
    if len({tuple(point) for point in ring}) < 3 or not _point_in_polygon(lon, lat, ring):
        return None
    return {
        "kind": "official_building_geometry", "selection_id": sid, "bd_mgt_sn": management,
        "source_origin": "vworld_wfs",
        "geometry_hash": hashlib.sha256(json.dumps(ring, separators=(",", ":")).encode()).hexdigest(),
    }


def map_height_receipt(data, lat, lon, sid):
    geometry = map_geometry_receipt(data, lat, lon, sid)
    if not geometry:
        return None
    selection = data["building_selection"]
    receipt = _mapping(selection.get("official_registry_receipt"))
    height = _mapping(selection.get("fields")).get("height_m")
    field = _mapping(selection.get("field_sources")).get("height_m")
    if not (
        selection.get("status") == data.get("registry_status") == "official_verified"
        and not selection.get("reason") and not data.get("registry_reason")
        and receipt == data.get("registry_receipt") and receipt.get("kind") == "molit_building_hub_title"
        and receipt.get("bd_mgt_sn") == geometry["bd_mgt_sn"]
        and isinstance(receipt.get("record_id"), str) and re.fullmatch("[0-9]{1,50}", receipt["record_id"])
        and _valid_value("height_m", height) and height == data["properties"].get("buld_hg")
        and field == _mapping(data.get("field_sources")).get("height_m")
        and field == {"source": "molit_building_hub", "status": "official_verified",
                      "property_key": "heit", "value": height}
    ):
        return None
    return {**geometry, "kind": "official_building_height", "source": "molit_building_hub",
            "height_m": height, "record_id": receipt["record_id"]}


def merge_registry(local: dict, data: dict, sid: str) -> Optional[dict]:
    """Check the envelope, both receipts and each field before copying any value."""
    data = _mapping(data)
    selection = _mapping(data.get("building_selection"))
    polygon = _mapping(selection.get("official_footprint_receipt"))
    receipt = _mapping(selection.get("official_registry_receipt"))
    properties = _mapping(local.get("properties"))
    management = properties.get("bd_mgt_sn")
    count = receipt.get("record_count")
    origin = _mapping(data.get("properties"))
    if not (
        sid and data.get("selection_id") == selection.get("selection_id") == sid
        and _valid_footprint(local) and _valid_footprint(data)
        and data.get("official_available") is True
        and data.get("registry_status") == data.get("status") == selection.get("status") == "official_verified"
        and not data.get("registry_reason") and not selection.get("reason")
        and data.get("native_feature_id") == selection.get("native_feature_id") == local.get("native_feature_id")
        and polygon.get("native_feature_id") == receipt.get("native_feature_id") == local.get("native_feature_id")
        and polygon.get("kind") == "verified_building_footprint" and polygon.get("point_inside") is True
        and polygon.get("source_origin") == "vworld_wfs"
        and data.get("geometry") == polygon.get("geometry") == local.get("geometry")
        and isinstance(management, str) and re.fullmatch("[0-9]{25}", management)
        and origin.get("bd_mgt_sn") == selection.get("bd_mgt_sn") == receipt.get("bd_mgt_sn") == management
        and data.get("registry_receipt") == receipt and receipt.get("kind") == "molit_building_hub_title"
        and receipt.get("query") and receipt["query"] == building_hub_query_from_management_number(management)
        and isinstance(receipt.get("record_id"), str) and re.fullmatch("[0-9]{1,50}", receipt["record_id"])
        and type(count) is int and count > 0
        and receipt.get("selection") == ("single_record" if count == 1 else "building_name_match")
        and selection.get("source_chain") == data.get("source_chain") == [local["source"], "molit_building_hub"]
    ):
        return None

    fields = _mapping(selection.get("fields"))
    sources = _mapping(selection.get("field_sources"))
    if "height_m" not in fields or (count > 1 and "building_name" not in fields):
        return None
    # Strip local dimensions so a missing registry value cannot inherit a cached estimate.
    clean = _geometry_properties(properties)
    field_sources = {}
    for key, (provider_key, property_key) in FIELDS.items():
        clean.pop(property_key, None)
        if key not in fields:
            continue
        value = fields[key]
        expected = {"source": "molit_building_hub", "status": "official_verified",
                    "property_key": provider_key, "value": value}
        if not (_valid_value(key, value) and sources.get(key) == expected
                and _mapping(data.get("field_sources")).get(key) == expected
                and origin.get(property_key) == value):
            return None
        clean[property_key] = value
        field_sources[key] = expected
    return {
        **local, "properties": clean, "display_name": clean.get("buld_nm"), "field_sources": field_sources,
        "source_chain": [local["source"], "molit_building_hub", "render_registry"],
        "registry_status": "official_verified", "registry_reason": None, "official_building_data": True,
        "registry_receipt": {key: receipt[key] for key in (
            "kind", "query", "record_id", "bd_mgt_sn", "record_count", "selection"
        )} | {"native_feature_id": local.get("native_feature_id")},
    }


async def _read_registry(lat, lon, sid):
    # The free Render service can take tens of seconds to start after being idle.
    async with httpx.AsyncClient(timeout=42, follow_redirects=False) as client:
        response = await client.get(REGISTRY_URL, params={"lat": lat, "lon": lon, "selection_id": sid})
    if response.status_code != 200 or "application/json" not in response.headers.get("content-type", ""):
        return None
    return response.json()


_pending = {}


async def _request_registry(lat, lon, sid):
    try:
        deadline = asyncio.get_running_loop().time() + 45
        remote = await asyncio.wait_for(_read_registry(lat, lon, sid), timeout=45)
        if (_mapping(remote).get("selection_id") == sid
                and remote.get("registry_status") == "unavailable"
                and remote.get("registry_reason") in ("molit_building_hub_upstream_http_503",
                                                       "molit_building_hub_timeout",
                                                       "molit_building_hub_network_error")
                and deadline - asyncio.get_running_loop().time() >= 3):
            await asyncio.sleep(0.3)
            remote = await asyncio.wait_for(_read_registry(lat, lon, sid),
                                            timeout=min(8, deadline - asyncio.get_running_loop().time()))
        return remote
    except (httpx.HTTPError, ValueError, asyncio.TimeoutError):
        return None


async def enrich_staging_registry(local: dict, lat: float, lon: float, sid: Optional[str]) -> dict:
    if not (sid and os.getenv("RENDER_EXTERNAL_HOSTNAME") == STAGING_HOST
            and local.get("registry_reason") in {
                "molit_building_hub_key_not_configured", "molit_building_hub_timeout",
                "molit_building_hub_network_error", "molit_building_hub_upstream_http_502",
                "molit_building_hub_upstream_http_503", "molit_building_hub_upstream_http_504",
            }
            and _valid_footprint(local) and _point_in_polygon(lon, lat, local["geometry"])):
        return local
    # Concurrent height, footprint and canyon requests share transport only.
    # Every caller still checks its own local geometry and the full receipt.
    loop = asyncio.get_running_loop()
    key = (loop, lat, lon, sid)
    task = _pending.get(key)
    if task is None or task.done():
        task = loop.create_task(_request_registry(lat, lon, sid))
        _pending[key] = task

        def discard(done):
            if _pending.get(key) is done:
                _pending.pop(key)

        task.add_done_callback(discard)
    remote = await asyncio.shield(task)
    merged = merge_registry(local, remote, sid)
    if merged:
        return merged
    return {
        **local, "registry_reason": "render_registry_unverified",
        "properties": _geometry_properties(local.get("properties")),
        "field_sources": {k: v for k, v in _mapping(local.get("field_sources")).items()
                          if k not in _DIMENSIONS},
    }
