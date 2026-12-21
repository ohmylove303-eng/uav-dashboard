"""
🚁 UAV 도시 운용판정 시스템 - FastAPI 백엔드
4중 게이트 시스템 + 실시간 기상 연동 + 기종별 맞춤 판정
"""

from fastapi import FastAPI, HTTPException, Header, Request
from fastapi.exception_handlers import request_validation_exception_handler
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse, JSONResponse, Response
from pydantic import BaseModel, ConfigDict, Field, StringConstraints
from typing import Annotated, Optional, List, Dict, Any
from datetime import datetime, timedelta, timezone
from enum import Enum
import httpx
import asyncio
import logging
import os
import json
import math
import re
import secrets
import time
from urllib.parse import unquote
from uuid import NAMESPACE_URL, uuid5
from evaluation_authority import (
    WeatherEvidenceContext,
    bind_correlation,
    build_weather_evidence as _build_weather_evidence,
)
from urban_canyon import measure_facade_gap
from surface_reference import fetch_surface_reference
from minute_reference import fetch_minute_reference
from render_registry import enrich_staging_registry, map_geometry_receipt, map_height_receipt
from vworld_status import is_vworld_key_expired, is_vworld_maintenance, registered_domain, vworld_referer as _vworld_referer
from official_building_registry import enrich_verified_footprint, service_key_configured as molit_building_hub_key_configured

LOGGER = logging.getLogger(__name__)

app = FastAPI(
    title="UAV Urban Ops API",
    description="승리 도시지역 드론 운용 판단 프로그램",
    version="2.2.0"
)

CACHE_WRITE_TOKEN_ENV_KEY = "UAV_CACHE_WRITE_TOKEN"
CACHE_WRITE_PATH = "/api/building-footprint/cache"
SelectionId = Annotated[
    str,
    StringConstraints(
        pattern=r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$"
    ),
]


def _cache_write_rejection(status_code: int, reason: str) -> JSONResponse:
    return JSONResponse(
        status_code=status_code,
        content={
            "status": "unavailable",
            "reason": reason,
            "source_chain": ["render_internal_cache"],
            "official_available": False,
            "audit_receipt": {
                "event": "building_footprint_cache_write",
                "outcome": "rejected",
                "reason": reason,
            },
        },
    )


@app.exception_handler(RequestValidationError)
async def typed_request_validation_error(request: Request, error: RequestValidationError) -> Response:
    if any(tuple(item.get("loc", ()))[-1:] == ("selection_id",) for item in error.errors()):
        return JSONResponse(
            status_code=422,
            content={
                "status": "unavailable",
                "reason": "invalid_selection_id",
                "source_chain": ["render_validation"],
                "official_available": False,
            },
        )
    return await request_validation_exception_handler(request, error)

# Static 폴더 마운트
app.mount("/static", StaticFiles(directory="static"), name="static")

# CORS 설정
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

@app.middleware("http")
async def add_no_cache_header(request, call_next):
    if request.method == "POST" and request.url.path == CACHE_WRITE_PATH:
        configured_token = (os.getenv(CACHE_WRITE_TOKEN_ENV_KEY) or "").strip()
        if not configured_token:
            response = _cache_write_rejection(503, "cache_write_auth_unavailable")
        else:
            supplied_authorization = request.headers.get("authorization") or ""
            expected_authorization = f"Bearer {configured_token}"
            if not secrets.compare_digest(supplied_authorization, expected_authorization):
                response = _cache_write_rejection(401, "cache_write_auth_required")
            else:
                response = await call_next(request)
    else:
        response = await call_next(request)
    response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
    response.headers["Pragma"] = "no-cache"
    response.headers["Expires"] = "0"
    return response

CLIENT_RUNTIME_ENV_KEYS = (
    "VITE_API_URL",
    "VITE_API_BASE_URL",
    "VITE_VWORLD_API_KEY",
    "VITE_VWORLD_3D_API_KEY",
    "VITE_VWORLD_KEY",
    "NEXT_PUBLIC_VWORLD_API_KEY",
)

# WFS building and road geometry credentials are server-only. Do not add these
# names to CLIENT_RUNTIME_ENV_KEYS or accept browser-prefixed fallbacks here.
# VWORLD_API_KEY remains as a Render compatibility name; runtime-config.js does
# not publish it to browsers.
SERVER_ONLY_VWORLD_DATA_ENV_KEYS = (
    "VWORLD_OFFICIAL_DATA_API_KEY",
    "VWORLD_DATA_API_KEY",
    "VWORLD_API_KEY",
)


@app.get("/runtime-config.js")
async def runtime_config_js():
    runtime_config = {}
    for key in CLIENT_RUNTIME_ENV_KEYS:
        value = os.getenv(key)
        if value:
            runtime_config[key] = value

    payload = "window.__UAV_RUNTIME_CONFIG__ = " + json.dumps(runtime_config, ensure_ascii=False) + ";"
    return Response(content=payload, media_type="application/javascript")


@app.get("/drone.svg")
async def drone_icon():
    return FileResponse('static/drone.svg')


@app.get("/")
async def read_root():
    return FileResponse('static/index.html')

# ============================================
# 모델 정의
# ============================================

class JudgmentLevel(str, Enum):
    HOLD = "HOLD"
    GO = "GO"
    RESTRICT = "RESTRICT"
    NO_GO = "NO_GO"

class DroneModel(str, Enum):
    MINI_3 = "DJI Mini 3 Pro"
    MAVIC_3 = "DJI Mavic 3"
    MATRICE_300 = "DJI Matrice 300 RTK"
    INSPIRE_3 = "DJI Inspire 3"
    CUSTOM = "Custom (Generic)"

# 기종별 내풍성 스펙 (m/s)
DRONE_SPECS = {
    DroneModel.MINI_3: {"wind": 10.7, "gust": 13.0, "desc": "소형 (한계 10.7m/s)"},
    DroneModel.MAVIC_3: {"wind": 12.0, "gust": 15.0, "desc": "준전문가용 (한계 12m/s)"},
    DroneModel.MATRICE_300: {"wind": 15.0, "gust": 18.0, "desc": "산업용 (한계 15m/s)"},
    DroneModel.INSPIRE_3: {"wind": 14.0, "gust": 16.0, "desc": "전문 촬영용 (한계 14m/s)"},
    DroneModel.CUSTOM: {"wind": 10.0, "gust": 12.0, "desc": "일반 기준 (한계 10m/s)"},
}

KMA_API_KEY = os.getenv("KMA_API_KEY")
KMA_CREDENTIAL_ENV_BY_CAPABILITY = {
    "surface": "KMA_SURFACE_API_KEY",
    "upper_air": "KMA_UPPER_AIR_API_KEY",
    "wind_profiler": "KMA_WIND_PROFILER_API_KEY",
}


def _normalize_kma_api_key(value: Optional[str]) -> Optional[str]:
    """Accept the raw KMA authKey value or the copied ``authKey=...`` form."""
    candidate = str(value or "").strip()
    if not candidate:
        return None
    if candidate.lower().startswith("authkey="):
        candidate = candidate.partition("=")[2]
    return unquote(candidate).strip() or None


def _kma_api_key_for(capability: str) -> Optional[str]:
    """Resolve a server-only KMA credential with legacy compatibility."""
    dedicated_name = KMA_CREDENTIAL_ENV_BY_CAPABILITY.get(capability)
    dedicated = os.getenv(dedicated_name) if dedicated_name else None
    legacy = os.getenv("KMA_API_KEY") or KMA_API_KEY
    return _normalize_kma_api_key(dedicated or legacy)


def _kma_credential_scope(capability: str) -> str:
    """Expose only the active credential path, never a credential value."""
    dedicated_name = KMA_CREDENTIAL_ENV_BY_CAPABILITY.get(capability)
    dedicated = os.getenv(dedicated_name) if dedicated_name else None
    if _normalize_kma_api_key(dedicated):
        return "dedicated"
    if _normalize_kma_api_key(os.getenv("KMA_API_KEY") or KMA_API_KEY):
        return "legacy"
    return "unconfigured"


def _kma_capability_configuration() -> Dict[str, bool]:
    """Report credential presence without returning provider credentials."""
    return {
        "surface": bool(_kma_api_key_for("surface")),
        "upper_air": bool(_kma_api_key_for("upper_air")),
        "wind_profiler": bool(_kma_api_key_for("wind_profiler")),
    }


KMA_SURFACE_STATIONS = [
    {"id": 102, "name": "백령도", "lat": 37.967, "lon": 124.630},
    {"id": 105, "name": "강릉", "lat": 37.751, "lon": 128.891},
    {"id": 108, "name": "서울", "lat": 37.571, "lon": 126.966},
    {"id": 112, "name": "인천", "lat": 37.477, "lon": 126.624},
    {"id": 119, "name": "수원", "lat": 37.272, "lon": 127.004},
    {"id": 131, "name": "청주", "lat": 36.639, "lon": 127.441},
    {"id": 133, "name": "대전", "lat": 36.372, "lon": 127.372},
    {"id": 143, "name": "대구", "lat": 35.878, "lon": 128.653},
    {"id": 156, "name": "광주", "lat": 35.173, "lon": 126.892},
    {"id": 159, "name": "부산", "lat": 35.105, "lon": 129.033},
    {"id": 165, "name": "목포", "lat": 34.817, "lon": 126.381},
    {"id": 184, "name": "제주", "lat": 33.514, "lon": 126.529},
]
KMA_DEFAULT_STATIONS = [
    {"id": 47102, "name": "백령도", "lat": 37.967, "lon": 124.630},
    {"id": 47122, "name": "오산", "lat": 37.090, "lon": 127.029},
    {"id": 47138, "name": "포항", "lat": 36.032, "lon": 129.380},
    {"id": 47169, "name": "흑산도", "lat": 34.688, "lon": 125.451},
]
WIS2_STATION_ENDPOINT = "https://wis2box.kma.go.kr/oapi/collections/stations/items/0-20000-0-{stn}?f=json"
WIND_PROFILER_MODE = os.getenv("KMA_WIND_PROFILER_MODE", "L")
WIND_PROFILER_MAX_ALT_M = float(os.getenv("KMA_WIND_PROFILER_MAX_ALT_M", "5000"))
WIS2_STATION_CACHE: Dict[int, Dict[str, Any]] = {}
WEATHER_CACHE_TTL_S = float(os.getenv("WEATHER_CACHE_TTL_S", "180"))
UPPER_AIR_CACHE_TTL_S = float(os.getenv("UPPER_AIR_CACHE_TTL_S", "900"))
WIND_PROFILER_CACHE_TTL_S = float(os.getenv("WIND_PROFILER_CACHE_TTL_S", "300"))
WEATHER_STALE_TTL_S = float(os.getenv("WEATHER_STALE_TTL_S", "1800"))
UPPER_AIR_STALE_TTL_S = float(os.getenv("UPPER_AIR_STALE_TTL_S", "21600"))
WIND_PROFILER_STALE_TTL_S = float(os.getenv("WIND_PROFILER_STALE_TTL_S", "1800"))
WEATHER_CACHE: Dict[str, Dict[str, Any]] = {}
UPPER_AIR_CACHE: Dict[str, Dict[str, Any]] = {}
WIND_PROFILER_CACHE: Dict[str, Dict[str, Any]] = {}
WEATHER_LAST_GOOD_CACHE: Dict[str, Dict[str, Any]] = {}
UPPER_AIR_LAST_GOOD_CACHE: Dict[str, Dict[str, Any]] = {}
WIND_PROFILER_LAST_GOOD_CACHE: Dict[str, Dict[str, Any]] = {}
KMA_SURFACE_REQUEST_TIMEOUT_S = float(os.getenv("KMA_SURFACE_REQUEST_TIMEOUT_S", "6.0"))
OPEN_METEO_DISPLAY_REQUEST_TIMEOUT_S = float(os.getenv("OPEN_METEO_DISPLAY_REQUEST_TIMEOUT_S", "2.0"))
KMA_UPPER_AIR_REQUEST_TIMEOUT_S = float(os.getenv("KMA_UPPER_AIR_REQUEST_TIMEOUT_S", "3.5"))
KMA_WIND_PROFILER_REQUEST_TIMEOUT_S = float(os.getenv("KMA_WIND_PROFILER_REQUEST_TIMEOUT_S", "2.5"))
SURFACE_WEATHER_REQUEST_TIMEOUT_S = max(
    float(os.getenv("SURFACE_WEATHER_REQUEST_TIMEOUT_S", "0") or 0.0),
    KMA_SURFACE_REQUEST_TIMEOUT_S + OPEN_METEO_DISPLAY_REQUEST_TIMEOUT_S + 0.5,
)
KP_REQUEST_TIMEOUT_S = float(os.getenv("KP_REQUEST_TIMEOUT_S", "2.0"))
VWORLD_WFS_API_ENDPOINTS = (
    {"url": "https://api.vworld.kr/req/wfs", "mode": "api"},
    {"url": "https://map.vworld.kr/js/wfs.do", "mode": "map"},
)
VWORLD_ROAD_ENDPOINTS = (*VWORLD_WFS_API_ENDPOINTS, {"url": "https://api.vworld.kr/req/data", "mode": "data"})
VWORLD_ROAD_LAYER = "lt_l_n3a0020000"
VWORLD_ROAD_PROPERTY_KEYS = ("rvwd", "rdln", "rdnm", "ag_geom")
VWORLD_ROAD_QUERY_RADII_M = (180, 500, 1500)
VWORLD_REQUEST_TIMEOUT_S = float(os.getenv("VWORLD_REQUEST_TIMEOUT_S", "5.0"))
CANYON_EVIDENCE_CACHE_TTL_S = float(os.getenv("CANYON_EVIDENCE_CACHE_TTL_S", "300"))
CANYON_EVIDENCE_CACHE: Dict[str, Dict[str, Any]] = {}
# Full server-side endpoint of the fixed-egress official GIS bridge. This is
# intentionally not part of runtime-config.js or any browser payload.
OFFICIAL_GIS_BRIDGE_URL = (os.getenv("OFFICIAL_GIS_BRIDGE_URL") or "").strip()
OFFICIAL_GIS_BRIDGE_TOKEN = (os.getenv("OFFICIAL_GIS_BRIDGE_TOKEN") or "").strip()
OFFICIAL_GIS_BRIDGE_TIMEOUT_S = float(os.getenv("OFFICIAL_GIS_BRIDGE_TIMEOUT_S", "6.0"))
# Set only on the dedicated bridge deployment. The primary API keeps this empty.
OFFICIAL_GIS_BRIDGE_INBOUND_TOKEN = (os.getenv("OFFICIAL_GIS_BRIDGE_INBOUND_TOKEN") or "").strip()
AUTHORITATIVE_WEATHER_SOURCE_TOKENS = (
    "kma_surface_observation",
    "kma_surface_forecast",
    "kma_surface_cache",
)
NON_AUTHORITATIVE_WEATHER_SOURCE_TOKENS = (
    "open_meteo_surface",
    "manual_surface_input",
    "surface_fallback",
    "weather_unavailable",
)
OFFICIAL_BUILDING_SOURCE_HINTS = ("official_verified", "vworld")
UNVERIFIED_BUILDING_SOURCE_HINTS = (
    "coordinate_based",
    "osm_fallback",
    "fallback",
    "heuristic",
    "manual",
    "unverified",
    "client",
    "browser",
)
SURFACE_WEATHER_REASON_TIMEOUT = "surface_weather_timeout"
SURFACE_WEATHER_REASON_HTTP = "surface_weather_http_error"
SURFACE_WEATHER_REASON_AUTH = "surface_weather_auth_denied"
SURFACE_WEATHER_REASON_QUOTA = "surface_weather_quota_exceeded"
SURFACE_WEATHER_REASON_UPSTREAM = "surface_weather_upstream_unavailable"
SURFACE_WEATHER_REASON_PARSE = "surface_weather_parse_error"
SURFACE_WEATHER_REASON_UNCONFIGURED = "surface_weather_unconfigured"
SURFACE_WEATHER_REASON_STALE = "surface_weather_stale"
SURFACE_WEATHER_REASON_FRESHNESS_INVALID = "surface_weather_freshness_invalid"
SURFACE_WEATHER_RECEIPT_TTL = timedelta(hours=1)
KST = timezone(timedelta(hours=9))

class GateResult(BaseModel):
    gate: str
    status: JudgmentLevel
    reason: str
    value: Optional[float] = None
    threshold: Optional[str] = None

class EvaluationRequest(BaseModel):
    latitude: float = Field(..., description="위도")
    longitude: float = Field(..., description="경도")
    
    # 현장 정보
    building_height: float = Field(20.0, description="건물 높이 H (m)")
    street_width: float = Field(15.0, description="도로 폭 W (m)")
    wind_alignment: str = Field("직각", description="골목-풍향 (일치/직각/불명)")
    mission_altitude: float = Field(30.0, description="임무 고도 (m)")
    
    # 하드스탑 체크
    no_fly_zone: bool = Field(False, description="비행금지구역 여부")
    crowd_area: bool = Field(False, description="인파밀집 여부")
    
    # 위성 정보
    gps_locked: int = Field(12, description="GPS 잠금 위성 수")
    glonass_locked: int = Field(6, description="GLONASS 잠금 위성 수")
    
    # 기종 선택
    drone_model: DroneModel = Field(DroneModel.MAVIC_3, description="드론 기종")

    # 기상 정보 (선택)
    wind_speed: Optional[float] = Field(None, description="풍속 (m/s)")
    gust_speed: Optional[float] = Field(None, description="돌풍 (m/s)")
    visibility: Optional[float] = Field(None, description="시정 (km)")
    precipitation_prob: Optional[float] = Field(None, description="강수확률 (%)")
    kp_index: Optional[float] = Field(None, description="Kp 지수")
    # 추가 기상 정보 (옵션)
    temperature: Optional[float] = None
    humidity: Optional[float] = None

    # 건물 provenance (선택)
    building_source: Optional[str] = Field(None, description="건물 데이터 소스")
    building_profile_source: Optional[str] = Field(None, description="건물 프로파일 소스")
    building_source_chain: Optional[List[str]] = Field(None, description="건물 소스 체인")
    building_confidence: Optional[float] = Field(None, description="건물 신뢰도 (0-1)")
    building_evidence: Optional[Dict[str, Any]] = Field(None, description="건물 근거 객체")
    road_evidence: Optional[Dict[str, Any]] = Field(None, description="도로 폭 근거 객체")
    canyon_evidence: Optional[Dict[str, Any]] = Field(None, description="건물 간 이격폭 근거 객체")
    weather_evidence: Optional[Dict[str, Any]] = Field(None, description="기상 근거 객체")
    selection_id: SelectionId = Field(..., description="브라우저 선택 상관 ID")
    correlation_id: Optional[str] = Field(None, description="백엔드 전용 판정 스냅샷 ID")


class BuildingSelection(BaseModel):
    """Immutable server-normalized receipt for one browser selection UUID."""

    model_config = ConfigDict(frozen=True)

    selection_id: str
    status: str
    reason: Optional[str] = None
    mgrs: Optional[str] = None
    address: Optional[str] = None
    bd_mgt_sn: Optional[str] = None
    native_feature_id: Optional[str] = None
    official_footprint_receipt: Optional[Dict[str, Any]] = None
    official_registry_receipt: Optional[Dict[str, Any]] = None
    fields: Dict[str, Any] = Field(default_factory=dict)
    field_sources: Dict[str, Dict[str, Any]] = Field(default_factory=dict)
    source_chain: List[str] = Field(default_factory=list)
    confidence: float = 0.0


class FootprintCacheRequest(BaseModel):
    lat: float
    lon: float
    geometry: List[List[float]]
    properties: Optional[Dict] = None
    source: str = "frontend_seed"


def _contains_credential_shaped_data(value: Any) -> bool:
    credential_names = {
        "apikey",
        "authorization",
        "bearertoken",
        "credential",
        "password",
        "secret",
    }
    if isinstance(value, list):
        return any(_contains_credential_shaped_data(item) for item in value)
    if not isinstance(value, dict):
        return False
    for key, nested_value in value.items():
        normalized_key = re.sub(r"[^a-z0-9]", "", str(key).lower())
        if normalized_key in credential_names or _contains_credential_shaped_data(nested_value):
            return True
    return False

class EvaluationResponse(BaseModel):
    timestamp: str
    location: Dict[str, float]
    weather: Dict
    urban_factors: Dict
    gates: List[GateResult]
    final_judgment: JudgmentLevel
    ews: Optional[float]
    drone_spec: Dict
    source: Optional[str] = None
    profile_source: Optional[str] = None
    source_chain: Optional[List[str]] = None
    weather_source_chain: Optional[List[str]] = None
    building_source: Optional[str] = None
    building_profile_source: Optional[str] = None
    building_source_chain: Optional[List[str]] = None
    building_confidence: Optional[float] = None
    stale_cache: Optional[bool] = None
    upper_air_profile: Optional[Dict] = None
    wind_profiler_profile: Optional[Dict] = None
    selected_layer: Optional[Dict] = None
    profile_layers: Optional[List[Dict]] = None
    building_evidence: Optional[Dict] = None
    road_evidence: Optional[Dict] = None
    canyon_evidence: Optional[Dict] = None
    weather_evidence: Optional[Dict] = None
    input_quality: Optional[Dict] = None
    official_available: bool = False
    selection_id: Optional[str] = None
    correlation_id: Optional[str] = None
    building_selection: Optional[Dict[str, Any]] = None


class RoutePoint(BaseModel):
    lat: float
    lon: float


class CorridorAnalysisRequest(BaseModel):
    point_a: RoutePoint
    point_b: RoutePoint
    altitude: float = Field(50.0, ge=5.0, le=500.0)
    segment_count: int = Field(5, ge=2, le=20)
    drone_type: str = Field(DroneModel.MAVIC_3.value)


def _round_coord(value: float, precision: int = 3) -> float:
    return round(value, precision)


def _cache_get(store: Dict[str, Dict[str, Any]], key: str, ttl_s: float):
    entry = store.get(key)
    if not entry:
        return None
    if (time.time() - entry["ts"]) > ttl_s:
        store.pop(key, None)
        return None
    return entry["value"]


def _cache_set(store: Dict[str, Dict[str, Any]], key: str, value: Any):
    store[key] = {"ts": time.time(), "value": value}
    return value


def _cache_get_stale(store: Dict[str, Dict[str, Any]], key: str, max_age_s: float):
    entry = store.get(key)
    if not entry:
        return None
    if (time.time() - entry["ts"]) > max_age_s:
        store.pop(key, None)
        return None
    return entry["value"]


def _mark_stale_payload(value: Any):
    if value is None:
        return None
    if isinstance(value, dict):
        marked = dict(value)
        marked["stale_cache"] = True
        return marked
    return value


def _cache_key_for_latlon(lat: float, lon: float) -> str:
    return f"{_round_coord(lat)},{_round_coord(lon)}"


def _canyon_cache_key(
    lat: float,
    lon: float,
    road_name: Optional[str],
    selection_id: Optional[str] = None,
    target_identifier: Optional[Dict[str, str]] = None,
) -> str:
    normalized_road_name = " ".join(str(road_name or "").split()).lower()
    identifier = target_identifier or {}
    return (
        f"{_round_coord(lat, 5)},{_round_coord(lon, 5)}:{normalized_road_name}:"
        f"{selection_id or ''}:{identifier.get('kind', '')}:{identifier.get('value', '')}"
    )


def _mark_source_suffix(payload: Optional[Dict[str, Any]], suffix: str, fallback_source: str) -> Optional[Dict[str, Any]]:
    if not payload:
        return payload
    marked = dict(payload)
    marked["stale_cache"] = True
    marked["source"] = f'{marked.get("source", fallback_source)} + {suffix}'
    return marked


def _normalize_source_chain(*parts: Any) -> List[str]:
    chain: List[str] = []
    seen = set()
    for part in parts:
        if part is None:
            continue
        values = part if isinstance(part, (list, tuple, set)) else [part]
        for value in values:
            token = str(value).strip()
            if not token or token in seen:
                continue
            chain.append(token)
            seen.add(token)
    return chain


def _attach_api_contract(
    payload: Dict[str, Any],
    selection_id: Optional[str],
    official_available: Optional[bool] = None,
    status: Optional[str] = None,
) -> Dict[str, Any]:
    contracted = dict(payload)
    is_official = bool(
        official_available
        if official_available is not None
        else contracted.get("official_available", contracted.get("official_footprint_available", False))
    )
    is_available = bool(contracted.get("available", is_official))
    contracted["official_available"] = is_official
    contracted["status"] = status or contracted.get("status") or (
        "official_verified" if is_official else ("estimated" if is_available else "unavailable")
    )
    contracted["selection_id"] = selection_id
    contracted["source_chain"] = _normalize_source_chain(contracted.get("source_chain"), contracted.get("source"))
    return contracted


def _build_building_selection(selection_id: str, footprint: Dict[str, Any]) -> BuildingSelection:
    properties = footprint.get("properties") if isinstance(footprint.get("properties"), dict) else {}
    verified_properties = footprint.get("verified_properties")
    identifiers = verified_properties if isinstance(verified_properties, dict) else properties
    field_sources = footprint.get("field_sources") if isinstance(footprint.get("field_sources"), dict) else {}
    official_field_sources = {
        key: dict(source)
        for key, source in field_sources.items()
        if isinstance(source, dict) and source.get("status") == "official_verified"
    }
    field_property_keys = {
        "building_name": "buld_nm",
        "height_m": "buld_hg",
        "floor_count": "gro_flo_co",
        "far_percent": "far_percent",
        "bcr_percent": "bcr_percent",
    }
    registry_receipt = footprint.get("registry_receipt")
    registry_verified = bool(
        footprint.get("registry_status") == "official_verified"
        and isinstance(registry_receipt, dict)
    )
    official_fields = {
        key: properties.get(property_key)
        for key, property_key in field_property_keys.items()
        if registry_verified
        and key in official_field_sources
        and properties.get(property_key) is not None
    }
    footprint_receipt = footprint.get("official_footprint_receipt")
    if not isinstance(footprint_receipt, dict) and (
        footprint.get("official_geometry_receipt") and footprint.get("official_selection_match")
    ):
        footprint_receipt = {
            "kind": "verified_building_footprint",
            "native_feature_id": footprint.get("native_feature_id"),
            "source_origin": footprint.get("source_origin"),
            "point_inside": True,
            "geometry": footprint.get("geometry") or [],
        }
    official_geometry = bool(
        footprint.get("available")
        and footprint.get("official_footprint_available")
        and footprint.get("official_geometry_receipt")
        and footprint.get("official_selection_match")
        and isinstance(footprint_receipt, dict)
    )
    address = next(
        (
            str(identifiers[key]).strip()
            for key in ("road_nm_addr", "road_address", "addr", "address", "jibun_addr")
            if identifiers.get(key) is not None and str(identifiers[key]).strip()
        ),
        None,
    )
    mgrs = next(
        (
            str(identifiers[key]).strip()
            for key in ("mgrs", "MGRS")
            if identifiers.get(key) is not None and str(identifiers[key]).strip()
        ),
        None,
    )
    status = "official_verified" if official_geometry and registry_verified else "unavailable"
    return BuildingSelection(
        selection_id=selection_id,
        status=status,
        reason=None if status == "official_verified" else footprint.get("registry_reason") or footprint.get("reason") or "official_building_unavailable",
        mgrs=mgrs,
        address=address,
        bd_mgt_sn=str(identifiers.get("bd_mgt_sn") or "").strip() or None,
        native_feature_id=str(footprint.get("native_feature_id") or "").strip() or None,
        official_footprint_receipt=dict(footprint_receipt) if official_geometry else None,
        official_registry_receipt=dict(registry_receipt) if registry_verified else None,
        fields=official_fields,
        field_sources=official_field_sources,
        source_chain=_normalize_source_chain(footprint.get("source_chain")),
        confidence=float(footprint.get("confidence") or footprint.get("building_confidence") or 0.0) if official_geometry else 0.0,
    )


def _parse_source_chain(source: Optional[str]) -> List[str]:
    if not source:
        return []
    tokens = []
    for part in str(source).split(" + "):
        token = part.strip()
        if not token or token.startswith("stale_"):
            continue
        tokens.append(token)
    return _normalize_source_chain(tokens)


def _chain_to_source(chain: Optional[List[str]]) -> Optional[str]:
    normalized = _normalize_source_chain(chain or [])
    return " + ".join(normalized) if normalized else None


def _clamp(value: Optional[float], minimum: float = 0.0, maximum: float = 1.0) -> float:
    if value is None:
        return minimum
    return max(minimum, min(maximum, float(value)))


def _weather_profile_source(upper_air: Optional[Dict[str, Any]], wind_profiler: Optional[Dict[str, Any]]) -> str:
    if upper_air and wind_profiler:
        return "kma_radiosonde_wind_profiler"
    if upper_air:
        return "kma_radiosonde"
    if wind_profiler:
        return "kma_wind_profiler"
    return "surface_only"


def _attach_weather_provenance(
    weather: Dict[str, Any],
    upper_air: Optional[Dict[str, Any]] = None,
    wind_profiler: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    payload = dict(weather)
    source_chain = _normalize_source_chain(payload.get("source_chain") or [])
    if not source_chain:
        source_chain = _parse_source_chain(payload.get("source"))
    if not source_chain:
        source = str(payload.get("source") or "")
        if source.startswith("surface_fallback"):
            source_chain = ["surface_fallback"]
        elif source:
            source_chain = [source]
        else:
            source_chain = ["open_meteo_surface"]

    if upper_air and "kma_radiosonde" not in source_chain:
        source_chain.append("kma_radiosonde")
    if wind_profiler and "kma_wind_profiler" not in source_chain:
        source_chain.append("kma_wind_profiler")

    payload["source_chain"] = _normalize_source_chain(source_chain)
    payload["profile_source"] = _weather_profile_source(upper_air, wind_profiler)
    payload["stale_cache"] = bool(payload.get("stale_cache", False))
    return payload


def _source_chain_contains(source_chain: List[str], hints: tuple[str, ...]) -> bool:
    lowered = [token.lower() for token in source_chain]
    return any(any(hint in token for hint in hints) for token in lowered)


def _weather_is_authoritative(source_chain: List[str], stale_cache: bool) -> bool:
    if stale_cache:
        return False
    return _source_chain_contains(source_chain, AUTHORITATIVE_WEATHER_SOURCE_TOKENS)


def _default_weather_fields() -> Dict[str, Any]:
    return {
        "wind_speed": 5.0,
        "gust_speed": 8.0,
        "wind_direction": 0,
        "visibility": 10.0,
        "precipitation_prob": 0,
        "temperature": 20.0,
        "dew_point": 15.0,
        "humidity": 50,
        "cloud_cover": 20,
        "weather_code": 0,
        "sunrise": "06:00",
        "sunset": "18:00",
        "profile_source": "surface_only",
    }


def _make_weather_unavailable(reason: str, fallback: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    payload = _default_weather_fields()
    if fallback:
        for key in payload:
            if key in fallback:
                payload[key] = fallback[key]
    payload.update(
        {
            "available": False,
            "authoritative": False,
            "authority_source": None,
            "reason": reason,
            "source": "weather_unavailable",
            "source_chain": ["weather_unavailable", reason],
            "stale_cache": bool(fallback and fallback.get("stale_cache")),
        }
    )
    return payload


def _make_fresh_weather_cache_payload(payload: Dict[str, Any]) -> Dict[str, Any]:
    cached = dict(payload)
    cached["source"] = "kma_surface_cache"
    cached["source_chain"] = _normalize_source_chain(["kma_surface_cache"], payload.get("source_chain") or payload.get("source"))
    cached["available"] = True
    cached["authoritative"] = True
    cached["authority_source"] = "kma_surface_cache"
    cached["stale_cache"] = False
    if isinstance(cached.get("receipt"), dict):
        receipt = dict(cached["receipt"])
        receipt["authority_source"] = "kma_surface_cache"
        receipt["source"] = "kma_surface_cache"
        receipt["source_chain"] = _normalize_source_chain(["kma_surface_cache"], receipt.get("source_chain"))
        receipt["stale_cache"] = False
        cached["receipt"] = receipt
    return cached


class SurfaceWeatherFetchError(Exception):
    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason


def _surface_weather_http_reason(status_code: int, body: str = "") -> str:
    """Return a stable KMA failure class without returning the upstream body."""

    status = int(status_code)
    text = body[:4096].upper()
    auth_markers = (
        "INVALID AUTH",
        "AUTHENTICATION",
        "UNAUTHORIZED",
        "FORBIDDEN",
        "등록되지 않은 인증키",
        "인증키가 유효하지",
    )
    if status in {401, 403}:
        return SURFACE_WEATHER_REASON_AUTH
    if status == 429:
        return SURFACE_WEATHER_REASON_QUOTA
    if status >= 500:
        return SURFACE_WEATHER_REASON_UPSTREAM
    if any(marker in text for marker in auth_markers):
        return SURFACE_WEATHER_REASON_AUTH
    if "LIMITED_NUMBER_OF_SERVICE_REQUESTS" in text:
        return SURFACE_WEATHER_REASON_QUOTA
    return SURFACE_WEATHER_REASON_HTTP


def _surface_weather_values(payload: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "wind_speed": round(float(payload.get("wind_speed", 0.0)), 3),
        "gust_speed": round(float(payload.get("gust_speed", 0.0)), 3),
        "visibility": round(float(payload.get("visibility", 0.0)), 3),
        "precipitation_prob": int(round(float(payload.get("precipitation_prob", 0.0)))),
        "weather_code": int(round(float(payload.get("weather_code", 0.0)))),
    }


def _parse_surface_weather_datetime(value: Any) -> Optional[datetime]:
    text = str(value or "").strip()
    if not text:
        return None
    try:
        parsed = datetime.fromisoformat(text)
    except ValueError:
        digits = "".join(char for char in text if char.isdigit())
        if len(digits) != 12:
            return None
        try:
            parsed = datetime.strptime(digits, "%Y%m%d%H%M")
        except ValueError:
            return None
        parsed = parsed.replace(tzinfo=KST)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=KST)
    return parsed.astimezone(timezone.utc)


def _build_surface_weather_receipt(
    payload: Dict[str, Any],
    *,
    latitude: float,
    longitude: float,
    selection_id: Optional[str],
) -> Optional[Dict[str, Any]]:
    observed_at = _parse_surface_weather_datetime(payload.get("observed_at_utc"))
    expires_at = _parse_surface_weather_datetime(payload.get("expires_at_utc"))
    authority_source = str(payload.get("authority_source") or payload.get("source") or "").strip()
    source_chain = _normalize_source_chain(payload.get("source_chain") or [], authority_source)
    if observed_at is None or expires_at is None or not authority_source or not source_chain:
        return None
    receipt = {
        "kind": "kma_weather_observation",
        "authority_source": authority_source,
        "source": authority_source,
        "source_chain": source_chain,
        "stale_cache": False,
        "observed_at_utc": observed_at.isoformat(),
        "expires_at_utc": expires_at.isoformat(),
        "latitude": latitude,
        "longitude": longitude,
        "values": _surface_weather_values(payload),
    }
    if selection_id is not None:
        receipt["selection_id"] = selection_id
    if payload.get("station_id") is not None:
        receipt["station_id"] = payload.get("station_id")
    if payload.get("station_name") is not None:
        receipt["station_name"] = payload.get("station_name")
    receipt["receipt_id"] = str(
        uuid5(
            NAMESPACE_URL,
            "uav-weather:"
            + json.dumps(receipt, ensure_ascii=False, separators=(",", ":"), sort_keys=True),
        )
    )
    return receipt


def _surface_weather_freshness_reason(
    observed_at_utc: datetime,
    *,
    expires_at_utc: Optional[datetime] = None,
    now_utc: Optional[datetime] = None,
) -> Optional[str]:
    current_time = now_utc or datetime.now(timezone.utc)
    if observed_at_utc.tzinfo is None:
        return SURFACE_WEATHER_REASON_PARSE
    if observed_at_utc > current_time:
        return SURFACE_WEATHER_REASON_FRESHNESS_INVALID
    bounded_expires_at = observed_at_utc + SURFACE_WEATHER_RECEIPT_TTL
    if expires_at_utc is not None:
        if expires_at_utc.tzinfo is None or expires_at_utc <= observed_at_utc:
            return SURFACE_WEATHER_REASON_FRESHNESS_INVALID
        bounded_expires_at = min(bounded_expires_at, expires_at_utc)
    if bounded_expires_at <= current_time:
        return SURFACE_WEATHER_REASON_STALE
    return None


def _surface_weather_authority_reason(payload: Dict[str, Any]) -> Optional[str]:
    receipt = payload.get("receipt") if isinstance(payload.get("receipt"), dict) else {}
    observed_at = _parse_surface_weather_datetime(
        payload.get("observed_at_utc", receipt.get("observed_at_utc"))
    )
    if observed_at is None:
        return SURFACE_WEATHER_REASON_PARSE
    expires_value = payload.get("expires_at_utc", receipt.get("expires_at_utc"))
    expires_at = None
    if expires_value is not None:
        expires_at = _parse_surface_weather_datetime(expires_value)
        if expires_at is None:
            return SURFACE_WEATHER_REASON_PARSE
    return _surface_weather_freshness_reason(
        observed_at,
        expires_at_utc=expires_at,
    )


def _bind_surface_weather_to_request(
    payload: Dict[str, Any],
    *,
    latitude: float,
    longitude: float,
    selection_id: Optional[str],
) -> Dict[str, Any]:
    bound = dict(payload)
    receipt = _build_surface_weather_receipt(
        bound,
        latitude=latitude,
        longitude=longitude,
        selection_id=selection_id,
    )
    if receipt is not None:
        bound["receipt"] = receipt
    return bound


def _fresh_authoritative_weather_cache(
    *,
    cache_key: str,
    latitude: float,
    longitude: float,
    selection_id: Optional[str],
) -> Optional[Dict[str, Any]]:
    cached = _cache_get(WEATHER_CACHE, cache_key, WEATHER_CACHE_TTL_S)
    if not cached:
        return None
    source_chain = _normalize_source_chain(cached.get("source_chain") or [], cached.get("source"))
    if not _weather_is_authoritative(source_chain, False):
        return None
    if _surface_weather_authority_reason(cached) is not None:
        return None
    payload = _attach_weather_provenance(_make_fresh_weather_cache_payload(cached))
    return _bind_surface_weather_to_request(
        payload,
        latitude=latitude,
        longitude=longitude,
        selection_id=selection_id,
    )


def _weather_source_text(payload: Dict[str, Any], suffixes: Optional[List[str]] = None) -> str:
    source_chain = _normalize_source_chain(payload.get("source_chain") or [], payload.get("source"))
    base = _chain_to_source(source_chain) or str(payload.get("source") or "weather_unavailable")
    if suffixes:
        return f"{base} + {', '.join(suffixes)}"
    return base


def _build_building_evidence(request: EvaluationRequest) -> Dict[str, Any]:
    provided = dict(request.building_evidence or {})
    source_chain = _normalize_source_chain(
        provided.get("source_chain") or [],
        request.building_source_chain or [],
        request.building_source or None,
        request.building_profile_source or None,
    )
    available = bool(provided.get("available", request.building_height > 0))
    receipt = provided.get("receipt") if isinstance(provided.get("receipt"), dict) else {}
    receipt_sources = _normalize_source_chain(receipt.get("source_chain") or [], receipt.get("source"))
    height_source_text = " ".join(
        str(value or "")
        for value in (
            request.building_source,
            request.building_profile_source,
            provided.get("source"),
            provided.get("profile_source"),
            provided.get("derivation"),
            provided.get("height_source"),
            provided.get("building_height_source"),
            *source_chain,
        )
    ).lower()
    height_is_floor_derived = bool(provided.get("height_estimated_from_official_floors")) or bool(
        re.search(r"floor(?:_|-|\s)?(?:count|estimate)|official_floor_count|derived", height_source_text)
    )
    height_receipt_complete = bool(
        receipt.get("kind") == "official_building_height"
        and receipt.get("geometry_receipt") is True
        and receipt.get("selection_match") is True
        and receipt_sources
    )
    if "official_available" in provided:
        reported_official_available = bool(provided.get("official_available"))
    else:
        reported_official_available = (
            available
            and _source_chain_contains(source_chain, OFFICIAL_BUILDING_SOURCE_HINTS)
            and not _source_chain_contains(source_chain, UNVERIFIED_BUILDING_SOURCE_HINTS)
        )
    official_available = bool(
        reported_official_available
        and available
        and height_receipt_complete
        and not height_is_floor_derived
    )
    status = "official_verified" if official_available else ("estimated" if available else "unavailable")
    return {
        "available": available,
        "official_available": official_available,
        "status": status,
        "height_m": request.building_height if available else None,
        "source": request.building_source or (source_chain[0] if source_chain else "building_unavailable"),
        "profile_source": request.building_profile_source,
        "source_chain": source_chain,
        "confidence": _clamp(request.building_confidence if request.building_confidence is not None else provided.get("confidence", 0.72)),
        "height_receipt_complete": height_receipt_complete,
        "height_is_floor_derived": height_is_floor_derived,
        "reason": provided.get("reason") or (
            "official_registry_height_missing" if height_is_floor_derived else None
        ),
        "selection_id": receipt.get("selection_id"),
        "receipt": receipt,
    }


def _normalize_road_evidence(payload: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    road = dict(payload or {})
    source_chain = _normalize_source_chain(road.get("source_chain") or [], road.get("source"))
    available = bool(road.get("available"))
    official_available = bool(road.get("official_available"))
    status = "official_verified" if official_available else ("estimated" if available else "unavailable")
    return {
        "available": available,
        "official_available": official_available,
        "status": status,
        "width_m": road.get("width_m"),
        "official_road_right_of_way_width_m": road.get("official_road_right_of_way_width_m", road.get("width_m")),
        "lane_count": road.get("lane_count"),
        "road_name": road.get("road_name"),
        "geometry_paths": road.get("geometry_paths") or [],
        "geometry_receipt": bool(road.get("geometry_receipt")),
        "source": road.get("source", "official_road_right_of_way_unavailable"),
        "source_chain": source_chain,
        "reason": road.get("reason"),
        "query_meta": road.get("query_meta"),
    }


def _build_input_quality(
    building_evidence: Dict[str, Any],
    road_evidence: Dict[str, Any],
    canyon_evidence: Dict[str, Any],
    weather_evidence: Dict[str, Any],
    selection_id: Optional[str] = None,
) -> Dict[str, Any]:
    missing_prerequisites: List[str] = []
    reasons: List[str] = []

    if not building_evidence.get("official_available"):
        missing_prerequisites.append("building")
        reasons.append(f'building:{building_evidence.get("reason") or building_evidence.get("status")}')
    if not canyon_evidence.get("official_available"):
        missing_prerequisites.append("canyon_width")
        reasons.append(f'canyon_width:{canyon_evidence.get("reason") or canyon_evidence.get("status")}')
    if not (weather_evidence.get("available") and weather_evidence.get("authoritative")):
        missing_prerequisites.append("weather")
        reasons.append(f'weather:{weather_evidence.get("reason") or weather_evidence.get("status")}')

    if selection_id:
        for prerequisite, evidence in (
            ("building", building_evidence),
            ("canyon_width", canyon_evidence),
            ("weather", weather_evidence),
        ):
            if prerequisite in missing_prerequisites:
                continue
            receipt = evidence.get("receipt") if isinstance(evidence.get("receipt"), dict) else {}
            if (
                evidence.get("selection_id") != selection_id
                or receipt.get("selection_id") != selection_id
            ):
                if prerequisite not in missing_prerequisites:
                    missing_prerequisites.append(prerequisite)
                reasons.append(f"{prerequisite}:selection_snapshot_mismatch")

    status = "hold" if missing_prerequisites else "ready"
    return {
        "status": status,
        "missing_prerequisites": missing_prerequisites,
        "reasons": reasons,
        "provenance_status": {
            "building": building_evidence.get("status"),
            "canyon_width": canyon_evidence.get("status"),
            "weather": weather_evidence.get("status"),
        },
    }


def _vworld_api_key() -> Optional[str]:
    for key in SERVER_ONLY_VWORLD_DATA_ENV_KEYS:
        value = os.getenv(key)
        if value:
            return value
    return None


def _official_gis_readiness() -> Dict[str, Any]:
    """Expose deployment readiness without ever returning a credential or bridge URL."""
    vworld_data_key_configured = bool(_vworld_api_key())
    bridge_url_configured = bool(OFFICIAL_GIS_BRIDGE_URL)
    bridge_token_configured = bool(OFFICIAL_GIS_BRIDGE_TOKEN)
    building_hub_key_configured = molit_building_hub_key_configured()
    missing = []
    if not vworld_data_key_configured:
        missing.append("vworld_server_data_api_key")
    if not bridge_url_configured:
        missing.append("official_gis_bridge_url")
    if not bridge_token_configured:
        missing.append("official_gis_bridge_token")
    if not building_hub_key_configured:
        missing.append("molit_building_hub_service_key")

    configuration_status = "configured" if not missing else "incomplete"
    return {
        # Configuration is intentionally not reported as provider authorization.
        # The latter is established only by a bound building/canyon/weather receipt.
        "status": "configured" if not missing else "hold",
        "configuration_status": configuration_status,
        "provider_authorization_status": "not_checked",
        "vworld_server_data_key_configured": vworld_data_key_configured,
        "vworld_referer_source": "environment" if (os.getenv("VWORLD_REFERER") or os.getenv("VWORLD_DOMAIN")) else "default",
        "official_gis_bridge_url_configured": bridge_url_configured,
        "official_gis_bridge_token_configured": bridge_token_configured,
        "molit_building_hub_key_configured": building_hub_key_configured,
        "building_hub_key_resolution": "semantic_aliases_v2",
        "facade_gap_policy": "verified_official_geometry_only",
        "missing_prerequisites": missing,
    }


def _parse_loose_number(value: Any) -> Optional[float]:
    if isinstance(value, (int, float)):
        return float(value) if math.isfinite(float(value)) else None
    if not isinstance(value, str):
        return None
    cleaned = "".join(char for char in value if char.isdigit() or char in ".+-")
    if not cleaned:
        return None
    try:
        parsed = float(cleaned)
    except ValueError:
        return None
    return parsed if math.isfinite(parsed) else None


def _extract_road_width_meters(properties: Dict[str, Any]) -> Optional[float]:
    for key in ("width", "road_width", "roadwidth", "r_width", "rd_width", "road_bt", "rvwd", "wdt", "wid", "dwg_wid", "std_width", "carriageway_width"):
        value = _parse_loose_number(properties.get(key))
        if value is not None and value > 0:
            return round(value, 1)
    return None


def _extract_road_lane_count(properties: Dict[str, Any]) -> Optional[int]:
    for key in ("rdln", "lanes", "lane_count", "lanecount", "lane_cnt", "lane_num", "ln_cnt", "car_lane", "car_lanes"):
        value = _parse_loose_number(properties.get(key))
        if value is not None and value > 0:
            return max(1, int(round(value)))
    return None


def _extract_road_name(properties: Dict[str, Any]) -> Optional[str]:
    for key in ("rdnm", "name", "name:ko", "road_name", "rd_nm", "rn", "display_name", "label"):
        value = str(properties.get(key) or "").strip()
        if value:
            return value
    return None


def _lonlat_to_mercator(lon: float, lat: float) -> tuple[float, float]:
    origin_shift = 20037508.34
    x = lon * origin_shift / 180.0
    lat = max(min(lat, 89.5), -89.5)
    y = math.log(math.tan((90.0 + lat) * math.pi / 360.0)) / (math.pi / 180.0)
    y = y * origin_shift / 180.0
    return x, y


def _mercator_to_lonlat(x: float, y: float) -> tuple[float, float]:
    origin_shift = 20037508.34
    lon = (x / origin_shift) * 180.0
    lat = (y / origin_shift) * 180.0
    lat = 180.0 / math.pi * (2.0 * math.atan(math.exp(lat * math.pi / 180.0)) - math.pi / 2.0)
    return lon, lat


def _build_mercator_bbox(lon: float, lat: float, radius_m: float) -> str:
    x, y = _lonlat_to_mercator(lon, lat)
    return f"{x - radius_m},{y - radius_m},{x + radius_m},{y + radius_m}"


def _point_to_segment_distance(px: float, py: float, ax: float, ay: float, bx: float, by: float) -> float:
    dx = bx - ax
    dy = by - ay
    if dx == 0 and dy == 0:
        return math.hypot(px - ax, py - ay)
    ratio = ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)
    ratio = max(0.0, min(1.0, ratio))
    closest_x = ax + ratio * dx
    closest_y = ay + ratio * dy
    return math.hypot(px - closest_x, py - closest_y)


def _parse_linestring_wkt(value: str) -> List[List[List[float]]]:
    text = value.strip()
    if not text:
        return []
    upper = text.upper()
    if upper.startswith("LINESTRING(") and text.endswith(")"):
        body = text[text.find("(") + 1 : -1]
        return [[_parse_wkt_point_pair(pair) for pair in body.split(",") if _parse_wkt_point_pair(pair)]]
    if upper.startswith("MULTILINESTRING(") and text.endswith(")"):
        body = text[text.find("(") + 1 : -1]
        lines: List[List[List[float]]] = []
        for chunk in body.split("),"):
            clean = chunk.replace("(", "").replace(")", "")
            line = [_parse_wkt_point_pair(pair) for pair in clean.split(",") if _parse_wkt_point_pair(pair)]
            if line:
                lines.append(line)
        return lines
    return []


def _parse_wkt_point_pair(pair: str) -> Optional[List[float]]:
    values = [token for token in pair.strip().split(" ") if token]
    if len(values) < 2:
        return None
    try:
        return [float(values[0]), float(values[1])]
    except ValueError:
        return None


def _geometry_paths(feature: Dict[str, Any]) -> List[List[List[float]]]:
    geometry = feature.get("geometry") or {}
    geometry_type = str(geometry.get("type") or "").lower()
    coords = geometry.get("coordinates") or []
    if geometry_type == "linestring" and len(coords) >= 2:
        return [coords]
    if geometry_type == "multilinestring":
        return [path for path in coords if len(path) >= 2]
    properties = feature.get("properties") or feature.get("attributes") or {}
    ag_geom = properties.get("ag_geom")
    if isinstance(ag_geom, str):
        return _parse_linestring_wkt(ag_geom)
    return []


def _extract_vworld_features(payload: Dict[str, Any]) -> List[Dict[str, Any]]:
    result = (payload.get("response") or {}).get("result") or payload.get("result") or {}
    collection = result.get("featureCollection") or result.get("FeatureCollection") or payload.get("featureCollection") or payload.get("FeatureCollection") or {}
    return collection.get("features") or result.get("features") or payload.get("features") or []


def _normalize_road_candidate(feature: Dict[str, Any], lat: float, lon: float) -> Optional[Dict[str, Any]]:
    properties = dict(feature.get("properties") or feature.get("attributes") or {})
    width_m = _extract_road_width_meters(properties)
    lane_count = _extract_road_lane_count(properties)
    road_name = _extract_road_name(properties)
    if width_m is None and lane_count is None and not road_name:
        return None
    paths = _geometry_paths(feature)
    target_x, target_y = _lonlat_to_mercator(lon, lat)
    edge_distance_m = None
    for path in paths:
        for start, end in zip(path, path[1:]):
            segment_distance = _point_to_segment_distance(target_x, target_y, float(start[0]), float(start[1]), float(end[0]), float(end[1]))
            if edge_distance_m is None or segment_distance < edge_distance_m:
                edge_distance_m = segment_distance
    source = "official_road_right_of_way" if width_m is not None else ("official_road_lanes_estimate" if lane_count is not None else "official_road_right_of_way_unavailable")
    return {
        "available": width_m is not None or lane_count is not None,
        "official_available": width_m is not None,
        "width_m": width_m,
        "official_road_right_of_way_width_m": width_m,
        "lane_count": lane_count,
        "road_name": road_name,
        "source": source,
        "source_chain": ["vworld_wfs", source],
        "geometry_paths": paths,
        "geometry_receipt": bool(paths),
        "edge_distance_m": round(edge_distance_m, 1) if edge_distance_m is not None else None,
        "properties": properties,
    }


def _build_vworld_wfs_request_url(endpoint: Dict[str, str], bbox: str, key: str, referer: str) -> str:
    url = httpx.URL(endpoint["url"])
    domain = registered_domain(referer)
    if endpoint["mode"] == "data":
        return str(url.copy_merge_params({
            "service": "data", "request": "GetFeature", "version": "2.0", "format": "json",
            "data": VWORLD_ROAD_LAYER.upper(), "crs": "EPSG:3857", "size": "40",
            "geomFilter": f"BOX({bbox})", "geometry": "true", "attribute": "true",
            "key": key, "domain": domain,
        }))
    params = {
        "service" if endpoint["mode"] == "api" else "SERVICE": "WFS",
        "request" if endpoint["mode"] == "api" else "REQUEST": "GetFeature",
        "version" if endpoint["mode"] == "api" else "VERSION": "1.1.0",
        "typename" if endpoint["mode"] == "api" else "TYPENAME": VWORLD_ROAD_LAYER,
        "maxfeatures" if endpoint["mode"] == "api" else "MAXFEATURES": "40",
        "srsname" if endpoint["mode"] == "api" else "SRSNAME": "EPSG:3857",
        "output" if endpoint["mode"] == "api" else "OUTPUT": "application/json",
        "exceptions" if endpoint["mode"] == "api" else "EXCEPTIONS": "text/xml",
        "propertyname" if endpoint["mode"] == "api" else "PROPERTYNAME": ",".join(VWORLD_ROAD_PROPERTY_KEYS),
        "bbox" if endpoint["mode"] == "api" else "BBOX": bbox,
    }
    if endpoint["mode"] == "api":
        params["key"] = key
        params["domain"] = domain
    else:
        params["APIKEY"] = key
        params["DOMAIN"] = domain
    return str(url.copy_merge_params(params))


async def fetch_road_width_evidence(lat: float, lon: float, road_name: Optional[str] = None) -> Dict[str, Any]:
    key = _vworld_api_key()
    referer = _vworld_referer()
    if not key:
        return {
            "available": False,
            "official_available": False,
            "width_m": None,
            "lane_count": None,
            "road_name": road_name,
            "source": "official_road_right_of_way_unavailable",
            "source_chain": ["vworld_wfs", "official_road_right_of_way_unavailable"],
            "reason": "missing_vworld_data_api_key",
            "query_meta": {"layer": VWORLD_ROAD_LAYER},
        }

    last_reason = "road_feature_not_matched"
    attempts = []
    async with httpx.AsyncClient(timeout=VWORLD_REQUEST_TIMEOUT_S) as client:
        for radius_m in VWORLD_ROAD_QUERY_RADII_M:
            bbox = _build_mercator_bbox(lon, lat, radius_m)
            for endpoint in VWORLD_ROAD_ENDPOINTS:
                attempt = {"mode": endpoint["mode"], "radius_m": radius_m}
                attempts.append(attempt)
                request_url = _build_vworld_wfs_request_url(endpoint, bbox, key, referer)
                query_meta = {
                    "layer": VWORLD_ROAD_LAYER,
                    "radius_m": radius_m,
                    "bbox": bbox,
                    "endpoint_mode": endpoint["mode"],
                    "property_names": list(VWORLD_ROAD_PROPERTY_KEYS),
                }
                try:
                    response = await client.get(
                        request_url,
                        headers={
                            "Accept": "application/json",
                            "Referer": referer,
                            "User-Agent": "uav-dashboard/road-width-authority",
                        },
                    )
                except httpx.HTTPError as error:
                    last_reason = "network_error"
                    attempt["outcome"] = "timeout" if isinstance(error, httpx.TimeoutException) else "network_error"
                    continue
                attempt["outcome"] = f"http_{response.status_code}"
                if response.status_code in (401, 403, 429):
                    last_reason = f"upstream_status_{response.status_code}"
                    break
                location = getattr(response, "headers", {}).get("location", "") if 300 <= response.status_code < 400 else ""
                if is_vworld_maintenance(response.text, location):
                    last_reason = "vworld_maintenance"
                    break
                if is_vworld_key_expired(response.text):
                    last_reason = "vworld_key_expired"
                    break
                if response.status_code != 200:
                    last_reason = f"upstream_status_{response.status_code}"
                    continue
                if "ServiceException" in response.text:
                    last_reason = "road_feature_not_matched"
                    continue
                try:
                    payload = json.loads(response.text)
                except json.JSONDecodeError:
                    last_reason = "malformed_upstream_payload"
                    continue
                is_data = endpoint["mode"] == "data"
                if not isinstance(payload, dict) or not isinstance(payload.get("response", {}), dict):
                    last_reason = "malformed_upstream_payload"
                    continue
                if is_data and payload.get("response", {}).get("status") != "OK":
                    last_reason = "vworld_data_unavailable"
                    continue
                candidates = []
                for feature in _extract_vworld_features(payload):
                    try:
                        candidate = _normalize_road_candidate(feature, lat, lon)
                    except (TypeError, ValueError, IndexError, AttributeError):
                        continue
                    if not candidate or not candidate.get("available"):
                        continue
                    if is_data:
                        distance = candidate.get("edge_distance_m")
                        if distance is None or not 0 <= distance <= radius_m:
                            continue
                    candidates.append(candidate)
                if not candidates:
                    last_reason = "road_feature_not_matched"
                    continue
                candidates.sort(
                    key=lambda item: (
                        not bool(item.get("official_available")),
                        item.get("edge_distance_m") if item.get("edge_distance_m") is not None else float("inf"),
                        -(item.get("width_m") or 0.0),
                    )
                )
                selected = dict(candidates[0])
                selected["query_meta"] = query_meta
                selected["source_chain"] = ["vworld_data" if is_data else "vworld_wfs", selected["source"], VWORLD_ROAD_LAYER]
                selected["upstream_attempts"] = attempts
                selected["reason"] = "official_road_right_of_way" if selected.get("official_available") else "official_road_lanes_estimate"
                return selected
            # Widening the bounding box cannot fix an outage or authorization error.
            if last_reason != "road_feature_not_matched":
                break

    return {
        "available": False,
        "official_available": False,
        "width_m": None,
        "lane_count": None,
        "road_name": road_name,
        "source": "official_road_right_of_way_unavailable",
        "source_chain": ["vworld_wfs", "official_road_right_of_way_unavailable"],
        "reason": last_reason,
        "upstream_attempts": attempts,
        "query_meta": {"layer": VWORLD_ROAD_LAYER},
    }


def _project_lonlat_ring(ring: List[List[float]]) -> List[List[float]]:
    projected: List[List[float]] = []
    for point in ring:
        if not isinstance(point, (list, tuple)) or len(point) < 2:
            continue
        try:
            x, y = _lonlat_to_mercator(float(point[0]), float(point[1]))
        except (TypeError, ValueError):
            continue
        projected.append([x, y])
    return projected


CANYON_RECEIPT_PARTS = (
    "target_geometry",
    "opposing_geometry",
    "road_geometry",
    "road_crossing",
    "facade_gap",
)
CANYON_RECEIPT_SOURCES = {
    "official_gis_bridge_receipt",
    "direct_vworld_official_receipt",
}
CANYON_TARGET_IDENTIFIER_KINDS = ("native_feature_id", "bd_mgt_sn")


def _stable_canyon_identifier_value(value: Any) -> Optional[str]:
    """Reject absent and synthetic feature IDs from canyon authority evidence."""
    identifier = str(value or "").strip()
    if not identifier or re.fullmatch(r"(?:vworld-building-\d+|target-building|official-building)", identifier):
        return None
    return identifier


def _canyon_target_identifier(building_selection: Optional[Dict[str, Any]]) -> Optional[Dict[str, str]]:
    """Choose the Task-7 official building identity used to bind canyon receipts."""
    if not isinstance(building_selection, dict):
        return None
    for kind in CANYON_TARGET_IDENTIFIER_KINDS:
        value = _stable_canyon_identifier_value(building_selection.get(kind))
        if value is not None:
            return {"kind": kind, "value": value}
    return None


def _canyon_receipt_target_identifier(
    payload: Any,
    expected_kind: Optional[str] = None,
) -> Optional[Dict[str, str]]:
    """Return one exact-kind target identity only when object and receipt agree."""
    if not isinstance(payload, dict):
        return None
    target = payload.get("target_building")
    receipt = payload.get("receipt")
    if not isinstance(target, dict) or not isinstance(receipt, dict):
        return None
    if expected_kind is not None and expected_kind not in CANYON_TARGET_IDENTIFIER_KINDS:
        return None
    kinds = (expected_kind,) if expected_kind is not None else CANYON_TARGET_IDENTIFIER_KINDS
    for kind in kinds:
        target_value = _stable_canyon_identifier_value(target.get(kind))
        receipt_value = _stable_canyon_identifier_value(
            receipt.get(f"target_{kind}") or receipt.get(kind)
        )
        if target_value is not None and target_value == receipt_value:
            return {"kind": kind, "value": target_value}
    return None


def _canyon_target_receipt_fields(target_building: Optional[Dict[str, Any]]) -> Dict[str, str]:
    """Expose each official target identifier under its own unmerged receipt key."""
    if not isinstance(target_building, dict):
        return {}
    return {
        f"target_{kind}": value
        for kind in CANYON_TARGET_IDENTIFIER_KINDS
        if (value := _stable_canyon_identifier_value(target_building.get(kind))) is not None
    }


def _canyon_receipt_bundle(
    selection_id: str,
    supplier: str,
    receipt_values: Dict[str, Any],
) -> Dict[str, Dict[str, str]]:
    return {
        "receipt_ids": {
            part: str(
                uuid5(
                    NAMESPACE_URL,
                    "uav-canyon:"
                    + selection_id
                    + ":"
                    + supplier
                    + ":"
                    + part
                    + ":"
                    + json.dumps(
                        receipt_values[part],
                        ensure_ascii=False,
                        separators=(",", ":"),
                        sort_keys=True,
                    ),
                )
            )
            for part in CANYON_RECEIPT_PARTS
        },
        "receipt_sources": {part: supplier for part in CANYON_RECEIPT_PARTS},
    }


def _canyon_receipt_set_is_verified(
    payload: Any,
    supplier: str,
    selection_id: Optional[str],
    target_identifier: Optional[Dict[str, str]] = None,
) -> bool:
    if not isinstance(payload, dict) or not selection_id or supplier not in CANYON_RECEIPT_SOURCES:
        return False
    receipt = payload.get("receipt")
    receipt_ids = receipt.get("receipt_ids") if isinstance(receipt, dict) else None
    receipt_sources = receipt.get("receipt_sources") if isinstance(receipt, dict) else None
    facade_gap_m = _parse_loose_number(payload.get("facade_gap_m"))
    effective_canyon_width_m = _parse_loose_number(payload.get("effective_canyon_width_m"))
    target_building = payload.get("target_building")
    opposing_building = payload.get("opposing_building")
    source_chain = _normalize_source_chain(payload.get("source_chain"), payload.get("source"))
    expected_kind = target_identifier.get("kind") if isinstance(target_identifier, dict) else None
    receipt_target_identifier = _canyon_receipt_target_identifier(payload, expected_kind)
    return bool(
        payload.get("available")
        and payload.get("official_available")
        and payload.get("source") == supplier
        and payload.get("selection_id") == selection_id
        and payload.get("road_crossing_verified") is True
        and facade_gap_m is not None
        and facade_gap_m > 0
        and effective_canyon_width_m == facade_gap_m
        and supplier in source_chain
        and isinstance(target_building, dict)
        and target_building.get("id")
        and target_building.get("geometry_receipt") is True
        and receipt_target_identifier is not None
        and (target_identifier is None or receipt_target_identifier == target_identifier)
        and isinstance(opposing_building, dict)
        and opposing_building.get("id")
        and opposing_building.get("geometry_receipt") is True
        and isinstance(receipt, dict)
        and receipt.get("kind") == "official_canyon_width"
        and receipt.get("selection_id") == selection_id
        and receipt.get("target_geometry_receipt") is True
        and receipt.get("opposing_geometry_receipt") is True
        and receipt.get("road_geometry_receipt") is True
        and receipt.get("road_crossing_verified") is True
        and isinstance(receipt_ids, dict)
        and set(receipt_ids) == set(CANYON_RECEIPT_PARTS)
        and all(
            isinstance(receipt_ids.get(part), str)
            and re.fullmatch(
                r"[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}",
                receipt_ids[part],
                flags=re.IGNORECASE,
            )
            for part in CANYON_RECEIPT_PARTS
        )
        and isinstance(receipt_sources, dict)
        and set(receipt_sources) == set(CANYON_RECEIPT_PARTS)
        and all(receipt_sources.get(part) == supplier for part in CANYON_RECEIPT_PARTS)
    )


def _bind_unavailable_canyon_to_selection(
    payload: Dict[str, Any],
    selection_id: Optional[str],
) -> Dict[str, Any]:
    result = dict(payload)
    receipt = dict(result.get("receipt") or {})
    result["selection_id"] = selection_id
    receipt["selection_id"] = selection_id
    result["receipt"] = receipt
    return result


def _unavailable_canyon_evidence(
    road_evidence: Dict[str, Any],
    reason: str,
    target_building: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    return {
        "available": False,
        "official_available": False,
        "facade_gap_m": None,
        "effective_canyon_width_m": None,
        "official_road_right_of_way_width_m": road_evidence.get("official_road_right_of_way_width_m", road_evidence.get("width_m")),
        "road_name": road_evidence.get("road_name"),
        "target_building": target_building,
        "opposing_building": None,
        "road_crossing_verified": False,
        "normal_alignment": None,
        "source": "official_canyon_width_unavailable",
        "source_chain": _normalize_source_chain(road_evidence.get("source_chain"), "official_canyon_width_unavailable"),
        "reason": reason,
        "receipt": {
            "kind": "official_canyon_width_unavailable",
            "target_geometry_receipt": False,
            "opposing_geometry_receipt": False,
            "road_geometry_receipt": bool(road_evidence.get("geometry_receipt")),
            "road_crossing_verified": False,
            "source_chain": _normalize_source_chain(road_evidence.get("source_chain"), "official_canyon_width_unavailable"),
            **_canyon_target_receipt_fields(target_building),
        },
    }


def _unavailable_official_gis_bridge_evidence(reason: str) -> Dict[str, Any]:
    """Return a safe HOLD when the configured server-only bridge cannot be used."""
    source_chain = ["official_gis_bridge", "official_gis_bridge_unavailable"]
    return {
        "available": False,
        "official_available": False,
        "facade_gap_m": None,
        "effective_canyon_width_m": None,
        "official_road_right_of_way_width_m": None,
        "road_name": None,
        "target_building": None,
        "opposing_building": None,
        "road_crossing_verified": False,
        "normal_alignment": None,
        "source": "official_gis_bridge_unavailable",
        "source_chain": source_chain,
        "reason": reason,
        "receipt": {
            "kind": "official_gis_bridge_unavailable",
            "target_geometry_receipt": False,
            "opposing_geometry_receipt": False,
            "road_geometry_receipt": False,
            "road_crossing_verified": False,
            "source_chain": source_chain,
        },
    }


def _select_target_building_from_collection(
    collection: Dict[str, Any],
    lat: float,
    lon: float,
) -> Optional[Dict[str, Any]]:
    candidates = []
    for feature in collection.get("features") or []:
        ring = feature.get("ring") if isinstance(feature, dict) else None
        if not isinstance(ring, list) or len(ring) < 4:
            continue
        if _point_in_polygon(lon, lat, ring):
            candidates.append(feature)

    if len(candidates) != 1:
        return None

    selected = candidates[0]
    properties = selected.get("properties") if isinstance(selected.get("properties"), dict) else {}
    native_feature_id = _stable_canyon_identifier_value(selected.get("id"))
    bd_mgt_sn = _stable_canyon_identifier_value(properties.get("bd_mgt_sn"))
    return {
        "id": native_feature_id or bd_mgt_sn,
        "name": selected.get("name") or properties.get("buld_nm"),
        "ring": selected.get("ring"),
        "properties": properties,
        "native_feature_id": native_feature_id,
        "bd_mgt_sn": bd_mgt_sn,
    }


def _bridge_canyon_evidence_is_verified(
    payload: Any,
    selection_id: Optional[str],
    target_identifier: Optional[Dict[str, str]],
) -> bool:
    if not _canyon_receipt_set_is_verified(
        payload,
        "official_gis_bridge_receipt",
        selection_id,
        target_identifier,
    ):
        return False
    source_chain = _normalize_source_chain(payload.get("source_chain"), payload.get("source"))
    return bool(
        any(token in {"vworld_wfs", "official_building_collection"} for token in source_chain)
    )


def _bridge_canyon_rejection_reason(
    payload: Any,
    target_identifier: Optional[Dict[str, str]],
) -> str:
    if not isinstance(payload, dict):
        return "official_gis_bridge_invalid_payload"
    expected_kind = target_identifier.get("kind") if isinstance(target_identifier, dict) else None
    receipt_target_identifier = _canyon_receipt_target_identifier(payload, expected_kind)
    if receipt_target_identifier is None:
        return "canyon_target_identifier_missing"
    if target_identifier is not None and receipt_target_identifier != target_identifier:
        return "canyon_target_identifier_mismatch"
    receipt = payload.get("receipt")
    if (
        payload.get("road_crossing_verified") is not True
        and isinstance(receipt, dict)
        and receipt.get("road_crossing_verified") is True
    ):
        return "official_gis_bridge_crossing_mismatch"
    return "official_gis_bridge_incomplete_receipt_set"


def _with_official_gis_bridge_provenance(payload: Dict[str, Any]) -> Dict[str, Any]:
    source_chain = _normalize_source_chain(payload.get("source_chain"), "official_gis_bridge", "official_canyon_width")
    receipt = dict(payload["receipt"])
    receipt["source_chain"] = source_chain
    result = dict(payload)
    result["source_chain"] = source_chain
    result["receipt"] = receipt
    result["bridge_provider"] = "official_gis_bridge"
    return result


def _bridge_canyon_evidence_is_explicitly_unavailable(payload: Any) -> bool:
    """Accept an authenticated bridge HOLD receipt without replacing it with estimates."""
    if not isinstance(payload, dict):
        return False
    receipt = payload.get("receipt")
    source = payload.get("source")
    receipt_kind = receipt.get("kind") if isinstance(receipt, dict) else None
    return bool(
        payload.get("available") is False
        and payload.get("official_available") is False
        and payload.get("reason")
        and isinstance(receipt, dict)
        and (
            (source == "official_canyon_width_unavailable" and receipt_kind == "official_canyon_width_unavailable")
            or (source == "official_gis_bridge_unavailable" and receipt_kind == "official_gis_bridge_unavailable")
        )
    )


def _bridge_vworld_upstream_failure_allows_direct_fallback(payload: Any) -> bool:
    """Allow Render to re-query official VWorld geometry after a Worker-only upstream failure."""
    if not _bridge_canyon_evidence_is_explicitly_unavailable(payload):
        return False
    reason = payload.get("reason")
    return isinstance(reason, str) and reason.startswith(("building_upstream_status_", "road_upstream_status_"))


def _with_official_gis_bridge_unavailable_provenance(payload: Dict[str, Any]) -> Dict[str, Any]:
    source_chain = _normalize_source_chain(
        payload.get("source_chain"),
        "official_gis_bridge",
        payload.get("source"),
    )
    receipt = dict(payload.get("receipt") or {})
    receipt["source_chain"] = source_chain
    result = dict(payload)
    result["source_chain"] = source_chain
    result["receipt"] = receipt
    result["bridge_provider"] = "official_gis_bridge"
    return result


def _sanitize_bridge_upstream_attempts(raw_attempts: Any) -> List[Dict[str, str]]:
    if not isinstance(raw_attempts, list):
        return []
    allowed_origins = {"vworld_map_wfs", "vworld_api_wfs", "vworld_api_wfs_4326"}
    sanitized: List[Dict[str, str]] = []
    for attempt in raw_attempts:
        if not isinstance(attempt, dict):
            continue
        source_origin = attempt.get("source_origin")
        outcome = attempt.get("outcome")
        if (
            source_origin in allowed_origins
            and isinstance(outcome, str)
            and re.fullmatch(r"upstream_(?:status_[1-5][0-9]{2}|invalid_json|request_failed)", outcome)
        ):
            sanitized.append({"source_origin": source_origin, "outcome": outcome})
    return sanitized


def _with_official_gis_bridge_fallback_provenance(
    payload: Dict[str, Any],
    reason: Optional[str],
    upstream_attempts: Any = None,
) -> Dict[str, Any]:
    if not reason:
        return payload
    result = dict(payload)
    receipt = dict(result.get("receipt") or {})
    result["bridge_provider"] = "official_gis_bridge"
    result["bridge_fallback_reason"] = reason
    receipt["bridge_fallback_reason"] = reason
    sanitized_attempts = _sanitize_bridge_upstream_attempts(upstream_attempts)
    if sanitized_attempts:
        result["bridge_upstream_attempts"] = sanitized_attempts
        receipt["bridge_upstream_attempts"] = sanitized_attempts
    result["receipt"] = receipt
    return result


def _with_direct_vworld_provenance(payload: Dict[str, Any]) -> Dict[str, Any]:
    result = dict(payload)
    source_chain = _normalize_source_chain(
        result.get("source_chain"),
        "direct_vworld_official_receipt",
    )
    receipt = dict(result.get("receipt") or {})
    receipt["source_chain"] = source_chain
    result["source"] = "direct_vworld_official_receipt"
    result["source_chain"] = source_chain
    result["receipt"] = receipt
    return result


async def fetch_official_gis_bridge_canyon_evidence(
    lat: float,
    lon: float,
    road_name: Optional[str] = None,
    selection_id: Optional[str] = None,
    target_identifier: Optional[Dict[str, str]] = None,
) -> Optional[Dict[str, Any]]:
    if not OFFICIAL_GIS_BRIDGE_URL or not OFFICIAL_GIS_BRIDGE_TOKEN:
        return None

    params: Dict[str, Any] = {"lat": lat, "lon": lon}
    if road_name:
        params["road_name"] = road_name
    if selection_id:
        params["selection_id"] = selection_id
    if target_identifier:
        params["target_identifier_kind"] = target_identifier["kind"]
        params["target_identifier_value"] = target_identifier["value"]

    try:
        async with httpx.AsyncClient(timeout=OFFICIAL_GIS_BRIDGE_TIMEOUT_S) as client:
            response = await client.get(
                OFFICIAL_GIS_BRIDGE_URL,
                params=params,
                headers={"Authorization": f"Bearer {OFFICIAL_GIS_BRIDGE_TOKEN}"},
            )
        if response.status_code != 200:
            return _bind_unavailable_canyon_to_selection(
                _unavailable_official_gis_bridge_evidence(f"official_gis_bridge_http_{response.status_code}"),
                selection_id,
            )
        payload = response.json()
    except httpx.TimeoutException:
        return _bind_unavailable_canyon_to_selection(
            _unavailable_official_gis_bridge_evidence("official_gis_bridge_timeout"),
            selection_id,
        )
    except httpx.HTTPError:
        return _bind_unavailable_canyon_to_selection(
            _unavailable_official_gis_bridge_evidence("official_gis_bridge_transport_error"),
            selection_id,
        )
    except ValueError:
        return _bind_unavailable_canyon_to_selection(
            _unavailable_official_gis_bridge_evidence("official_gis_bridge_invalid_payload"),
            selection_id,
        )

    if not isinstance(payload, dict):
        return _bind_unavailable_canyon_to_selection(
            _unavailable_official_gis_bridge_evidence("official_gis_bridge_invalid_payload"),
            selection_id,
        )

    return payload


async def fetch_canyon_width_evidence(
    lat: float,
    lon: float,
    road_name: Optional[str] = None,
    selection_id: Optional[str] = None,
    target_identifier: Optional[Dict[str, str]] = None,
    server_road: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    if not selection_id:
        return _bind_unavailable_canyon_to_selection(
            _unavailable_canyon_evidence({}, "canyon_selection_id_missing"),
            selection_id,
        )
    if target_identifier is None:
        return _bind_unavailable_canyon_to_selection(
            _unavailable_canyon_evidence({}, "canyon_target_identifier_missing"),
            selection_id,
        )
    cache_key = _canyon_cache_key(lat, lon, road_name, selection_id, target_identifier)
    cached_evidence = _cache_get(CANYON_EVIDENCE_CACHE, cache_key, CANYON_EVIDENCE_CACHE_TTL_S)
    if cached_evidence:
        return cached_evidence

    bridge_evidence = await fetch_official_gis_bridge_canyon_evidence(
        lat,
        lon,
        road_name=road_name,
        selection_id=selection_id,
        target_identifier=target_identifier,
    )
    if _bridge_canyon_evidence_is_verified(bridge_evidence, selection_id, target_identifier):
        return _cache_set(CANYON_EVIDENCE_CACHE, cache_key, _with_official_gis_bridge_provenance(bridge_evidence))
    bridge_fallback_reason: Optional[str] = None
    bridge_upstream_attempts: List[Dict[str, str]] = []
    if _bridge_canyon_evidence_is_explicitly_unavailable(bridge_evidence):
        if _bridge_vworld_upstream_failure_allows_direct_fallback(bridge_evidence):
            bridge_fallback_reason = str(bridge_evidence["reason"])
            bridge_upstream_attempts = _sanitize_bridge_upstream_attempts(bridge_evidence.get("upstream_attempts"))
        else:
            return _bind_unavailable_canyon_to_selection(
                _with_official_gis_bridge_unavailable_provenance(bridge_evidence),
                selection_id,
            )
    elif bridge_evidence is not None:
        return _bind_unavailable_canyon_to_selection(
            _with_official_gis_bridge_unavailable_provenance(
                _unavailable_official_gis_bridge_evidence(
                    _bridge_canyon_rejection_reason(bridge_evidence, target_identifier)
                )
            ),
            selection_id,
        )

    road_evidence = server_road if server_road is not None else await fetch_road_width_evidence(lat, lon, road_name=road_name)
    road_paths = road_evidence.get("geometry_paths") or []
    if not road_evidence.get("official_available") or not road_evidence.get("geometry_receipt") or not road_paths:
        return _bind_unavailable_canyon_to_selection(
            _with_official_gis_bridge_fallback_provenance(
                _with_direct_vworld_provenance(
                    _unavailable_canyon_evidence(road_evidence, road_evidence.get("reason") or "official_road_geometry_not_matched")
                ),
                bridge_fallback_reason,
                bridge_upstream_attempts,
            ),
            selection_id,
        )

    collection = await lookup_official_building_collection(lat, lon)
    if not collection.get("official_available"):
        return _bind_unavailable_canyon_to_selection(
            _with_official_gis_bridge_fallback_provenance(
                _with_direct_vworld_provenance(
                    _unavailable_canyon_evidence(
                        road_evidence,
                        collection.get("reason") or "official_building_collection_not_matched",
                    )
                ),
                bridge_fallback_reason,
                bridge_upstream_attempts,
            ),
            selection_id,
        )

    target = _select_target_building_from_collection(collection, lat, lon)
    target_building = {
        "id": target.get("id") if target else "target-building",
        "name": target.get("name") if target else None,
        "geometry_receipt": bool(target),
        "selection_match": bool(target),
        "native_feature_id": target.get("native_feature_id") if target else None,
        "bd_mgt_sn": target.get("bd_mgt_sn") if target else None,
    }
    target_geometry = target.get("ring") if target else None
    if not isinstance(target_geometry, list) or len(target_geometry) < 4:
        return _bind_unavailable_canyon_to_selection(
            _with_official_gis_bridge_fallback_provenance(
                _with_direct_vworld_provenance(
                    _unavailable_canyon_evidence(road_evidence, "target_official_building_not_selected", target_building)
                ),
                bridge_fallback_reason,
                bridge_upstream_attempts,
            ),
            selection_id,
        )

    actual_target_identifier = _stable_canyon_identifier_value(
        target_building.get(target_identifier["kind"])
    )
    if actual_target_identifier != target_identifier["value"]:
        reason = (
            "canyon_target_identifier_missing"
            if actual_target_identifier is None
            else "canyon_target_identifier_mismatch"
        )
        return _bind_unavailable_canyon_to_selection(
            _with_official_gis_bridge_fallback_provenance(
                _with_direct_vworld_provenance(
                    _unavailable_canyon_evidence(road_evidence, reason, target_building)
                ),
                bridge_fallback_reason,
                bridge_upstream_attempts,
            ),
            selection_id,
        )

    buildings = []
    for feature in collection.get("features") or []:
        ring = feature.get("ring") if isinstance(feature, dict) else None
        if not isinstance(ring, list) or len(ring) < 4:
            continue
        stable_id = _stable_canyon_identifier_value(feature.get("id"))
        if stable_id is None:
            continue
        buildings.append({
            "id": stable_id,
            "stable_id": stable_id,
            "name": feature.get("name"),
            "ring": _project_lonlat_ring(ring),
        })

    projected_target_geometry = _project_lonlat_ring(target_geometry)
    measurement = measure_facade_gap(
        projected_target_geometry,
        road_paths[0],
        buildings,
    )
    source_chain = _normalize_source_chain(
        collection.get("source_chain"),
        road_evidence.get("source_chain"),
        "official_canyon_width",
    )
    if not measurement.get("available"):
        unavailable = _unavailable_canyon_evidence(road_evidence, measurement.get("reason") or "opposing_official_building_not_matched", target_building)
        unavailable["source_chain"] = source_chain
        unavailable["receipt"]["source_chain"] = source_chain
        unavailable["receipt"]["target_geometry_receipt"] = True
        return _bind_unavailable_canyon_to_selection(
            _with_official_gis_bridge_fallback_provenance(
                _with_direct_vworld_provenance(unavailable),
                bridge_fallback_reason,
                bridge_upstream_attempts,
            ),
            selection_id,
        )

    opposing_building = {
        "id": measurement.get("opposing_building_id"),
        "name": measurement.get("opposing_building_name"),
        "geometry_receipt": True,
    }
    direct_source_chain = _normalize_source_chain(
        source_chain,
        "direct_vworld_official_receipt",
    )
    opposing_geometry = next(
        (
            building["ring"]
            for building in buildings
            if building.get("id") == opposing_building.get("id")
        ),
        None,
    )
    receipt = {
        "kind": "official_canyon_width",
        "selection_id": selection_id,
        **_canyon_target_receipt_fields(target_building),
        "target_geometry_receipt": True,
        "opposing_geometry_receipt": True,
        "road_geometry_receipt": True,
        "road_crossing_verified": True,
        "source_chain": direct_source_chain,
        **_canyon_receipt_bundle(
            selection_id,
            "direct_vworld_official_receipt",
            {
                "target_geometry": {
                    "identifier": {
                        "requested": target_identifier,
                        "native_feature_id": target_building.get("native_feature_id"),
                        "bd_mgt_sn": target_building.get("bd_mgt_sn"),
                    },
                    "ring": projected_target_geometry,
                },
                "opposing_geometry": {
                    "id": opposing_building.get("id"),
                    "ring": opposing_geometry,
                },
                "road_geometry": road_paths[0],
                "road_crossing": {
                    "normal_alignment": measurement.get("normal_alignment"),
                    "opposing_point": measurement.get("opposing_point"),
                    "target_point": measurement.get("target_point"),
                },
                "facade_gap": measurement["facade_gap_m"],
            },
        ),
    }
    result = {
        "available": True,
        "official_available": True,
        "facade_gap_m": measurement["facade_gap_m"],
        "effective_canyon_width_m": measurement["facade_gap_m"],
        "official_road_right_of_way_width_m": road_evidence.get("official_road_right_of_way_width_m", road_evidence.get("width_m")),
        "road_name": road_evidence.get("road_name"),
        "target_building": target_building,
        "opposing_building": opposing_building,
        "road_crossing_verified": True,
        "normal_alignment": measurement.get("normal_alignment"),
        "target_point": measurement.get("target_point"),
        "opposing_point": measurement.get("opposing_point"),
        "source": "direct_vworld_official_receipt",
        "source_chain": direct_source_chain,
        "reason": None,
        "receipt": receipt,
        "selection_id": selection_id,
    }
    return _cache_set(
        CANYON_EVIDENCE_CACHE,
        cache_key,
        _with_official_gis_bridge_fallback_provenance(result, bridge_fallback_reason, bridge_upstream_attempts),
    )


def _normalize_canyon_evidence(payload: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    canyon = dict(payload or {})
    source_chain = _normalize_source_chain(canyon.get("source_chain") or [], canyon.get("source"))
    receipt = canyon.get("receipt") if isinstance(canyon.get("receipt"), dict) else {}
    facade_gap_m = _parse_loose_number(canyon.get("facade_gap_m"))
    supplier = canyon.get("source")
    verified = bool(
        isinstance(supplier, str)
        and _canyon_receipt_set_is_verified(
            canyon,
            supplier,
            canyon.get("selection_id"),
        )
    )
    return {
        "available": verified,
        "official_available": verified,
        "status": "official_verified" if verified else "unavailable",
        "facade_gap_m": facade_gap_m if verified else None,
        "official_road_right_of_way_width_m": _parse_loose_number(canyon.get("official_road_right_of_way_width_m")),
        "source": canyon.get("source", "official_canyon_width_unavailable"),
        "source_chain": source_chain,
        "reason": canyon.get("reason") or (None if verified else "canyon_receipt_incomplete"),
        "receipt": receipt,
        "selection_id": canyon.get("selection_id"),
    }


def _bind_canyon_evidence_to_selection(
    payload: Optional[Dict[str, Any]],
    selection_id: str,
    road_evidence: Dict[str, Any],
    building_selection: Optional[Dict[str, Any]],
) -> Dict[str, Any]:
    canyon = dict(payload or {})
    receipt = dict(canyon.get("receipt") or {}) if isinstance(canyon.get("receipt"), dict) else {}
    target = dict(canyon.get("target_building") or {}) if isinstance(canyon.get("target_building"), dict) else {}
    object_selection_id = canyon.get("selection_id")
    receipt_selection_id = receipt.get("selection_id")
    selection_ids_complete = bool(object_selection_id and receipt_selection_id)
    selection_ids_match = bool(
        object_selection_id == selection_id
        and receipt_selection_id == selection_id
    )
    selected_target_identifier = _canyon_target_identifier(building_selection)
    receipt_target_identifier = _canyon_receipt_target_identifier(
        canyon,
        selected_target_identifier.get("kind") if selected_target_identifier else None,
    )
    if not selection_ids_complete:
        canyon = _unavailable_canyon_evidence(
            road_evidence,
            "canyon_selection_id_missing",
            target_building=target or None,
        )
    elif selected_target_identifier is None:
        canyon = _unavailable_canyon_evidence(
            road_evidence,
            "canyon_target_identifier_missing",
            target_building=target or None,
        )
    elif not selection_ids_match:
        canyon = _unavailable_canyon_evidence(
            road_evidence,
            "canyon_selection_mismatch",
            target_building=target or None,
        )
    elif canyon.get("available") is False and canyon.get("reason"):
        # A typed upstream HOLD receipt has no target geometry identifier by
        # design. Preserve its provider error instead of misreporting this as
        # a click-selection failure.
        canyon["receipt"] = receipt
    elif receipt_target_identifier is None:
        canyon = _unavailable_canyon_evidence(
            road_evidence,
            "canyon_target_identifier_missing",
            target_building=target or None,
        )
    elif receipt_target_identifier != selected_target_identifier:
        canyon = _unavailable_canyon_evidence(
            road_evidence,
            "canyon_target_identifier_mismatch",
            target_building=target or None,
        )
    else:
        canyon["receipt"] = receipt
    return canyon


def _building_source_quality(
    building_source: Optional[str],
    building_source_chain: Optional[List[str]] = None,
) -> float:
    tokens = [token.lower() for token in _normalize_source_chain(building_source_chain or [], building_source or "")]
    if any("vworld_wfs" in token for token in tokens):
        return 1.0
    if any("footprint_cache" in token for token in tokens):
        return 0.92
    if any("osm_fallback" in token for token in tokens):
        return 0.75
    if any("coordinate_based" in token or "building_height_heuristic" in token for token in tokens):
        return 0.65
    if any("browser_synthetic" in token or "client_fallback" in token for token in tokens):
        return 0.5
    if any("manual" in token for token in tokens):
        return 0.7
    if any("vworld" in token for token in tokens):
        return 0.85
    return 0.65


def _resolve_building_canyon_weight(
    building_confidence: Optional[float],
    building_source: Optional[str],
    building_source_chain: Optional[List[str]] = None,
) -> float:
    confidence = _clamp(building_confidence if building_confidence is not None else 0.72)
    quality = _building_source_quality(building_source, building_source_chain)
    return round(0.35 + 0.65 * confidence * quality, 3)


async def fetch_kp_index_safe() -> float:
    try:
        return await asyncio.wait_for(fetch_kp_index(), timeout=KP_REQUEST_TIMEOUT_S)
    except Exception:
        return 3.0


async def fetch_weather_safe(lat: float, lon: float, selection_id: Optional[str] = None) -> Dict:
    cache_key = _cache_key_for_latlon(lat, lon)
    typed_surface_failure_reasons = {
        SURFACE_WEATHER_REASON_TIMEOUT,
        SURFACE_WEATHER_REASON_HTTP,
        SURFACE_WEATHER_REASON_AUTH,
        SURFACE_WEATHER_REASON_QUOTA,
        SURFACE_WEATHER_REASON_UPSTREAM,
        SURFACE_WEATHER_REASON_PARSE,
        "surface_weather_no_observation", "surface_weather_column_mismatch",
        "surface_weather_service_notice", "surface_weather_missing_fields", "surface_weather_station_mismatch",
        SURFACE_WEATHER_REASON_UNCONFIGURED,
        SURFACE_WEATHER_REASON_STALE,
        SURFACE_WEATHER_REASON_FRESHNESS_INVALID,
    }
    try:
        weather = _attach_weather_provenance(
            await asyncio.wait_for(fetch_weather(lat, lon), timeout=SURFACE_WEATHER_REQUEST_TIMEOUT_S)
        )
    except asyncio.TimeoutError:
        reason = SURFACE_WEATHER_REASON_TIMEOUT
    except SurfaceWeatherFetchError as error:
        reason = error.reason
    except Exception:
        reason = SURFACE_WEATHER_REASON_TIMEOUT
    else:
        if weather.get("missing_fields") and weather.get("available") is False:
            return weather
        weather["available"] = bool(weather.get("available", True))
        weather["authoritative"] = _weather_is_authoritative(weather.get("source_chain", []), bool(weather.get("stale_cache")))
        if weather.get("authoritative"):
            authority_reason = _surface_weather_authority_reason(weather)
            if authority_reason is not None:
                weather = _attach_weather_provenance(
                    _make_weather_unavailable(authority_reason, fallback=weather)
                )
            else:
                weather["authority_source"] = next(
                    (token for token in weather.get("source_chain", []) if token in AUTHORITATIVE_WEATHER_SOURCE_TOKENS),
                    None,
                )
                return _bind_surface_weather_to_request(
                    weather,
                    latitude=lat,
                    longitude=lon,
                    selection_id=selection_id,
                )
        weather["authority_source"] = None
        cached = _fresh_authoritative_weather_cache(
            cache_key=cache_key,
            latitude=lat,
            longitude=lon,
            selection_id=selection_id,
        )
        if cached and weather.get("reason") in typed_surface_failure_reasons:
            return cached
        if weather.get("reason") in typed_surface_failure_reasons:
            return _attach_weather_provenance(
                _make_weather_unavailable(str(weather["reason"]), fallback=weather)
            )
        return weather

    cached = _fresh_authoritative_weather_cache(
        cache_key=cache_key,
        latitude=lat,
        longitude=lon,
        selection_id=selection_id,
    )
    if cached:
        return cached
    stale = _cache_get_stale(WEATHER_LAST_GOOD_CACHE, cache_key, WEATHER_STALE_TTL_S)
    return _attach_weather_provenance(_make_weather_unavailable(reason, fallback=stale))


async def fetch_kma_upper_air_profile_safe(lat: float, lon: float) -> Optional[Dict]:
    cache_key = _cache_key_for_latlon(lat, lon)
    try:
        return await asyncio.wait_for(
            fetch_kma_upper_air_profile(lat, lon),
            timeout=KMA_UPPER_AIR_REQUEST_TIMEOUT_S
        )
    except Exception:
        stale = _cache_get_stale(UPPER_AIR_LAST_GOOD_CACHE, cache_key, UPPER_AIR_STALE_TTL_S)
        if stale:
            marked = dict(stale)
            marked["stale_cache"] = True
            return marked
        cached = _cache_get(UPPER_AIR_CACHE, cache_key, UPPER_AIR_CACHE_TTL_S)
        if cached:
            marked = dict(cached)
            marked["stale_cache"] = True
            return marked
        return None


async def fetch_kma_wind_profiler_profile_safe(lat: float, lon: float, mode: str = WIND_PROFILER_MODE) -> Optional[Dict]:
    cache_key = f"{mode}:{_cache_key_for_latlon(lat, lon)}"
    try:
        return await asyncio.wait_for(
            fetch_kma_wind_profiler_profile(lat, lon, mode),
            timeout=KMA_WIND_PROFILER_REQUEST_TIMEOUT_S
        )
    except Exception:
        stale = _cache_get_stale(WIND_PROFILER_LAST_GOOD_CACHE, cache_key, WIND_PROFILER_STALE_TTL_S)
        if stale:
            marked = dict(stale)
            marked["stale_cache"] = True
            return marked
        cached = _cache_get(WIND_PROFILER_CACHE, cache_key, WIND_PROFILER_CACHE_TTL_S)
        if cached:
            marked = dict(cached)
            marked["stale_cache"] = True
            return marked
        return None

# ============================================
# 기상 API 연동
# ============================================

async def fetch_kp_index() -> float:
    url = "https://services.swpc.noaa.gov/json/planetary_k_index_1m.json"
    try:
        async with httpx.AsyncClient(timeout=5) as client:
            response = await client.get(url)
            if response.status_code == 200:
                data = response.json()
                if data: return float(data[-1].get("kp_index", 3))
    except Exception: pass
    return 3.0

async def fetch_weather(lat: float, lon: float) -> Dict:
    cache_key = _cache_key_for_latlon(lat, lon)
    cached = _cache_get(WEATHER_CACHE, cache_key, WEATHER_CACHE_TTL_S)
    if cached:
        return _attach_weather_provenance(dict(cached))

    kma_error: Optional[SurfaceWeatherFetchError] = None
    try:
        surface_weather = await fetch_kma_surface_observation(lat, lon)
    except SurfaceWeatherFetchError as error:
        kma_error = error
        surface_weather = None

    if surface_weather is not None and not surface_weather.get("authoritative"):
        return surface_weather
    open_meteo = await fetch_open_meteo_surface_display(lat, lon)
    if surface_weather is not None:
        merged = dict(surface_weather)
        if open_meteo is not None:
            merged["sunrise"] = open_meteo.get("sunrise", merged.get("sunrise", "06:00"))
            merged["sunset"] = open_meteo.get("sunset", merged.get("sunset", "18:00"))
            merged["cloud_cover"] = open_meteo.get("cloud_cover", merged.get("cloud_cover", 0))
        _cache_set(WEATHER_LAST_GOOD_CACHE, cache_key, merged)
        return _attach_weather_provenance(_cache_set(WEATHER_CACHE, cache_key, merged))

    if open_meteo is not None:
        open_meteo["reason"] = kma_error.reason if kma_error is not None else SURFACE_WEATHER_REASON_PARSE
        return _attach_weather_provenance(open_meteo)

    if kma_error is not None:
        raise kma_error
    raise SurfaceWeatherFetchError(SURFACE_WEATHER_REASON_PARSE)


def nearest_kma_station(lat: float, lon: float) -> Dict:
    def station_dist(station: Dict) -> float:
        return math.sqrt((station["lat"] - lat) ** 2 + (station["lon"] - lon) ** 2)
    return min(KMA_DEFAULT_STATIONS, key=station_dist)


def nearest_kma_surface_station(lat: float, lon: float) -> Dict:
    def station_dist(station: Dict) -> float:
        return math.sqrt((station["lat"] - lat) ** 2 + (station["lon"] - lon) ** 2)
    return min(KMA_SURFACE_STATIONS, key=station_dist)


def latest_kma_surface_cycles(now_kst: Optional[datetime] = None, limit: int = 4) -> List[str]:
    now_kst = now_kst or datetime.now(KST)
    current_cycle = now_kst.replace(minute=0, second=0, microsecond=0)
    cycles = []
    cursor = current_cycle
    while len(cycles) < limit:
        cycles.append(cursor.strftime("%Y%m%d%H%M"))
        cursor -= timedelta(hours=1)
    return cycles


# KMA API Hub 1.1, kma_sfctm2. The two printed header rows repeat GST, RN and CA.
_ASOS_COLUMNS = (
    "TM STN WD WS GST_WD GST_WS GST_TM PA PS PT PR TA TD HM PV RN RN_DAY RN_INT "
    "SD_HR3 SD_DAY SD_TOT WC WP WW CA_TOT CA_MID CH_MIN CT CT_TOP CT_MID CT_LOW VS"
).split()


# The downloadable ASOS schema includes RN_JUN between RN_DAY and RN_INT.
# Read the printed column headings instead of assuming a fixed offset for VS.
_ASOS_COLUMNS_WITH_JUN = [*_ASOS_COLUMNS[:17], "RN_JUN", *_ASOS_COLUMNS[17:]]


def _asos_split_header(tokens: List[str]) -> Optional[List[str]]:
    for columns in (_ASOS_COLUMNS, _ASOS_COLUMNS_WITH_JUN):
        if tokens[1:len(columns)] == [name.split("_")[0] for name in columns[1:]]:
            return columns
    return None


def _parse_kma_surface_row(text: str) -> Optional[Dict[str, str]]:
    text = text.lstrip("\ufeff \t\r\n")
    if text.startswith(("{", "[")):
        try:
            value = json.loads(text)
        except ValueError:
            return None
        for wrapper in ("response", "body", "items", "item", "data"):
            if isinstance(value, dict) and wrapper in value:
                value = value[wrapper]
        if isinstance(value, list) and len(value) == 1:
            value = value[0]
        if not isinstance(value, dict):
            return None
        fields = {key.upper(): str(v).strip() for key, v in value.items()
                  if type(v) in (int, float, str) and key.upper() in _ASOS_COLUMNS}
        return fields if {"TM", "STN", "WD", "WS", "VS"} <= fields.keys() else None
    header = None
    for raw in text.splitlines():
        tokens = raw.lstrip().lstrip("#").split()
        if not tokens:
            continue
        if tokens[:4] in (["YYMMDDHHMI", "STN", "WD", "WS"], ["YYYYMMDDHHMI", "STN", "WD", "WS"]):
            header = _asos_split_header(tokens)
            continue
        if tokens[:4] == ["TM", "STN", "WD", "WS"] and "GST_WS" in tokens and "VS" in tokens:
            header = tokens
            continue
        if header and not raw.lstrip().startswith("#") and len(tokens) >= len(header):
            return dict(zip(header, tokens))
    return None


def _surface_float(value: Any) -> Optional[float]:
    return _parse_loose_number(value)


def _surface_precipitating(row: Dict[str, str]) -> bool:
    rain_amount = _surface_float(row.get("RN"))
    if rain_amount is not None and rain_amount > 0:
        return True
    current_weather = str(row.get("WW") or "")
    return any(token in current_weather for token in ("비", "눈", "소나기", "진눈깨비", "우박"))


def _surface_visibility_km(row: Dict[str, str]) -> Optional[float]:
    visibility = _surface_float(row.get("VS"))
    return round(visibility / 100.0, 3) if visibility is not None and visibility >= 0 else None


def _surface_wind_direction_deg(row: Dict[str, str]) -> float:
    wind_direction = _surface_float(row.get("WD"))
    if wind_direction is None:
        return 0.0
    if 0.0 <= wind_direction <= 36.0:
        return round(wind_direction * 10.0, 1)
    return round(wind_direction, 1)


async def fetch_open_meteo_surface_display(lat: float, lon: float) -> Optional[Dict[str, Any]]:
    url = "https://api.open-meteo.com/v1/forecast"
    params = {
        "latitude": lat,
        "longitude": lon,
        "current": "temperature_2m,relative_humidity_2m,dew_point_2m,weather_code,cloud_cover,wind_speed_10m,wind_direction_10m,wind_gusts_10m,visibility,precipitation_probability",
        "daily": "sunrise,sunset",
        "timezone": "Asia/Seoul",
    }
    try:
        async with httpx.AsyncClient(timeout=OPEN_METEO_DISPLAY_REQUEST_TIMEOUT_S) as client:
            response = await client.get(url, params=params)
    except Exception:
        return None
    if response.status_code != 200:
        return None
    try:
        payload = response.json()
    except ValueError:
        return None
    current = payload.get("current", {})
    daily = payload.get("daily", {})
    sunrise = str(daily.get("sunrise", ["00:00"])[0]).split("T")[-1][:5]
    sunset = str(daily.get("sunset", ["00:00"])[0]).split("T")[-1][:5]
    return {
        "wind_speed": current.get("wind_speed_10m", 5) / 3.6,
        "gust_speed": current.get("wind_gusts_10m", 8) / 3.6,
        "wind_direction": current.get("wind_direction_10m", 0),
        "visibility": current.get("visibility", 10000) / 1000,
        "precipitation_prob": current.get("precipitation_probability", 0),
        "weather_code": current.get("weather_code", 0),
        "temperature": current.get("temperature_2m", 20),
        "dew_point": current.get("dew_point_2m", 15),
        "humidity": current.get("relative_humidity_2m", 50),
        "cloud_cover": current.get("cloud_cover", 0),
        "sunrise": sunrise,
        "sunset": sunset,
        "source": "open_meteo_surface",
        "source_chain": ["open_meteo_surface"],
        "profile_source": "surface_only",
        "stale_cache": False,
        "available": True,
        "authoritative": False,
        "authority_source": None,
    }


async def fetch_kma_surface_observation(lat: float, lon: float) -> Dict[str, Any]:
    api_key = _kma_api_key_for("surface")
    if not api_key:
        raise SurfaceWeatherFetchError(SURFACE_WEATHER_REASON_UNCONFIGURED)

    station = nearest_kma_surface_station(lat, lon)
    last_http_status: Optional[int] = None
    last_http_reason: Optional[str] = None
    # Older whole-hour observations are already outside the 60-minute receipt lifetime.
    cycle = latest_kma_surface_cycles(limit=1)[0]
    for display in (1, 0):
        try:
            async with httpx.AsyncClient(timeout=KMA_SURFACE_REQUEST_TIMEOUT_S) as client:
                response = await client.get(
                    "https://apihub.kma.go.kr/api/typ01/url/kma_sfctm2.php",
                    params={
                        "tm": cycle,
                        "stn": station["id"],
                        "disp": display,
                        "help": 0,
                        "authKey": api_key,
                    },
                )
        except httpx.TimeoutException as error:
            raise SurfaceWeatherFetchError(SURFACE_WEATHER_REASON_TIMEOUT) from error
        except Exception as error:
            raise SurfaceWeatherFetchError(SURFACE_WEATHER_REASON_HTTP) from error
        if response.status_code != 200:
            last_http_status = response.status_code
            last_http_reason = _surface_weather_http_reason(response.status_code, response.text)
            break
        row = _parse_kma_surface_row(response.text)
        if row is None:
            body_reason = _surface_weather_http_reason(response.status_code, response.text)
            if body_reason in {SURFACE_WEATHER_REASON_AUTH, SURFACE_WEATHER_REASON_QUOTA}:
                last_http_status = response.status_code
                last_http_reason = body_reason
                break
            body = response.text.strip()
            if body.lower().startswith(("<!doctype", "<html")):
                raise SurfaceWeatherFetchError("surface_weather_service_notice")
            if "#START" in body and not re.search(r"(?m)^\s*\d{12}\s", body):
                raise SurfaceWeatherFetchError("surface_weather_no_observation")
            if not display and re.search(r"(?m)^\s*\d{12}\s", body):
                raise SurfaceWeatherFetchError("surface_weather_column_mismatch")
            continue
        observed_at_utc = _parse_surface_weather_datetime(row.get("TM"))
        if observed_at_utc is None:
            raise SurfaceWeatherFetchError(SURFACE_WEATHER_REASON_PARSE)
        freshness_reason = _surface_weather_freshness_reason(observed_at_utc)
        if freshness_reason is not None:
            raise SurfaceWeatherFetchError(freshness_reason)
        if row.get("STN") != str(station["id"]):
            raise SurfaceWeatherFetchError("surface_weather_station_mismatch")
        precipitation = _surface_precipitating(row)
        wind_speed = _surface_float(row.get("WS"))
        direction = _surface_float(row.get("WD"))
        visibility = _surface_visibility_km(row)
        temperature = _surface_float(row.get("TA"))
        humidity = _surface_float(row.get("HM"))
        gust_speed = _surface_float(row.get("GST_WS"))
        valid = {
            "WS": wind_speed is not None and 0 <= wind_speed < 150,
            "WD": direction is not None and 0 <= direction <= 36,
            "VS": visibility is not None,
            "TA": temperature is not None and -90 <= temperature <= 65,
            "HM": humidity is not None and 0 <= humidity <= 100,
            "GST_WS": gust_speed is not None and 0 <= gust_speed < 150,
        }
        missing = [name for name, ok in valid.items() if not ok]
        if missing:
            reason = "surface_gust_unobserved" if missing == ["GST_WS"] else "surface_weather_missing_fields"
            result = _make_weather_unavailable(reason)
            result["missing_fields"] = missing
            result["surface_format"] = (
                "json" if response.text.lstrip("\ufeff \t\r\n").startswith(("{", "[")) else
                "text_with_rn_jun" if "RN_JUN" in row else "text"
            )
            result["observed_at_kst"] = observed_at_utc.astimezone(KST).isoformat()
            if valid["WS"] and valid["WD"]:
                distance = haversine_distance_m(RoutePoint(lat=lat, lon=lon),
                                                 RoutePoint(lat=station["lat"], lon=station["lon"]))
                result["reference_observation"] = {
                    "source": "kma_asos_hourly", "station_id": station["id"], "station_name": station["name"],
                    "observed_at_utc": observed_at_utc.isoformat(), "distance_km": round(distance / 1000, 2),
                    "wind_speed_mps": wind_speed, "wind_direction_deg": _surface_wind_direction_deg(row),
                    "visibility_km": visibility, "temperature_c": temperature if valid["TA"] else None,
                }
            return result
        sea_level_pressure = _surface_float(row.get("PS"))
        local_pressure = _surface_float(row.get("PA"))
        result = {
            "wind_speed": round(wind_speed, 3),
            "gust_speed": round(gust_speed, 3),
            "wind_direction": _surface_wind_direction_deg(row),
            "visibility": visibility,
            "precipitation_prob": 100 if precipitation else 0,
            "weather_code": 61 if precipitation else 0,
            "temperature": temperature,
            "dew_point": _surface_float(row.get("TD")) or 15.0,
            "humidity": int(round(humidity)),
            "cloud_cover": int(round((_surface_float(row.get("CA_TOT")) or 0.0) * 10.0)),
            "pressure_hpa": sea_level_pressure if sea_level_pressure is not None else (local_pressure or 1013.25),
            "sunrise": "06:00",
            "sunset": "18:00",
            "source": "kma_surface_observation",
            "source_chain": ["kma_surface_observation"],
            "profile_source": "surface_only",
            "stale_cache": False,
            "available": True,
            "authoritative": True,
            "authority_source": "kma_surface_observation",
            "station_id": station["id"],
            "station_name": station["name"],
            "observed_at_utc": observed_at_utc.isoformat(),
            "expires_at_utc": (observed_at_utc + SURFACE_WEATHER_RECEIPT_TTL).isoformat(),
        }
        return _bind_surface_weather_to_request(
            result,
            latitude=lat,
            longitude=lon,
            selection_id=None,
        )
    if last_http_status is not None:
        reason = last_http_reason or SURFACE_WEATHER_REASON_HTTP
        LOGGER.warning(
            "official_provider_failure provider=kma_surface status=%s reason=%s",
            last_http_status,
            reason,
        )
        raise SurfaceWeatherFetchError(reason)
    raise SurfaceWeatherFetchError(SURFACE_WEATHER_REASON_PARSE)

def latest_kma_cycles(now_utc: Optional[datetime] = None, limit: int = 4) -> List[str]:
    now_utc = now_utc or datetime.now(timezone.utc)
    current_hour = 12 if now_utc.hour >= 12 else 0
    current_cycle = now_utc.replace(hour=current_hour, minute=0, second=0, microsecond=0)
    cycles = []
    cursor = current_cycle
    while len(cycles) < limit:
        cycles.append(cursor.strftime("%Y%m%d%H%M"))
        cursor -= timedelta(hours=12)
    return cycles


def latest_wind_profiler_cycles(now_utc: Optional[datetime] = None, limit: int = 18) -> List[str]:
    now_utc = now_utc or datetime.now(timezone.utc)
    minute_bucket = (now_utc.minute // 10) * 10
    cursor = now_utc.replace(minute=minute_bucket, second=0, microsecond=0)
    cycles = []
    while len(cycles) < limit:
        cycles.append(cursor.strftime("%Y%m%d%H%M"))
        cursor -= timedelta(minutes=10)
    return cycles

def parse_kma_upper_air_text(text: str) -> List[Dict]:
    rows: List[Dict] = []
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        tokens = line.split()
        numeric_values = []
        for token in tokens:
            try:
                numeric_values.append(float(token))
            except ValueError:
                continue
        if len(numeric_values) < 8:
            continue
        # KMA upp_temp rows are:
        # YYMMDDHHMI STN PA GH TA TD WD WS FLAG
        pa, gh, ta, td, wd, ws = numeric_values[2:8]
        if pa <= 0 or gh < 0 or ta < -100 or wd < -100 or ws < -100:
            continue
        rows.append({
            "pressure_hpa": pa,
            "height_m": gh,
            "temperature_c": ta,
            "dew_point_c": td,
            "wind_direction_deg": wd,
            "wind_speed_mps": ws
        })
    rows.sort(key=lambda item: item["height_m"])
    return rows


def parse_kma_wind_profiler_text(text: str) -> Dict[int, List[Dict]]:
    grouped_rows: Dict[int, List[Dict]] = {}
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        tokens = line.split()
        numeric_values = []
        for token in tokens:
            try:
                numeric_values.append(float(token))
            except ValueError:
                continue
        # TM STN HT WD WS U V W QC
        if len(numeric_values) < 9:
            continue
        stn = int(numeric_values[1])
        ht, wd, ws, u, v, w, qc = numeric_values[2:9]
        if ht < 0 or ht > WIND_PROFILER_MAX_ALT_M or wd < -100 or ws < -100:
            continue
        grouped_rows.setdefault(stn, []).append({
            "height_m": ht,
            "wind_direction_deg": wd,
            "wind_speed_mps": ws,
            "u_component": u,
            "v_component": v,
            "w_component": w,
            "qc": qc,
        })

    for stn_rows in grouped_rows.values():
        stn_rows.sort(key=lambda item: item["height_m"])
    return grouped_rows

def interpolate_profile_layer(profile: List[Dict], mission_altitude: float) -> Optional[Dict]:
    if not profile:
        return None
    mission_altitude = max(0.0, mission_altitude)
    lower = profile[0]
    upper = profile[-1]
    for row in profile:
        if row["height_m"] <= mission_altitude:
            lower = row
        if row["height_m"] >= mission_altitude:
            upper = row
            break
    if lower["height_m"] == upper["height_m"]:
        return dict(lower)
    span = upper["height_m"] - lower["height_m"]
    if span <= 0:
        return dict(lower)
    ratio = (mission_altitude - lower["height_m"]) / span
    layer = {"height_m": mission_altitude}
    for key in ["pressure_hpa", "temperature_c", "dew_point_c", "wind_direction_deg", "wind_speed_mps"]:
        lower_value = lower.get(key)
        upper_value = upper.get(key)
        if lower_value is None and upper_value is None:
            continue
        if lower_value is None:
            layer[key] = upper_value
        elif upper_value is None:
            layer[key] = lower_value
        else:
            layer[key] = lower_value + (upper_value - lower_value) * ratio
    return layer


def build_surface_anchor(weather: Dict) -> Dict:
    surface_temp = float(weather.get("temperature", 20.0))
    surface_dew = float(weather.get("dew_point", max(surface_temp - 3.0, -20.0)))
    return {
        "pressure_hpa": 1013.25,
        "height_m": 0.0,
        "temperature_c": surface_temp,
        "dew_point_c": surface_dew,
        "wind_direction_deg": float(weather.get("wind_direction_surface", weather.get("wind_direction", 0.0))),
        "wind_speed_mps": float(weather.get("wind_speed_surface", weather.get("wind_speed", 0.0))),
    }


def build_synthetic_profile_layer(weather: Dict, altitude_m: float) -> Dict:
    surface = build_surface_anchor(weather)
    pressure_hpa = surface["pressure_hpa"] * math.exp(-altitude_m / 8434.5)
    temperature_c = surface["temperature_c"] - 0.0065 * altitude_m
    dew_point_c = surface["dew_point_c"] - 0.002 * altitude_m
    wind_speed_mps = max(0.0, surface["wind_speed_mps"] * (1.0 + min(altitude_m, 200.0) * 0.003))
    return {
        "pressure_hpa": pressure_hpa,
        "height_m": altitude_m,
        "temperature_c": temperature_c,
        "dew_point_c": dew_point_c,
        "wind_direction_deg": surface["wind_direction_deg"],
        "wind_speed_mps": wind_speed_mps,
    }


def build_profile_layers(
    weather: Dict,
    upper_air: Optional[Dict],
    wind_profiler: Optional[Dict],
    altitude_max_m: int = 200,
    step_m: int = 5
) -> List[Dict]:
    layers: List[Dict] = []
    upper_profile = None
    if upper_air and upper_air.get("layers"):
        upper_profile = [build_surface_anchor(weather)] + list(upper_air["layers"])
        upper_profile.sort(key=lambda item: item["height_m"])

    profiler_profile = wind_profiler["layers"] if wind_profiler and wind_profiler.get("layers") else None

    for altitude in range(0, altitude_max_m + 1, step_m):
        if upper_profile:
            layer = interpolate_profile_layer(upper_profile, float(altitude))
        else:
            layer = build_synthetic_profile_layer(weather, float(altitude))

        if not layer:
            layer = build_synthetic_profile_layer(weather, float(altitude))

        if profiler_profile:
            profiler_layer = interpolate_profile_layer(profiler_profile, float(altitude))
            if profiler_layer:
                layer["wind_speed_mps"] = profiler_layer["wind_speed_mps"]
                layer["wind_direction_deg"] = profiler_layer["wind_direction_deg"]

        density = calculate_air_density(layer["pressure_hpa"], layer["temperature_c"])
        layers.append({
            "height_m": round(layer["height_m"], 1),
            "pressure_hpa": round(layer["pressure_hpa"], 1),
            "temperature_c": round(layer["temperature_c"], 1),
            "dew_point_c": round(layer["dew_point_c"], 1),
            "wind_direction_deg": round(layer["wind_direction_deg"], 1),
            "wind_speed_mps": round(layer["wind_speed_mps"], 2),
            "density": density
        })

    return layers

def calculate_air_density(pressure_hpa: float, temperature_c: float) -> float:
    pressure_pa = pressure_hpa * 100.0
    temperature_k = temperature_c + 273.15
    if temperature_k <= 0:
        return 1.225
    return round(pressure_pa / (287.05 * temperature_k), 3)


async def fetch_wis2_station_metadata(stn: int) -> Optional[Dict[str, Any]]:
    if stn in WIS2_STATION_CACHE:
        return WIS2_STATION_CACHE[stn]

    url = WIS2_STATION_ENDPOINT.format(stn=stn)
    try:
        async with httpx.AsyncClient(timeout=8) as client:
            response = await client.get(url)
            if response.status_code != 200:
                return None
            payload = response.json()
    except Exception:
        return None

    properties = payload.get("properties") or {}
    geometry = payload.get("geometry") or {}
    coords = geometry.get("coordinates") or []
    if len(coords) < 2:
        return None

    station = {
        "id": stn,
        "name": properties.get("name") or f"STN-{stn}",
        "lat": float(coords[1]),
        "lon": float(coords[0]),
    }
    WIS2_STATION_CACHE[stn] = station
    return station

async def fetch_kma_upper_air_profile(lat: float, lon: float) -> Optional[Dict]:
    api_key = _kma_api_key_for("upper_air")
    if not api_key:
        return None

    cache_key = f"{_round_coord(lat)},{_round_coord(lon)}"
    cached = _cache_get(UPPER_AIR_CACHE, cache_key, UPPER_AIR_CACHE_TTL_S)
    if cached is not None:
        return cached

    stations = sorted(
        KMA_DEFAULT_STATIONS,
        key=lambda station: math.sqrt((station["lat"] - lat) ** 2 + (station["lon"] - lon) ** 2)
    )
    async with httpx.AsyncClient(timeout=8) as client:
        for station in stations:
            for cycle in latest_kma_cycles():
                url = "https://apihub.kma.go.kr/api/typ01/url/upp_temp.php"
                params = {
                    "tm": cycle,
                    "stn": station["id"],
                    "pa": 0,
                    "help": 0,
                    "authKey": api_key
                }
                try:
                    response = await client.get(url, params=params)
                    if response.status_code != 200:
                        continue
                    rows = parse_kma_upper_air_text(response.text)
                    if rows:
                        result = {
                            "station_id": station["id"],
                            "station_name": station["name"],
                            "observed_at_utc": cycle,
                            "layers": rows,
                            "stale_cache": False
                        }
                        _cache_set(UPPER_AIR_LAST_GOOD_CACHE, cache_key, result)
                        return _cache_set(UPPER_AIR_CACHE, cache_key, result)
                except Exception:
                    continue

    stale = _cache_get_stale(UPPER_AIR_LAST_GOOD_CACHE, cache_key, UPPER_AIR_STALE_TTL_S)
    if stale:
        return _mark_stale_payload(stale)

    return _cache_set(UPPER_AIR_CACHE, cache_key, None)


async def fetch_kma_wind_profiler_profile(lat: float, lon: float, mode: str = WIND_PROFILER_MODE) -> Optional[Dict]:
    api_key = _kma_api_key_for("wind_profiler")
    if not api_key:
        return None

    cache_key = f"{mode}:{_round_coord(lat)},{_round_coord(lon)}"
    cached = _cache_get(WIND_PROFILER_CACHE, cache_key, WIND_PROFILER_CACHE_TTL_S)
    if cached is not None:
        return cached

    async with httpx.AsyncClient(timeout=10) as client:
        for cycle in latest_wind_profiler_cycles():
            url = "https://apihub.kma.go.kr/api/typ01/url/kma_wpf.php"
            params = {
                "tm": cycle,
                "stn": 0,
                "mode": mode,
                "help": 0,
                "authKey": api_key
            }
            try:
                response = await client.get(url, params=params)
                if response.status_code != 200:
                    continue
                grouped_rows = parse_kma_wind_profiler_text(response.text)
                if not grouped_rows:
                    continue
            except Exception:
                continue

            station_candidates: List[Dict[str, Any]] = []
            for stn, layers in grouped_rows.items():
                metadata = await fetch_wis2_station_metadata(stn)
                if not metadata:
                    continue
                station_candidates.append({
                    "station": metadata,
                    "layers": layers
                })

            if not station_candidates:
                continue

            station_candidates.sort(
                key=lambda item: math.sqrt((item["station"]["lat"] - lat) ** 2 + (item["station"]["lon"] - lon) ** 2)
            )
            selected = station_candidates[0]
            result = {
                "station_id": selected["station"]["id"],
                "station_name": selected["station"]["name"],
                "observed_at_utc": cycle,
                "mode": mode,
                "layers": selected["layers"],
                "stale_cache": False
            }
            _cache_set(WIND_PROFILER_LAST_GOOD_CACHE, cache_key, result)
            return _cache_set(WIND_PROFILER_CACHE, cache_key, result)

    stale = _cache_get_stale(WIND_PROFILER_LAST_GOOD_CACHE, cache_key, WIND_PROFILER_STALE_TTL_S)
    if stale:
        return _mark_stale_payload(stale)

    return _cache_set(WIND_PROFILER_CACHE, cache_key, None)

# ============================================
# 게이트 계산 로직
# ============================================

def calculate_fcanyon(h: float, w: float) -> float:
    hw_ratio = h / w if w > 0 else 1
    return 1 + 0.3 * min(hw_ratio, 3)

def calculate_ews(wind_speed: float, fcanyon: float, alignment_factor: float = 1.0) -> float:
    return wind_speed * fcanyon * 1.2 * 1.3 * alignment_factor

def evaluate_gate0(req: EvaluationRequest, weather: Dict) -> GateResult:
    reasons = []
    if req.no_fly_zone: reasons.append("❌비행금지구역")
    if req.crowd_area: reasons.append("❌인파밀집지역")
    
    rain_prob = weather.get("precipitation_prob", 0)
    w_code = weather.get("weather_code", 0)
    is_raining = w_code >= 51
    
    if rain_prob >= 70: reasons.append(f"❌강수확률 높음({rain_prob}%)")
    elif is_raining: reasons.append("❌현재 비/눈")

    if reasons:
        return GateResult(gate="Gate0", status=JudgmentLevel.NO_GO, reason=" / ".join(reasons))
    return GateResult(gate="Gate0", status=JudgmentLevel.GO, reason="✅비행 방해 요소 없음")

def evaluate_gate1(req: EvaluationRequest) -> GateResult:
    gps = req.gps_locked
    glo = req.glonass_locked
    if gps >= 8 and glo >= 4:
        return GateResult(gate="Gate1", status=JudgmentLevel.GO, reason=f"✅양호 (GPS:{gps}, GLO:{glo})")
    return GateResult(gate="Gate1", status=JudgmentLevel.NO_GO, reason=f"❌위성신호 부족 (GPS:{gps}, GLO:{glo})", threshold="GPS 8+, GLO 4+")

def evaluate_gate2(weather: Dict) -> GateResult:
    vis = weather.get("visibility", 10)
    if vis >= 3:
        return GateResult(gate="Gate2", status=JudgmentLevel.GO, reason=f"✅양호 (시정 {vis:.1f}km)")
    elif vis < 1:
        return GateResult(gate="Gate2", status=JudgmentLevel.NO_GO, reason=f"❌시야 미확보 ({vis:.1f}km)", threshold="1km")
    return GateResult(gate="Gate2", status=JudgmentLevel.RESTRICT, reason=f"⚠️안개 주의 ({vis:.1f}km)", threshold="3km")

def evaluate_gate3(ews: float, drone_spec: Dict) -> GateResult:
    limit = drone_spec["wind"]
    msg = f"빌딩풍 {ews:.1f}m/s vs 한계 {limit}m/s"
    if ews <= limit * 0.8:
        return GateResult(gate="Gate3", status=JudgmentLevel.GO, reason=f"✅바람 잔잔함 ({msg})", value=ews, threshold=str(limit))
    elif ews <= limit:
        return GateResult(gate="Gate3", status=JudgmentLevel.RESTRICT, reason=f"⚠️주의 필요 ({msg})", value=ews, threshold=str(limit))
    return GateResult(gate="Gate3", status=JudgmentLevel.NO_GO, reason=f"❌비행 불가: 강풍 ({msg})", value=ews, threshold=str(limit))

def evaluate_gate4(gust: float, drone_spec: Dict) -> GateResult:
    limit = drone_spec["gust"]
    effective_gust = gust * 1.3
    msg = f"순간돌풍 {effective_gust:.1f}m/s vs 한계 {limit}m/s"
    if effective_gust <= limit:
        return GateResult(gate="Gate4", status=JudgmentLevel.GO, reason=f"✅안전 ({msg})", value=effective_gust)
    return GateResult(gate="Gate4", status=JudgmentLevel.NO_GO, reason=f"❌비행 위험: 돌풍 ({msg})", value=effective_gust, threshold=str(limit))


def resolve_drone_spec(drone_type: str) -> Dict:
    try:
        return DRONE_SPECS[DroneModel(drone_type)]
    except ValueError:
        return DRONE_SPECS[DroneModel.MAVIC_3]


def haversine_distance_m(a: RoutePoint, b: RoutePoint) -> float:
    radius_m = 6371000
    lat1 = math.radians(a.lat)
    lat2 = math.radians(b.lat)
    dlat = math.radians(b.lat - a.lat)
    dlon = math.radians(b.lon - a.lon)
    h = (
        math.sin(dlat / 2) ** 2 +
        math.cos(lat1) * math.cos(lat2) * math.sin(dlon / 2) ** 2
    )
    return 2 * radius_m * math.asin(math.sqrt(h))


def interpolate_route_point(a: RoutePoint, b: RoutePoint, ratio: float) -> Dict[str, float]:
    return {
        "lat": a.lat + (b.lat - a.lat) * ratio,
        "lon": a.lon + (b.lon - a.lon) * ratio,
    }


def worst_judgment(statuses: List[JudgmentLevel]) -> JudgmentLevel:
    if JudgmentLevel.NO_GO in statuses:
        return JudgmentLevel.NO_GO
    if JudgmentLevel.RESTRICT in statuses:
        return JudgmentLevel.RESTRICT
    return JudgmentLevel.GO


def estimate_route_building_height(lat: float, lon: float, with_metadata: bool = False):
    try:
        from building_height import predict_building_height
        result = predict_building_height(lat, lon)
        height = float(result.get("estimated_height_m", 25.0))
        if with_metadata:
            source_chain = _normalize_source_chain(result.get("source_chain") or [result.get("source") or "building_height_heuristic"])
            return {
                "height_m": height,
                "estimated_floors": int(result.get("estimated_floors", 0) or 0),
                "confidence": _clamp(result.get("building_confidence", result.get("confidence", 0.6)), 0.0, 1.0),
                "source": result.get("source", "building_height_heuristic"),
                "profile_source": result.get("profile_source", "coordinate_based"),
                "source_chain": source_chain,
                "method": result.get("method"),
            }
        return height
    except Exception:
        fallback_height = round(18.0 + abs(math.sin(lat * 41.7 + lon * 17.3)) * 35.0, 1)
        if with_metadata:
            return {
                "height_m": fallback_height,
                "estimated_floors": max(1, int(round(fallback_height / 3.3))),
                "confidence": 0.45,
                "source": "building_height_fallback",
                "profile_source": "coordinate_based",
                "source_chain": ["building_height_fallback"],
                "method": "heuristic_fallback",
            }
        return fallback_height


# ============================================
# API 엔드포인트
# ============================================

@app.get("/health")
async def health_check():
    deployment_revision = (
        os.getenv("RENDER_GIT_COMMIT")
        or os.getenv("GIT_COMMIT")
        or "local"
    )[:12]
    kma_configuration = _kma_capability_configuration()
    return {
        "status": "ok",
        "version": app.version,
        "kma_configured": any(kma_configuration.values()),
        "kma_surface_configured": kma_configuration["surface"],
        "kma_upper_air_configured": kma_configuration["upper_air"],
        "kma_wind_profiler_configured": kma_configuration["wind_profiler"],
        "deployment_revision": deployment_revision,
    }


@app.get("/api/official-gis/readiness")
async def get_official_gis_readiness_api():
    return _official_gis_readiness()

@app.get("/api/kma/status")
async def get_kma_status(lat: float = 37.558056, lon: float = 126.708333):
    # A usable upper-air profile alone is not enough for an authoritative
    # near-surface flight decision. Keep each provider capability explicit so
    # operations cannot mistake a radiosonde success for verified 0-200 m weather.
    surface, upper_air, wind_profiler = await asyncio.gather(
        fetch_weather_safe(lat, lon),
        fetch_kma_upper_air_profile_safe(lat, lon),
        fetch_kma_wind_profiler_profile_safe(lat, lon),
    )
    surface_available = bool(surface.get("available") and surface.get("authoritative"))
    upper_air_available = bool(upper_air and not upper_air.get("stale_cache"))
    wind_profiler_available = bool(wind_profiler and not wind_profiler.get("stale_cache"))
    authoritative_available = surface_available and upper_air_available and wind_profiler_available

    result = {
        "configured": any(bool(_kma_api_key_for(capability)) for capability in KMA_CREDENTIAL_ENV_BY_CAPABILITY),
        "available": authoritative_available,
        "authoritative_flight_weather_available": authoritative_available,
        "reason": (
            surface.get("reason")
            if not surface_available
            else "wind_profiler_unavailable"
            if not wind_profiler_available
            else "upper_air_profile_unavailable"
            if not upper_air_available
            else None
        ),
        "surface": {
            "configured": bool(_kma_api_key_for("surface")),
            "credential_scope": _kma_credential_scope("surface"),
            "available": surface_available,
            "reason": surface.get("reason") if not surface_available else None,
            "observed_at_kst": surface.get("observed_at_kst"),
            "missing_fields": surface.get("missing_fields", []),
            "format": surface.get("surface_format"),
        },
        "upper_air": {
            "configured": bool(_kma_api_key_for("upper_air")),
            "credential_scope": _kma_credential_scope("upper_air"),
            "available": upper_air_available,
            "station_id": upper_air.get("station_id") if upper_air_available else None,
            "station_name": upper_air.get("station_name") if upper_air_available else None,
            "observed_at_utc": upper_air.get("observed_at_utc") if upper_air_available else None,
            "layer_count": len(upper_air.get("layers") or []) if upper_air_available else 0,
        },
        "wind_profiler": {
            "configured": bool(_kma_api_key_for("wind_profiler")),
            "credential_scope": _kma_credential_scope("wind_profiler"),
            "available": wind_profiler_available,
            "station_id": wind_profiler.get("station_id") if wind_profiler_available else None,
            "station_name": wind_profiler.get("station_name") if wind_profiler_available else None,
            "observed_at_utc": wind_profiler.get("observed_at_utc") if wind_profiler_available else None,
            "layer_count": len(wind_profiler.get("layers") or []) if wind_profiler_available else 0,
        },
    }
    return result

@app.get("/api/kp")
async def get_kp_index_api():
    kp = await fetch_kp_index()
    return {"kp_index": kp}

@app.get("/api/road-width")
async def get_road_width_api(
    lat: float,
    lon: float,
    road_name: Optional[str] = None,
    selection_id: Optional[SelectionId] = None,
):
    evidence = await fetch_road_width_evidence(lat, lon, road_name=road_name)
    return _attach_api_contract(evidence, selection_id)


@app.get("/api/canyon-width")
async def get_canyon_width_api(
    lat: float,
    lon: float,
    road_name: Optional[str] = None,
    selection_id: Optional[SelectionId] = None,
    authorization: Optional[str] = Header(default=None),
):
    if OFFICIAL_GIS_BRIDGE_INBOUND_TOKEN:
        expected = f"Bearer {OFFICIAL_GIS_BRIDGE_INBOUND_TOKEN}"
        if not authorization or not secrets.compare_digest(authorization, expected):
            raise HTTPException(status_code=401, detail="official GIS bridge authorization required")
    building_selection = None
    if selection_id is not None:
        selection_context = await _lookup_building_selection(lat, lon, selection_id)
        candidate = selection_context.get("building_selection")
        building_selection = candidate if isinstance(candidate, dict) else None
    evidence = await fetch_canyon_width_evidence(
        lat,
        lon,
        road_name=road_name,
        selection_id=selection_id,
        target_identifier=_canyon_target_identifier(building_selection),
    )
    return _attach_api_contract(evidence, selection_id)

def _public_weather(weather: Dict[str, Any]) -> Dict[str, Any]:
    """Keep internal calculation defaults out of unavailable observation reports."""
    if weather.get("available") is not False:
        return weather
    hidden = (set(_default_weather_fields()) - {"profile_source"}) | {
        "wind_speed_surface", "wind_direction_surface", "gust_speed_surface",
    }
    return {key: None if key in hidden else value for key, value in weather.items()}


@app.get("/api/weather")
async def get_weather_api(
    lat: float = 37.5665,
    lon: float = 126.9780,
    selection_id: Optional[SelectionId] = None,
    include_reference: bool = False,
):
    w = await fetch_weather_safe(lat, lon, selection_id=selection_id)
    kp = await fetch_kp_index_safe()
    w["kp_index"] = kp
    upper_air, wind_profiler = await asyncio.gather(
        fetch_kma_upper_air_profile_safe(lat, lon),
        fetch_kma_wind_profiler_profile_safe(lat, lon)
    )
    source_suffixes = []
    if w.get("stale_cache"):
        source_suffixes.append("stale_surface_cache")
    if upper_air and upper_air.get("stale_cache"):
        source_suffixes.append("stale_upper_air_cache")
    if wind_profiler and wind_profiler.get("stale_cache"):
        source_suffixes.append("stale_wind_profiler_cache")
    w = _attach_weather_provenance(w, upper_air, wind_profiler)
    w["source"] = _weather_source_text(w, source_suffixes)
    weather_evidence = _build_weather_evidence(
        w,
        context=WeatherEvidenceContext(
            latitude=lat,
            longitude=lon,
            selection_id=selection_id,
        ),
        upper_air_available=bool(upper_air),
        wind_profiler_available=bool(wind_profiler),
    )
    observation = w.pop("reference_observation", None)
    reference = None
    if include_reference and selection_id and not weather_evidence.get("authoritative"):
        reference = observation or await fetch_surface_reference(lat, lon, selection_id)
        if reference is None and -90 <= lat <= 90 and -180 <= lon <= 180:
            station = nearest_kma_surface_station(lat, lon)
            distance = haversine_distance_m(RoutePoint(lat=lat, lon=lon),
                                            RoutePoint(lat=station["lat"], lon=station["lon"]))
            reference = await fetch_minute_reference(station, distance / 1000)
    return _attach_api_contract(
        {
            "weather": _public_weather(w),
            "reference_observation": reference,
            "weather_evidence": weather_evidence,
            "source_chain": weather_evidence.get("source_chain", []),
            "reason": weather_evidence.get("reason"),
        },
        selection_id,
        official_available=bool(weather_evidence.get("authoritative")),
        status=weather_evidence.get("status"),
    )

@app.post("/api/evaluate", response_model=EvaluationResponse)
async def evaluate_flight(request: EvaluationRequest):
    if request.correlation_id is not None:
        return JSONResponse(
            status_code=422,
            content={
                "status": "unavailable",
                "reason": "client_correlation_id_rejected",
                "source_chain": ["render_validation"],
                "official_available": False,
                "selection_id": request.selection_id,
            },
        )
    building_selection = None
    if request.selection_id is not None:
        server_footprint = await _lookup_building_selection(
            request.latitude,
            request.longitude,
            request.selection_id,
        )
        building_selection = server_footprint.get("building_selection")
        if isinstance(building_selection, dict):
            building_selection = dict(building_selection)
            for receipt_name in ("official_footprint_receipt", "official_registry_receipt"):
                selection_receipt = building_selection.get(receipt_name)
                if isinstance(selection_receipt, dict):
                    selection_receipt = dict(selection_receipt)
                    selection_receipt["selection_id"] = request.selection_id
                    building_selection[receipt_name] = selection_receipt
        official_height = _build_official_building_height_evidence(server_footprint)
        selection_verified = bool(
            isinstance(building_selection, dict)
            and building_selection.get("selection_id") == request.selection_id
            and building_selection.get("status") == "official_verified"
            and official_height
        )
        if selection_verified:
            receipt = dict(official_height.get("receipt") or {})
            receipt["registry_receipt"] = building_selection.get("official_registry_receipt")
            receipt["selection_id"] = request.selection_id
            official_height["receipt"] = receipt
            request = request.model_copy(
                update={
                    "building_height": official_height["estimated_height_m"],
                    "building_source": official_height.get("source"),
                    "building_profile_source": official_height.get("profile_source"),
                    "building_source_chain": official_height.get("source_chain"),
                    "building_confidence": official_height.get("building_confidence"),
                    "building_evidence": official_height,
                }
            )
        else:
            request = request.model_copy(
                update={
                    "building_height": 0.0,
                    "building_source": server_footprint.get("source") or "official_building_unavailable",
                    "building_profile_source": "official_unavailable",
                    "building_source_chain": server_footprint.get("source_chain") or ["official_building_unavailable"],
                    "building_confidence": 0.0,
                    "building_evidence": {
                        "available": False,
                        "official_available": False,
                        "status": "unavailable",
                        "source": server_footprint.get("source") or "official_building_unavailable",
                        "source_chain": server_footprint.get("source_chain") or ["official_building_unavailable"],
                        "reason": server_footprint.get("registry_reason") or server_footprint.get("reason") or "official_building_unavailable",
                    },
                }
            )
    # 1. Weather
    if request.wind_speed is not None:
        # 수동 입력 시
        weather = {
            "wind_speed": request.wind_speed,
            "gust_speed": request.gust_speed or request.wind_speed * 1.5,
            "visibility": request.visibility or 10.0,
            "precipitation_prob": request.precipitation_prob or 0,
            "weather_code": 0,
            "temperature": request.temperature or 20,
            "humidity": request.humidity or 50,
            "dew_point": 15,
            "cloud_cover": 20,
            "wind_direction": 0,
            "sunrise": "06:00",
            "sunset": "18:00",
            "source": "manual_surface_input",
            "source_chain": ["manual_surface_input"],
            "profile_source": "surface_only",
            "stale_cache": False,
            "available": True,
            "authoritative": False,
            "authority_source": None,
        }
        kp = request.kp_index or 3.0
    else:
        weather = await fetch_weather_safe(
            request.latitude,
            request.longitude,
            selection_id=request.selection_id,
        )
        kp = await fetch_kp_index_safe()
    
    weather["kp_index"] = kp
    upper_air, wind_profiler = await asyncio.gather(
        fetch_kma_upper_air_profile_safe(request.latitude, request.longitude),
        fetch_kma_wind_profiler_profile_safe(request.latitude, request.longitude)
    )
    selected_layer = None
    wind_profiler_layer = None
    source_suffixes = []
    if weather.get("stale_cache"):
        source_suffixes.append("stale_surface_cache")
    if upper_air:
        selected_layer = interpolate_profile_layer(upper_air["layers"], request.mission_altitude)
        if selected_layer:
            weather["wind_speed_surface"] = weather["wind_speed"]
            weather["gust_speed_surface"] = weather["gust_speed"]
            weather["wind_direction_surface"] = weather["wind_direction"]
            weather["wind_speed"] = round(selected_layer["wind_speed_mps"], 3)
            weather["wind_direction"] = round(selected_layer["wind_direction_deg"], 1)
            weather["gust_speed"] = round(max(weather["gust_speed"], selected_layer["wind_speed_mps"] * 1.25), 3)
            weather["upper_air_density"] = calculate_air_density(
                selected_layer["pressure_hpa"],
                selected_layer["temperature_c"]
            )
            if upper_air.get("stale_cache"):
                source_suffixes.append("stale_upper_air_cache")

    if wind_profiler:
        wind_profiler_layer = interpolate_profile_layer(wind_profiler["layers"], request.mission_altitude)
        if wind_profiler_layer:
            weather["wind_speed_surface"] = weather.get("wind_speed_surface", weather["wind_speed"])
            weather["gust_speed_surface"] = weather.get("gust_speed_surface", weather["gust_speed"])
            weather["wind_direction_surface"] = weather.get("wind_direction_surface", weather.get("wind_direction", 0))
            weather["wind_speed"] = round(wind_profiler_layer["wind_speed_mps"], 3)
            weather["wind_direction"] = round(wind_profiler_layer["wind_direction_deg"], 1)
            weather["gust_speed"] = round(max(weather["gust_speed"], wind_profiler_layer["wind_speed_mps"] * 1.2), 3)
            if selected_layer:
                selected_layer["wind_speed_mps"] = wind_profiler_layer["wind_speed_mps"]
                selected_layer["wind_direction_deg"] = wind_profiler_layer["wind_direction_deg"]
            else:
                selected_layer = {
                    "height_m": wind_profiler_layer["height_m"],
                    "pressure_hpa": 1013.25,
                    "temperature_c": weather.get("temperature", 20.0),
                    "dew_point_c": weather.get("dew_point", 15.0),
                    "wind_direction_deg": wind_profiler_layer["wind_direction_deg"],
                    "wind_speed_mps": wind_profiler_layer["wind_speed_mps"],
                }
                weather["upper_air_density"] = calculate_air_density(
                    selected_layer["pressure_hpa"],
                    selected_layer["temperature_c"]
                )
            if wind_profiler.get("stale_cache"):
                source_suffixes.append("stale_wind_profiler_cache")

    weather = _attach_weather_provenance(weather, upper_air, wind_profiler)
    weather["source"] = _weather_source_text(weather, source_suffixes)
    profile_source = weather.get("profile_source", "surface_only")

    # 2. Drone Specs
    spec = DRONE_SPECS[request.drone_model]
    
    # 3. Urban Factors
    align_factor = {"일치": 1.3, "직각": 0.9, "불명": 1.1}.get(request.wind_alignment, 1.0)
    building_evidence = _build_building_evidence(request)
    building_source_chain = building_evidence["source_chain"]
    if not building_source_chain:
        building_source_chain = ["manual_input"]
    building_source = request.building_source or building_source_chain[0]
    building_profile_source = request.building_profile_source or "manual_input"
    building_confidence = float(building_evidence["confidence"])
    raw_road_evidence = await fetch_road_width_evidence(request.latitude, request.longitude)
    road_evidence = _normalize_road_evidence(raw_road_evidence)
    raw_canyon_evidence = await fetch_canyon_width_evidence(
        request.latitude,
        request.longitude,
        selection_id=request.selection_id,
        target_identifier=_canyon_target_identifier(building_selection),
        server_road=raw_road_evidence,
    )
    if request.selection_id is not None:
        raw_canyon_evidence = _bind_canyon_evidence_to_selection(
            raw_canyon_evidence,
            request.selection_id,
            road_evidence,
            building_selection,
        )
    canyon_evidence = _normalize_canyon_evidence(raw_canyon_evidence)
    weather_evidence = _build_weather_evidence(
        weather,
        context=WeatherEvidenceContext(
            latitude=request.latitude,
            longitude=request.longitude,
            selection_id=request.selection_id,
            selection_snapshot_id=(
                building_selection.get("selection_id")
                if isinstance(building_selection, dict)
                else None
            ),
            require_selection_binding=True,
        ),
        upper_air_available=bool(upper_air),
        wind_profiler_available=bool(wind_profiler),
    )
    input_quality = _build_input_quality(
        building_evidence,
        road_evidence,
        canyon_evidence,
        weather_evidence,
        selection_id=request.selection_id,
    )
    effective_street_width = float(canyon_evidence["facade_gap_m"] or 0.0)
    hw_ratio = request.building_height / effective_street_width if effective_street_width > 0 else None

    if input_quality["status"] == "hold":
        gates = [
            GateResult(
                gate="Authority",
                status=JudgmentLevel.HOLD,
                reason=" / ".join(input_quality["reasons"]) or "authoritative inputs unavailable",
            )
        ]
        profile_max_altitude = int(max(50, min(200, math.ceil(request.mission_altitude / 5) * 5)))
        profile_layers = build_profile_layers(
            weather,
            upper_air,
            wind_profiler,
            altitude_max_m=profile_max_altitude,
            step_m=5
        ) if weather_evidence.get("authoritative") and (upper_air or wind_profiler) else []
        urban_factors = {
            "H": request.building_height if building_evidence.get("official_available") else None,
            "W": canyon_evidence.get("facade_gap_m"),
            "H_W_ratio": round(hw_ratio, 2) if hw_ratio is not None else None,
            "official_road_right_of_way_width_m": road_evidence.get("official_road_right_of_way_width_m"),
            "Fcanyon": None,
            "Fcanyon_raw": None,
            "building_canyon_weight": None,
            "building_source": building_source,
            "building_profile_source": building_profile_source,
            "building_source_chain": building_source_chain,
            "building_confidence": round(building_confidence, 2),
            "road_width_source": road_evidence.get("source"),
            "canyon_width_source": canyon_evidence.get("source"),
            "alignment_factor": align_factor,
            "mission_altitude": request.mission_altitude,
        }
        weather_source_chain = weather.get("source_chain", [])
        evaluation_source_chain = _normalize_source_chain(weather_source_chain, building_source_chain, road_evidence.get("source_chain"), canyon_evidence.get("source_chain"))
        stale_cache = bool(
            weather.get("stale_cache")
            or (upper_air and upper_air.get("stale_cache"))
            or (wind_profiler and wind_profiler.get("stale_cache"))
        )
        return EvaluationResponse(
            timestamp=datetime.now().isoformat(),
            location={"lat": request.latitude, "lon": request.longitude},
            weather=_public_weather(weather),
            urban_factors=urban_factors,
            gates=gates,
            final_judgment=JudgmentLevel.HOLD,
            ews=None,
            drone_spec=spec,
            source="backend",
            profile_source=profile_source,
            source_chain=evaluation_source_chain,
            weather_source_chain=weather_source_chain,
            building_source=building_source,
            building_profile_source=building_profile_source,
            building_source_chain=building_source_chain,
            building_confidence=round(building_confidence, 2),
            stale_cache=stale_cache,
            upper_air_profile={
                "station_id": upper_air["station_id"],
                "station_name": upper_air["station_name"],
                "observed_at_utc": upper_air["observed_at_utc"],
                "layer_count": len(upper_air["layers"]),
                "stale_cache": upper_air.get("stale_cache", False)
            } if upper_air and "station_id" in upper_air else None,
            wind_profiler_profile={
                "station_id": wind_profiler["station_id"],
                "station_name": wind_profiler["station_name"],
                "observed_at_utc": wind_profiler["observed_at_utc"],
                "mode": wind_profiler["mode"],
                "layer_count": len(wind_profiler["layers"]),
                "stale_cache": wind_profiler.get("stale_cache", False)
            } if wind_profiler and "station_id" in wind_profiler else None,
            selected_layer={
                "height_m": round(selected_layer["height_m"], 1),
                "pressure_hpa": round(selected_layer["pressure_hpa"], 1),
                "temperature_c": round(selected_layer["temperature_c"], 1),
                "dew_point_c": round(selected_layer["dew_point_c"], 1),
                "wind_direction_deg": round(selected_layer["wind_direction_deg"], 1),
                "wind_speed_mps": round(selected_layer["wind_speed_mps"], 2),
                "density": weather.get("upper_air_density")
            } if selected_layer and profile_layers else None,
            profile_layers=profile_layers,
            building_evidence=building_evidence,
            road_evidence=road_evidence,
            canyon_evidence=canyon_evidence,
            weather_evidence=weather_evidence,
            input_quality=input_quality,
            official_available=False,
            selection_id=request.selection_id,
            correlation_id=None,
            building_selection=building_selection,
        )

    building_canyon_weight = _resolve_building_canyon_weight(
        building_confidence,
        building_source,
        building_source_chain,
    )
    fcanyon_raw = calculate_fcanyon(request.building_height, effective_street_width)
    fcanyon = 1 + (fcanyon_raw - 1) * building_canyon_weight
    ews = calculate_ews(weather["wind_speed"], fcanyon, align_factor)
    
    urban_factors = {
        "H": request.building_height, "W": effective_street_width,
        "H_W_ratio": round(hw_ratio, 2) if hw_ratio is not None else None,
        "official_road_right_of_way_width_m": road_evidence.get("official_road_right_of_way_width_m"),
        "Fcanyon": round(fcanyon, 2),
        "Fcanyon_raw": round(fcanyon_raw, 2),
        "building_canyon_weight": round(building_canyon_weight, 3),
        "building_source": building_source,
        "building_profile_source": building_profile_source,
        "building_source_chain": building_source_chain,
        "building_confidence": round(building_confidence, 2),
        "road_width_source": road_evidence.get("source"),
        "canyon_width_source": canyon_evidence.get("source"),
        "alignment_factor": align_factor,
        "mission_altitude": request.mission_altitude
    }
    weather_source_chain = weather.get("source_chain", [])
    evaluation_source_chain = _normalize_source_chain(weather_source_chain, building_source_chain, road_evidence.get("source_chain"), canyon_evidence.get("source_chain"))
    stale_cache = bool(
        weather.get("stale_cache")
        or (upper_air and upper_air.get("stale_cache"))
        or (wind_profiler and wind_profiler.get("stale_cache"))
    )
    
    # 4. Gate Judgments
    g0 = evaluate_gate0(request, weather)
    g1 = evaluate_gate1(request)
    g2 = evaluate_gate2(weather)
    g3 = evaluate_gate3(ews, spec)
    g4 = evaluate_gate4(weather["gust_speed"], spec)
    
    gates = [g0, g1, g2, g3, g4]
    
    # 5. Final
    final = JudgmentLevel.GO
    if any(g.status == JudgmentLevel.NO_GO for g in gates): final = JudgmentLevel.NO_GO
    elif any(g.status == JudgmentLevel.RESTRICT for g in gates): final = JudgmentLevel.RESTRICT
    profile_max_altitude = int(max(50, min(200, math.ceil(request.mission_altitude / 5) * 5)))
    profile_layers = build_profile_layers(
        weather,
        upper_air,
        wind_profiler,
        altitude_max_m=profile_max_altitude,
        step_m=5
    )
    
    correlation_id = secrets.token_urlsafe(18)
    building_evidence = bind_correlation(building_evidence, correlation_id)
    road_evidence = bind_correlation(road_evidence, correlation_id)
    canyon_evidence = bind_correlation(canyon_evidence, correlation_id)
    weather_evidence = bind_correlation(weather_evidence, correlation_id)
    building_selection = bind_correlation(building_selection, correlation_id)
    return EvaluationResponse(
        timestamp=datetime.now().isoformat(),
        location={"lat": request.latitude, "lon": request.longitude},
        weather=weather, urban_factors=urban_factors, gates=gates,
        final_judgment=final, ews=round(ews, 2), drone_spec=spec,
        source="backend",
        profile_source=profile_source,
        source_chain=evaluation_source_chain,
        weather_source_chain=weather_source_chain,
        building_source=building_source,
        building_profile_source=building_profile_source,
        building_source_chain=building_source_chain,
        building_confidence=round(building_confidence, 2),
        building_evidence=building_evidence,
        road_evidence=road_evidence,
        canyon_evidence=canyon_evidence,
        weather_evidence=weather_evidence,
        input_quality=input_quality,
        upper_air_profile={
            "station_id": upper_air["station_id"],
            "station_name": upper_air["station_name"],
            "observed_at_utc": upper_air["observed_at_utc"],
            "layer_count": len(upper_air["layers"]),
            "stale_cache": upper_air.get("stale_cache", False)
        } if upper_air and "station_id" in upper_air else None,
        wind_profiler_profile={
            "station_id": wind_profiler["station_id"],
            "station_name": wind_profiler["station_name"],
            "observed_at_utc": wind_profiler["observed_at_utc"],
            "mode": wind_profiler["mode"],
            "layer_count": len(wind_profiler["layers"]),
            "stale_cache": wind_profiler.get("stale_cache", False)
        } if wind_profiler and "station_id" in wind_profiler else None,
        selected_layer={
            "height_m": round(selected_layer["height_m"], 1),
            "pressure_hpa": round(selected_layer["pressure_hpa"], 1),
            "temperature_c": round(selected_layer["temperature_c"], 1),
            "dew_point_c": round(selected_layer["dew_point_c"], 1),
            "wind_direction_deg": round(selected_layer["wind_direction_deg"], 1),
            "wind_speed_mps": round(selected_layer["wind_speed_mps"], 2),
            "density": weather.get("upper_air_density")
        } if selected_layer else None,
        profile_layers=profile_layers,
        stale_cache=stale_cache,
        official_available=True,
        selection_id=request.selection_id,
        correlation_id=correlation_id,
        building_selection=building_selection,
    )


@app.post("/api/corridor-analysis")
async def analyze_corridor(request: CorridorAnalysisRequest):
    segment_count = max(2, min(request.segment_count, 20))
    total_distance = haversine_distance_m(request.point_a, request.point_b)
    midpoint = interpolate_route_point(request.point_a, request.point_b, 0.5)
    weather = await fetch_weather_safe(midpoint["lat"], midpoint["lon"])
    spec = resolve_drone_spec(request.drone_type)
    weather_source_chain = weather.get("source_chain", [])
    segments = []

    if weather.get("available") is False or weather.get("stale_cache"):
        reason = weather.get("reason") or "weather_unavailable"
        return {
            "distance_m": round(total_distance), "flight_time_min": round(total_distance / 600, 1),
            "overall_judgment": JudgmentLevel.HOLD.value, "official_available": False,
            "recommended_altitude": None, "alternative_route": None,
            "weather_source": weather.get("source"), "weather_source_chain": weather_source_chain,
            "building_source_chain": [], "reason": reason,
            "segments": [
                {"id": idx + 1, "status": JudgmentLevel.HOLD.value, "reason": reason,
                 "wind_speed": None, "ews": None, "building_height": None, "building_confidence": None,
                 "building_source": "unavailable", "weather_source_chain": weather_source_chain}
                for idx in range(segment_count)
            ],
        }

    for idx in range(segment_count):
        start_ratio = idx / segment_count
        end_ratio = (idx + 1) / segment_count
        mid_ratio = (start_ratio + end_ratio) / 2
        point = interpolate_route_point(request.point_a, request.point_b, mid_ratio)
        building = estimate_route_building_height(point["lat"], point["lon"], with_metadata=True)
        building_height = float(building["height_m"])
        street_width = 12.0 + abs(math.cos(point["lat"] * 29.0 + point["lon"] * 13.0)) * 14.0
        building_confidence = _clamp(building.get("confidence", 0.45))
        building_source = building.get("source", "building_height_heuristic")
        building_source_chain = _normalize_source_chain(building.get("source_chain") or [building_source])
        building_canyon_weight = _resolve_building_canyon_weight(
            building_confidence,
            building_source,
            building_source_chain,
        )
        fcanyon_raw = calculate_fcanyon(building_height, street_width)
        fcanyon_effective = 1 + (fcanyon_raw - 1) * building_canyon_weight
        ews = calculate_ews(weather["wind_speed"], fcanyon_effective, 1.1)
        wind_gate = evaluate_gate3(ews, spec)
        gust_gate = evaluate_gate4(weather["gust_speed"], spec)

        rain_blocked = weather.get("precipitation_prob", 0) >= 70 or weather.get("weather_code", 0) >= 51
        visibility = weather.get("visibility", 10)
        vis_status = (
            JudgmentLevel.GO if visibility >= 3
            else JudgmentLevel.NO_GO if visibility < 1
            else JudgmentLevel.RESTRICT
        )
        segment_status = worst_judgment([
            JudgmentLevel.NO_GO if rain_blocked else JudgmentLevel.GO,
            vis_status,
            wind_gate.status,
            gust_gate.status
        ])

        reasons = []
        if rain_blocked:
            reasons.append("강수 조건")
        if vis_status != JudgmentLevel.GO:
            reasons.append(f"시정 {visibility:.1f}km")
        if wind_gate.status != JudgmentLevel.GO:
            reasons.append(wind_gate.reason.replace("✅", "").replace("⚠️", "").replace("❌", "").strip())
        if gust_gate.status != JudgmentLevel.GO:
            reasons.append(gust_gate.reason.replace("✅", "").replace("⚠️", "").replace("❌", "").strip())

        segments.append({
            "id": idx + 1,
            "start_percent": round(start_ratio * 100, 1),
            "end_percent": round(end_ratio * 100, 1),
            "status": JudgmentLevel.HOLD.value,
            "simulation_status": segment_status.value,
            "wind_speed": round(weather["wind_speed"], 1),
            "ews": round(ews, 1),
            "building_height": round(building_height, 1),
            "building_floors": building.get("estimated_floors"),
            "building_confidence": round(building_confidence, 2),
            "building_source": building_source,
            "building_profile_source": building.get("profile_source"),
            "building_source_chain": building_source_chain,
            "building_canyon_weight": round(building_canyon_weight, 3),
            "fcanyon_raw": round(fcanyon_raw, 2),
            "fcanyon_effective": round(fcanyon_effective, 2),
            "street_width": round(street_width, 1),
            "weather_source": weather.get("source", "unknown"),
            "weather_source_chain": weather_source_chain,
            "weather_profile_source": weather.get("profile_source"),
            "reason": "building_height_heuristic",
            "simulation_reasons": reasons,
        })

    overall = worst_judgment([JudgmentLevel(segment["simulation_status"]) for segment in segments])
    building_source_chain = _normalize_source_chain(*(segment["building_source_chain"] for segment in segments))
    building_confidence = round(
        sum(float(segment.get("building_confidence", 0.0)) for segment in segments) / len(segments),
        2
    )

    return {
        "distance_m": round(total_distance),
        "flight_time_min": round(total_distance / 10 / 60, 1),
        "overall_judgment": JudgmentLevel.HOLD.value,
        "simulation_judgment": overall.value,
        "official_available": False,
        "reason": "building_height_heuristic",
        "segments": segments,
        "recommended_altitude": None,
        "alternative_route": None,
        "weather_source": weather.get("source", "unknown"),
        "weather_source_chain": weather_source_chain,
        "weather_profile_source": weather.get("profile_source"),
        "building_source": "building_height_heuristic",
        "building_source_chain": building_source_chain,
        "building_confidence": building_confidence,
        "source_chain": _normalize_source_chain(weather_source_chain, building_source_chain),
        "stale_cache": bool(weather.get("stale_cache")),
        "drone_spec": spec
    }


def _build_official_building_height_evidence(footprint: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    if not isinstance(footprint, dict):
        return None
    if not (
        footprint.get("official_footprint_available")
        and footprint.get("official_geometry_receipt")
        and footprint.get("official_selection_match")
    ):
        return None
    properties = footprint.get("properties") if isinstance(footprint.get("properties"), dict) else {}
    floor_count = _parse_loose_number(properties.get("gro_flo_co"))
    official_height = next(
        (
            _parse_loose_number(properties.get(key))
            for key in ("buld_hg", "bldg_hg", "building_height_m")
            if _parse_loose_number(properties.get(key)) is not None
        ),
        None,
    )
    source_chain = _normalize_source_chain(footprint.get("source_chain"), "official_building_height")
    building_name = footprint.get("display_name") or properties.get("buld_nm") or properties.get("buld_nm_dc")
    parsed_floors = int(round(floor_count)) if floor_count is not None and floor_count > 0 else None
    if official_height is not None and official_height > 0:
        sources = footprint.get("field_sources") or {}
        return {
            "available": True,
            "official_available": True,
            "estimated_height_m": round(official_height, 1),
            "estimated_floors": parsed_floors,
            "max_possible_height_m": round(official_height, 1),
            "zoning_type": properties.get("zoning_type"),
            "far_percent": _parse_loose_number(properties.get("far_percent")),
            "bcr_percent": _parse_loose_number(properties.get("bcr_percent")),
            "confidence": 0.99,
            "building_confidence": 0.99,
            "method": "official_building_height",
            "source": "official_building_height",
            "profile_source": "official_verified",
            "source_chain": source_chain,
            "source_status": "official_verified",
            "official_building_data": True,
            "official_footprint_available": True,
            "official_geometry_receipt": True,
            "official_selection_match": True,
            "display_name": building_name,
            "height_estimated_from_official_floors": False,
            "field_sources": {
                "estimated_height_m": sources.get("height_m") or {"source": "vworld_wfs", "status": "official_verified", "property_key": "buld_hg", "value": official_height},
                "estimated_floors": (sources.get("floor_count") or {"source": "vworld_wfs", "status": "official_verified", "property_key": "gro_flo_co", "value": parsed_floors}) if parsed_floors is not None else None,
            },
            "receipt": {
                "kind": "official_building_height",
                "geometry_receipt": True,
                "selection_match": True,
                "source_chain": source_chain,
            },
            "stale_cache": False,
        }
    if parsed_floors is None:
        return None
    derived_height = round(parsed_floors * 3.3, 1)
    derived_source_chain = _normalize_source_chain(footprint.get("source_chain"), "official_floor_count_derived")
    return {
        "available": True,
        "official_available": False,
        "estimated_height_m": derived_height,
        "estimated_floors": parsed_floors,
        "max_possible_height_m": derived_height,
        "zoning_type": properties.get("zoning_type"),
        "far_percent": _parse_loose_number(properties.get("far_percent")),
        "bcr_percent": _parse_loose_number(properties.get("bcr_percent")),
        "confidence": 0.86,
        "building_confidence": 0.86,
        "method": "official_floor_count_derived",
        "source": "official_floor_count_derived",
        "profile_source": "official_floor_count",
        "source_chain": derived_source_chain,
        "source_status": "estimated",
        "official_building_data": True,
        "official_footprint_available": True,
        "official_geometry_receipt": True,
        "official_selection_match": True,
        "display_name": building_name,
        "height_estimated_from_official_floors": True,
        "field_sources": {
            "estimated_height_m": {"source": "official_floor_count_derived", "status": "estimated", "property_key": "gro_flo_co", "value": derived_height},
            "estimated_floors": {"source": "vworld_wfs", "status": "official_verified", "property_key": "gro_flo_co", "value": parsed_floors},
        },
        "receipt": {
            "kind": "official_floor_count_derived",
            "geometry_receipt": True,
            "selection_match": True,
            "source_chain": derived_source_chain,
        },
        "stale_cache": False,
    }


# Building Height API
try:
    from building_height import predict_building_height

    async def _lookup_building_selection(
        lat: float,
        lon: float,
        selection_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        footprint = await lookup_building_footprint(lat, lon, official_only=selection_id is not None)
        enriched = await enrich_verified_footprint(footprint)
        if selection_id is None:
            return enriched
        enriched = await enrich_staging_registry(enriched, lat, lon, selection_id)
        result = dict(enriched)
        result["selection_id"] = selection_id
        result["building_selection"] = _build_building_selection(
            selection_id,
            result,
        ).model_dump()
        return result

    @app.get("/api/building-height")
    async def get_building_height(lat: float, lon: float, selection_id: Optional[SelectionId] = None):
        footprint = await _lookup_building_selection(lat, lon, selection_id)
        official_height = _build_official_building_height_evidence(footprint)
        selection = footprint.get("building_selection")
        if official_height and (
            selection_id is None
            or (isinstance(selection, dict) and selection.get("status") == "official_verified")
        ):
            payload = dict(official_height)
            if selection is not None:
                payload["building_selection"] = selection
                measured = map_height_receipt(footprint, lat, lon, selection_id)
                if measured and official_height.get("height_estimated_from_official_floors") is False:
                    payload["receipt"] = {**payload["receipt"], **measured}
            return _attach_api_contract(payload, selection_id)
        if selection_id is not None:
            return _attach_api_contract(
                {
                    "available": False,
                    "estimated_height_m": None,
                    "estimated_floors": None,
                    "far_percent": None,
                    "bcr_percent": None,
                    "reason": footprint.get("registry_reason") or footprint.get("reason") or "official_building_height_unavailable",
                    "source": "official_building_height_unavailable",
                    "source_chain": footprint.get("source_chain") or [],
                    "building_selection": selection,
                },
                selection_id,
                official_available=False,
                status="unavailable",
            )
        return _attach_api_contract(predict_building_height(lat, lon), selection_id)
except ImportError:
    pass

# Building Footprint API
try:
    from building_footprint import _point_in_polygon, cache_building_footprint, lookup_building_footprint, lookup_official_building_collection

    @app.get("/api/building-footprint")
    async def get_building_footprint(lat: float, lon: float, selection_id: Optional[SelectionId] = None):
        footprint = await _lookup_building_selection(lat, lon, selection_id)
        geometry = map_geometry_receipt(footprint, lat, lon, selection_id)
        if geometry:
            footprint = {**footprint, "geometry_receipt": geometry}
        return _attach_api_contract(footprint, selection_id)

    @app.post("/api/building-footprint/cache")
    async def seed_building_footprint(payload: FootprintCacheRequest):
        if _contains_credential_shaped_data(payload.properties):
            return _cache_write_rejection(400, "credential_shaped_data_rejected")
        cached = cache_building_footprint(
            payload.lat,
            payload.lon,
            payload.geometry,
            properties=payload.properties,
            source=payload.source,
        )
        source_chain = _normalize_source_chain("render_internal_cache", cached.get("source_chain"))
        return {
            "status": "accepted",
            "reason": "cache_write_recorded",
            "source_chain": source_chain,
            "official_available": bool(cached.get("official_footprint_available")),
            "audit_receipt": {
                "event": "building_footprint_cache_write",
                "outcome": "accepted",
                "receipt_id": secrets.token_hex(12),
                "geometry_points": len(payload.geometry),
            },
        }
except ImportError:
    pass

if __name__ == "__main__":
    import uvicorn
    uvicorn.run("main:app", host="0.0.0.0", port=8000, reload=True)
# Deployment Trigger
