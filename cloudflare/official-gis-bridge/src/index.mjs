import { measureFacadeGap } from "./geometry.mjs";

const MAP_WFS_ENDPOINT = "https://map.vworld.kr/js/wfs.do";
const API_WFS_ENDPOINT = "https://api.vworld.kr/req/wfs";
const BUILDING_LAYER = "lt_c_spbd";
const ROAD_LAYER = "lt_l_n3a0020000";
const RECEIPT_SOURCE = "official_gis_bridge_receipt";
const RECEIPT_PARTS = ["target_geometry", "opposing_geometry", "road_geometry", "road_crossing", "facade_gap"];
const SELECTION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TARGET_IDENTIFIER_KINDS = new Set(["native_feature_id", "bd_mgt_sn"]);
const SAFE_UPSTREAM_OUTCOMES = new Set([
  "key_unregistered",
  "domain_rejected",
  "key_expired",
  "service_exception",
  "upstream_maintenance",
  "upstream_timeout",
  "upstream_invalid_json",
  "upstream_request_failed",
]);

function json(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function authorizationMatches(value, token) {
  const expected = `Bearer ${token ?? ""}`;
  if (!token || !value || value.length !== expected.length) return false;
  let difference = 0;
  for (let index = 0; index < expected.length; index += 1) difference |= expected.charCodeAt(index) ^ value.charCodeAt(index);
  return difference === 0;
}

function bridgeAuthorizationMatches(value, env) {
  return authorizationMatches(value, env.OFFICIAL_GIS_BRIDGE_TOKEN)
    || authorizationMatches(value, env.UAV_API_INTERNAL_TOKEN);
}

function finiteCoordinate(value, minimum, maximum) {
  if (value === null || !value.trim()) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= minimum && parsed <= maximum ? parsed : null;
}

function validSelectionId(value) {
  return typeof value === "string" && SELECTION_ID_PATTERN.test(value);
}

function structuredServiceReason(payload) {
  if (!payload || typeof payload !== "object" || payload.type === "FeatureCollection") return null;
  const codes = [
    payload.code,
    payload.error?.code,
    payload.response?.error?.code,
    payload.response?.status,
  ].filter((value) => typeof value === "string").map((value) => value.trim().toUpperCase());
  if (codes.some((code) => code === "INVALID_KEY" || code === "UNREGISTERED_KEY")) return "key_unregistered";
  if (codes.includes("INVALID_DOMAIN")) return "domain_rejected";
  if (codes.some((code) => ["EXPIRE_KEY", "EXPIRED_KEY", "KEY_EXPIRED"].includes(code))) return "key_expired";
  return null;
}

function safeUpstreamOutcome(value) {
  if (SAFE_UPSTREAM_OUTCOMES.has(value) || /^upstream_status_\d{3}$/.test(value)) return value;
  return "upstream_request_failed";
}

function stableIdentifierValue(value) {
  const identifier = String(value ?? "").trim();
  return identifier && !/^vworld-building-\d+$/.test(identifier) && identifier !== "target-building" && identifier !== "official-building"
    ? identifier
    : null;
}

function requestedTargetIdentifier(url) {
  const kind = url.searchParams.get("target_identifier_kind");
  const value = stableIdentifierValue(url.searchParams.get("target_identifier_value"));
  return TARGET_IDENTIFIER_KINDS.has(kind) && value ? { kind, value } : null;
}

async function deterministicReceiptId(value) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes.slice(0, 16)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function canyonReceiptBundle(selectionId, target, opposing, road, measurement) {
  const receiptValues = {
    target_geometry: {
      identifier: {
        requested: target.targetIdentifier,
        native_feature_id: target.nativeFeatureId,
        bd_mgt_sn: target.bdMgtSn,
      },
      ring: target.ring,
    },
    opposing_geometry: {
      id: opposing.id,
      ring: opposing.ring,
    },
    road_geometry: road.paths[0],
    road_crossing: {
      normal_alignment: measurement.normalAlignment,
      opposing_point: measurement.opposingPoint,
      target_point: measurement.targetPoint,
    },
    facade_gap: measurement.facadeGapM,
  };
  const ids = await Promise.all(RECEIPT_PARTS.map((part) => deterministicReceiptId(
    `uav-canyon:${selectionId}:${RECEIPT_SOURCE}:${part}:${JSON.stringify(receiptValues[part])}`,
  )));
  return {
    receipt_ids: Object.fromEntries(RECEIPT_PARTS.map((part, index) => [part, ids[index]])),
    receipt_sources: Object.fromEntries(RECEIPT_PARTS.map((part) => [part, RECEIPT_SOURCE])),
  };
}

function lonLatToMercator(lon, lat) {
  const originShift = 20_037_508.34;
  const boundedLat = Math.max(-89.5, Math.min(89.5, lat));
  const x = lon * originShift / 180;
  const y = Math.log(Math.tan((90 + boundedLat) * Math.PI / 360)) / (Math.PI / 180) * originShift / 180;
  return [x, y];
}

function roadBbox(lat, lon, radiusM = 500) {
  const [x, y] = lonLatToMercator(lon, lat);
  return `${x - radiusM},${y - radiusM},${x + radiusM},${y + radiusM}`;
}

function wgs84Bbox(lat, lon, radiusM = 500) {
  const latitudeDelta = radiusM / 111_320;
  const longitudeDelta = radiusM / (111_320 * Math.max(Math.cos(lat * Math.PI / 180), 0.01));
  return `${lon - longitudeDelta},${lat - latitudeDelta},${lon + longitudeDelta},${lat + latitudeDelta}`;
}

function normalizePoint(point, coordinateReferenceSystem) {
  if (!Array.isArray(point) || point.length < 2) return null;
  const [x, y] = point.map(Number);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return coordinateReferenceSystem === "EPSG:4326" ? lonLatToMercator(x, y) : [x, y];
}

function normalizePath(path, coordinateReferenceSystem) {
  return (path ?? []).flatMap((point) => {
    const normalized = normalizePoint(point, coordinateReferenceSystem);
    return normalized ? [normalized] : [];
  });
}

function pointInRing(lon, lat, ring) {
  if (ring.length < 4) return false;
  let inside = false;
  for (let index = 0, previous = ring.length - 1; index < ring.length; previous = index, index += 1) {
    const [x, y] = ring[index];
    const [previousX, previousY] = ring[previous];
    if ((y > lat) !== (previousY > lat) && lon < (previousX - x) * (lat - y) / ((previousY - y) || 1e-12) + x) inside = !inside;
  }
  return inside;
}

function ringFromGeometry(geometry) {
  if (!geometry || typeof geometry !== "object") return null;
  if (geometry.type === "Polygon") return geometry.coordinates?.[0] ?? null;
  if (geometry.type === "MultiPolygon") return geometry.coordinates?.[0]?.[0] ?? null;
  return null;
}

function buildingName(properties = {}) {
  for (const key of ["buld_nm", "buld_nm_dc", "name", "name_ko", "bd_nm"]) {
    const value = String(properties[key] ?? "").trim();
    if (value) return value;
  }
  return null;
}

function nativeFeatureId(feature) {
  return stableIdentifierValue(feature.id);
}

function buildingManagementNumber(feature) {
  return stableIdentifierValue(feature.properties?.bd_mgt_sn);
}

function canyonReceiptTargetIdentifiers(target) {
  const nativeId = stableIdentifierValue(target?.nativeFeatureId ?? target?.native_feature_id);
  const bdMgtSn = stableIdentifierValue(target?.bdMgtSn ?? target?.bd_mgt_sn);
  return {
    ...(nativeId ? { target_native_feature_id: nativeId } : {}),
    ...(bdMgtSn ? { target_bd_mgt_sn: bdMgtSn } : {}),
  };
}

function extractBuildings(payload, coordinateReferenceSystem) {
  return (payload?.features ?? []).flatMap((feature) => {
    const ring = normalizePath(ringFromGeometry(feature.geometry), coordinateReferenceSystem);
    // Do not merge official identifier kinds. Task-7 native selection is the
    // WFS feature ID; bd_mgt_sn is a separate official building identifier.
    const nativeId = nativeFeatureId(feature);
    const bdMgtSn = buildingManagementNumber(feature);
    const stableId = nativeId ?? bdMgtSn;
    return Array.isArray(ring) && ring.length >= 4 && stableId ? [{
      id: stableId,
      stableId,
      nativeFeatureId: nativeId,
      bdMgtSn,
      name: buildingName(feature.properties),
      ring,
    }] : [];
  });
}

function linesFromGeometry(geometry, coordinateReferenceSystem) {
  if (!geometry || typeof geometry !== "object") return [];
  if (geometry.type === "LineString") return [normalizePath(geometry.coordinates, coordinateReferenceSystem)];
  if (geometry.type === "MultiLineString") return geometry.coordinates.map((path) => normalizePath(path, coordinateReferenceSystem));
  return [];
}

function parseWktLines(value, coordinateReferenceSystem) {
  const text = String(value ?? "").trim();
  if (!text) return [];
  const matches = text.match(/(?:LINESTRING|MULTILINESTRING)\s*\((.*)\)$/i);
  if (!matches) return [];
  const chunks = text.toUpperCase().startsWith("MULTILINESTRING") ? matches[1].split("),(") : [matches[1]];
  return chunks.map((chunk) => chunk.replaceAll("(", "").replaceAll(")", "").split(",").flatMap((pair) => {
    const [x, y] = pair.trim().split(/\s+/).map(Number);
    const normalized = normalizePoint([x, y], coordinateReferenceSystem);
    return normalized ? [normalized] : [];
  })).filter((line) => line.length >= 2);
}

function distanceToSegment([px, py], [ax, ay], [bx, by]) {
  const dx = bx - ax;
  const dy = by - ay;
  const ratio = dx === 0 && dy === 0 ? 0 : Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - (ax + ratio * dx), py - (ay + ratio * dy));
}

function roadDistance(point, paths) {
  const distances = paths.flatMap((path) => path.slice(1).map((end, index) => distanceToSegment(point, path[index], end)));
  return distances.length ? Math.min(...distances) : Number.POSITIVE_INFINITY;
}

function roadName(properties = {}) {
  for (const key of ["rdnm", "name", "road_name", "rd_nm", "rn"]) {
    const value = String(properties[key] ?? "").trim();
    if (value) return value;
  }
  return null;
}

function positiveNumber(value) {
  const parsed = Number(String(value ?? "").replaceAll(",", "").replace(/[mM]$/, ""));
  return Number.isFinite(parsed) && parsed > 0 ? Number(parsed.toFixed(1)) : null;
}

function selectRoad(payload, lat, lon, requestedRoadName, coordinateReferenceSystem) {
  const point = lonLatToMercator(lon, lat);
  const normalizedRequest = String(requestedRoadName ?? "").trim();
  const candidates = (payload?.features ?? []).flatMap((feature) => {
    const properties = feature.properties ?? {};
    const paths = linesFromGeometry(feature.geometry, coordinateReferenceSystem);
    const resolvedPaths = paths.length ? paths : parseWktLines(properties.ag_geom, coordinateReferenceSystem);
    if (!resolvedPaths.length) return [];
    const name = roadName(properties);
    return [{
      name,
      paths: resolvedPaths,
      rightOfWayWidthM: positiveNumber(properties.rvwd),
      matchesRequestedName: Boolean(normalizedRequest && name && (name === normalizedRequest || name.includes(normalizedRequest))),
      distanceM: roadDistance(point, resolvedPaths),
    }];
  });
  candidates.sort((first, second) => Number(second.matchesRequestedName) - Number(first.matchesRequestedName) || first.distanceM - second.distanceM);
  return candidates[0] ?? null;
}

function unavailable(reason, road = null, target = null, upstreamAttempts = [], selectionId = null) {
  const sourceChain = ["vworld_wfs", "official_canyon_width_unavailable"];
  const payload = {
    available: false,
    official_available: false,
    facade_gap_m: null,
    effective_canyon_width_m: null,
    official_road_right_of_way_width_m: road?.rightOfWayWidthM ?? null,
    road_name: road?.name ?? null,
    target_building: target,
    opposing_building: null,
    road_crossing_verified: false,
    normal_alignment: null,
    target_point: null,
    opposing_point: null,
    source: "official_canyon_width_unavailable",
    source_chain: sourceChain,
    reason,
    selection_id: selectionId,
    receipt: {
      kind: "official_canyon_width_unavailable",
      selection_id: selectionId,
      target_geometry_receipt: Boolean(target?.geometry_receipt),
      opposing_geometry_receipt: false,
      road_geometry_receipt: Boolean(road),
      road_crossing_verified: false,
      source_chain: sourceChain,
      ...canyonReceiptTargetIdentifiers(target),
    },
  };
  if (upstreamAttempts.length) payload.upstream_attempts = upstreamAttempts;
  return payload;
}

function parseJsonOrFixedJsonp(text, callbackName) {
  try {
    return JSON.parse(text);
  } catch {
    if (!callbackName) return null;
  }
  const escapedCallback = callbackName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = text.match(new RegExp(`^\\s*${escapedCallback}\\((\\{[\\s\\S]*\\}|\\[[\\s\\S]*\\])\\);?\\s*$`));
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

function isMaintenanceRedirect(response) {
  if (response.status < 300 || response.status >= 400) return false;
  try {
    const target = new URL(response.headers.get("location"));
    return target.origin === "https://www.vworld.kr" && target.pathname === "/notice/serviceNotice.html";
  } catch {
    return false;
  }
}

async function fetchJson(fetchImpl, url, referer, source, jsonpCallback, signal) {
  const headers = { accept: "application/json", "user-agent": "uav-official-gis-bridge/1.0" };
  if (referer) headers.referer = referer;
  const response = await fetchImpl(url, { headers, redirect: "manual", signal });
  if (isMaintenanceRedirect(response)) throw new Error(`${source}_upstream_maintenance`);
  const text = await response.text();
  const parsed = parseJsonOrFixedJsonp(text, jsonpCallback);
  const structuredReason = structuredServiceReason(parsed);
  if (response.ok && Array.isArray(parsed?.features) && !structuredReason) return parsed;
  if (parsed === null && /^\s*<(?:!doctype\s+html|html)\b/i.test(text)
      && text.includes("브이월드 서비스 중단안내") && text.includes("시스템 점검")) {
    throw new Error(`${source}_upstream_maintenance`);
  }
  const safeResponseReason = (() => {
    if (parsed !== null) return null;
    const value = text.slice(0, 4096).toUpperCase();
    if (value.includes("INVALID_KEY") || value.includes("등록되지 않은 인증키")) return "key_unregistered";
    if (value.includes("INVALID_DOMAIN") || value.includes("등록되지 않은 도메인")) return "domain_rejected";
    if (/<SERVICEEXCEPTION\b[^>]*\bCODE\s*=\s*["'](?:EXPIRE_KEY|EXPIRED_KEY|KEY_EXPIRED)["']/.test(value)
        || /인증키(?: 사용기간)?[이가] 만료되었습니다/.test(value)
        || (value.includes("EXPIRED") && value.includes("KEY"))) return "key_expired";
    if (value.includes("SERVICEEXCEPTION")) return "service_exception";
    return null;
  })();
  const responseReason = structuredReason ?? safeResponseReason;
  if (!response.ok) throw new Error(`${source}_${responseReason ?? `upstream_status_${response.status}`}`);
  if (responseReason) throw new Error(`${source}_${responseReason}`);
  throw new Error(`${source}_upstream_invalid_json`);
}

function wfsRequests({ typeName, maxFeatures, bbox, wgs84BboxValue, propertyName, env }) {
  const mapCommon = {
    SERVICE: "WFS", REQUEST: "GetFeature", VERSION: "1.1.0", TYPENAME: typeName,
    MAXFEATURES: maxFeatures, SRSNAME: "EPSG:3857", OUTPUT: "application/json", EXCEPTIONS: "text/xml", BBOX: bbox,
  };
  const apiCommon = {
    service: "WFS", request: "GetFeature", version: "1.1.0", typename: typeName,
    maxfeatures: maxFeatures, srsname: "EPSG:3857", output: "application/json", exceptions: "text/xml", bbox,
  };
  const apiStandardCommon = {
    key: env.VWORLD_DATA_API_KEY, SERVICE: "WFS", version: "1.1.0", request: "GetFeature", TYPENAME: typeName,
    maxfeatures: maxFeatures, SRSNAME: "EPSG:4326", OUTPUT: "text/javascript", EXCEPTIONS: "text/xml", BBOX: wgs84BboxValue,
    callback: "uavOfficialWfs",
  };
  if (propertyName) {
    mapCommon.PROPERTYNAME = propertyName;
    apiCommon.propertyname = propertyName;
    apiStandardCommon.PROPERTYNAME = propertyName;
  }
  const registeredDomain = (() => {
    try {
      return new URL(env.VWORLD_REFERER).host;
    } catch {
      return env.VWORLD_REFERER;
    }
  })();
  const mapUrl = new URL(MAP_WFS_ENDPOINT);
  mapUrl.search = new URLSearchParams({ ...mapCommon, APIKEY: env.VWORLD_DATA_API_KEY, DOMAIN: registeredDomain }).toString();
  const apiUrl = new URL(API_WFS_ENDPOINT);
  apiUrl.search = new URLSearchParams({ ...apiCommon, key: env.VWORLD_DATA_API_KEY }).toString();
  const apiStandardUrl = new URL(API_WFS_ENDPOINT);
  apiStandardUrl.search = new URLSearchParams(apiStandardCommon).toString();
  return [
    { url: mapUrl, sourceOrigin: "vworld_map_wfs", coordinateReferenceSystem: "EPSG:3857" },
    { url: apiUrl, sourceOrigin: "vworld_api_wfs", coordinateReferenceSystem: "EPSG:3857" },
    {
      url: apiStandardUrl,
      sourceOrigin: "vworld_api_wfs_4326",
      coordinateReferenceSystem: "EPSG:4326",
      jsonpCallback: "uavOfficialWfs",
    },
  ];
}

function buildingRequests(lat, lon, env) {
  return wfsRequests({
    typeName: env.VWORLD_WFS_TYPENAME || BUILDING_LAYER,
    maxFeatures: "100",
    bbox: roadBbox(lat, lon, 180),
    wgs84BboxValue: wgs84Bbox(lat, lon, 180),
    env,
  });
}

function roadRequests(lat, lon, env) {
  return wfsRequests({
    typeName: ROAD_LAYER,
    maxFeatures: "80",
    bbox: roadBbox(lat, lon),
    wgs84BboxValue: wgs84Bbox(lat, lon),
    propertyName: "rvwd,rdln,rdnm,ag_geom",
    env,
  });
}

async function fetchOfficialWfsJson(fetchImpl, requests, referer, source, deadline) {
  const upstreamAttempts = [];
  for (const request of requests) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(remaining, 2200));
    try {
      const requestReferer = request.sourceOrigin === "vworld_map_wfs" ? referer : null;
      return {
        payload: await fetchJson(fetchImpl, request.url, requestReferer, source, request.jsonpCallback, controller.signal),
        sourceOrigin: request.sourceOrigin,
        coordinateReferenceSystem: request.coordinateReferenceSystem,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : "upstream_request_failed";
      const rawOutcome = message.startsWith(`${source}_`) ? message.slice(source.length + 1) : "upstream_request_failed";
      const outcome = controller.signal.aborted ? "upstream_timeout" : safeUpstreamOutcome(rawOutcome);
      upstreamAttempts.push({ source_origin: request.sourceOrigin, outcome });
      if (outcome === "upstream_maintenance" || outcome === "key_expired" || Date.now() >= deadline) break;
    } finally {
      clearTimeout(timer);
    }
  }
  const finalOutcome = upstreamAttempts.at(-1)?.outcome ?? "upstream_timeout";
  const failure = new Error(`${source}_${finalOutcome}`);
  failure.upstreamAttempts = upstreamAttempts;
  throw failure;
}

async function canyonEvidence(lat, lon, roadNameValue, selectionId, targetIdentifier, env, fetchImpl, deadline) {
  if (!env.VWORLD_DATA_API_KEY || !env.VWORLD_REFERER) return unavailable("missing_vworld_data_api_key", null, null, [], selectionId);
  let buildingResult;
  let roadResult;
  try {
    buildingResult = await fetchOfficialWfsJson(fetchImpl, buildingRequests(lat, lon, env), env.VWORLD_REFERER, "building", deadline);
    roadResult = await fetchOfficialWfsJson(fetchImpl, roadRequests(lat, lon, env), env.VWORLD_REFERER, "road", deadline);
  } catch (error) {
    const upstreamAttempts = error instanceof Error && Array.isArray(error.upstreamAttempts) ? error.upstreamAttempts : [];
    return unavailable(error instanceof Error ? error.message : "upstream_request_failed", null, null, upstreamAttempts, selectionId);
  }
  const buildingPayload = buildingResult.payload;
  const roadPayload = roadResult.payload;
  const buildings = extractBuildings(buildingPayload, buildingResult.coordinateReferenceSystem);
  const clickPoint = lonLatToMercator(lon, lat);
  const targetMatches = buildings.filter((building) => pointInRing(clickPoint[0], clickPoint[1], building.ring));
  const target = targetMatches.length === 1 ? targetMatches[0] : null;
  const targetReceipt = target ? {
    id: target.id,
    name: target.name,
    geometry_receipt: true,
    selection_match: true,
    native_feature_id: target.nativeFeatureId,
    bd_mgt_sn: target.bdMgtSn,
  } : null;
  if (!target) return unavailable("target_official_building_not_selected", null, { id: "target-building", name: null, geometry_receipt: false, selection_match: false }, [], selectionId);
  const targetIdentifierValue = targetIdentifier.kind === "native_feature_id" ? target.nativeFeatureId : target.bdMgtSn;
  if (!targetIdentifierValue) return unavailable("canyon_target_identifier_missing", null, targetReceipt, [], selectionId);
  if (targetIdentifierValue !== targetIdentifier.value) return unavailable("canyon_target_identifier_mismatch", null, targetReceipt, [], selectionId);
  target.targetIdentifier = targetIdentifier;
  const road = selectRoad(roadPayload, lat, lon, roadNameValue, roadResult.coordinateReferenceSystem);
  if (!road) return unavailable("official_road_geometry_not_matched", null, targetReceipt, [], selectionId);
  const measurement = measureFacadeGap({ targetRing: target.ring, roadPath: road.paths[0], buildings: buildings.filter((building) => building !== target) });
  if (!measurement.available) return unavailable(measurement.reason, road, targetReceipt, [], selectionId);
  const sourceChain = ["vworld_wfs", buildingResult.sourceOrigin, roadResult.sourceOrigin, "official_building_collection", "official_road_right_of_way", ROAD_LAYER, "official_canyon_width", RECEIPT_SOURCE];
  const opposing = buildings.find((building) => building.id === measurement.opposingBuildingId);
  if (!opposing) return unavailable("opposing_official_building_not_matched", road, targetReceipt, [], selectionId);
  const receiptBundle = await canyonReceiptBundle(selectionId, target, opposing, road, measurement);
  return {
    available: true,
    official_available: true,
    facade_gap_m: measurement.facadeGapM,
    effective_canyon_width_m: measurement.facadeGapM,
    official_road_right_of_way_width_m: road.rightOfWayWidthM,
    road_name: road.name,
    target_building: targetReceipt,
    opposing_building: { id: measurement.opposingBuildingId, name: measurement.opposingBuildingName, geometry_receipt: true },
    road_crossing_verified: true,
    normal_alignment: measurement.normalAlignment,
    target_point: measurement.targetPoint,
    opposing_point: measurement.opposingPoint,
    source: RECEIPT_SOURCE,
    source_chain: sourceChain,
    reason: null,
    selection_id: selectionId,
    receipt: {
      kind: "official_canyon_width",
      selection_id: selectionId,
      ...canyonReceiptTargetIdentifiers(target),
      target_geometry_receipt: true,
      opposing_geometry_receipt: true,
      road_geometry_receipt: true,
      road_crossing_verified: true,
      source_chain: sourceChain,
      ...receiptBundle,
    },
  };
}

// Keep both geometry lookups inside the backend's six-second bridge timeout.
export function createWorker({ fetchImpl = fetch, budgetMs = 4800 } = {}) {
  return {
    async fetch(request, env) {
      const url = new URL(request.url);
      if (request.method !== "GET") return json({ error: "method_not_allowed" }, 405);
      if (url.pathname === "/health") return json({ status: "ok", service: "official-gis-bridge" });
      if (url.pathname !== "/api/canyon-width") return json({ error: "not_found" }, 404);
      const requestedSelectionId = url.searchParams.get("selection_id");
      if (!bridgeAuthorizationMatches(request.headers.get("authorization"), env)) {
        return json(
          unavailable(
            "official_gis_bridge_authorization_required",
            null,
            null,
            [],
            validSelectionId(requestedSelectionId) ? requestedSelectionId : null,
          ),
          401,
        );
      }
      const lat = finiteCoordinate(url.searchParams.get("lat"), -90, 90);
      const lon = finiteCoordinate(url.searchParams.get("lon"), -180, 180);
      if (lat === null || lon === null) return json({ error: "valid_lat_and_lon_are_required" }, 400);
      const selectionId = requestedSelectionId;
      if (!validSelectionId(selectionId)) return json(unavailable("invalid_selection_id"), 400);
      const targetIdentifier = requestedTargetIdentifier(url);
      if (!targetIdentifier) return json(unavailable("invalid_target_identifier", null, null, [], selectionId), 400);
      return json(await canyonEvidence(lat, lon, url.searchParams.get("road_name"), selectionId, targetIdentifier, env, fetchImpl, Date.now() + budgetMs));
    },
  };
}

export default createWorker({});
