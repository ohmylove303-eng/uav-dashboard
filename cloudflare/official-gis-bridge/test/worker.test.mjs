import assert from "node:assert/strict";
import test from "node:test";

import { createWorker } from "../src/index.mjs";

const selectionId = "9d88e3aa-17c7-4b75-b7a0-a6db69498ca4";
const bridgeUrl = `https://bridge.example/api/canyon-width?lat=0&lon=-0.00006&selection_id=${selectionId}&target_identifier_kind=native_feature_id&target_identifier_value=lt_c_spbd.7`;
const buildingManagementNumber = "1114010300100310000019224";
const buildingManagementBridgeUrl = `https://bridge.example/api/canyon-width?lat=0&lon=-0.00006&selection_id=${selectionId}&target_identifier_kind=bd_mgt_sn&target_identifier_value=${buildingManagementNumber}`;

const buildingFeatures = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      id: "lt_c_spbd.7",
      properties: { bd_mgt_sn: buildingManagementNumber, buld_nm: "Target Building" },
      geometry: {
        type: "Polygon",
        coordinates: [[[-8, -4], [-4, -4], [-4, 4], [-8, 4], [-8, -4]]],
      },
    },
    {
      type: "Feature",
      id: "opposing-building",
      properties: { buld_nm: "Opposing Building" },
      geometry: {
        type: "Polygon",
        coordinates: [[[4, -4], [8, -4], [8, 4], [4, 4], [4, -4]]],
      },
    },
  ],
};

const roadFeatures = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      properties: { rvwd: "49.7", rdnm: "테스트로" },
      geometry: { type: "LineString", coordinates: [[0, -100], [0, 100]] },
    },
  ],
};

const buildingFeaturesWgs84 = {
  type: "FeatureCollection",
  features: [
    {
      type: "Feature",
      id: "lt_c_spbd.7",
      properties: { bd_mgt_sn: buildingManagementNumber, buld_nm: "Target Building" },
      geometry: {
        type: "Polygon",
        coordinates: [[[-0.00008, -0.00004], [-0.00004, -0.00004], [-0.00004, 0.00004], [-0.00008, 0.00004], [-0.00008, -0.00004]]],
      },
    },
    {
      type: "Feature",
      id: "opposing-building",
      properties: { buld_nm: "Opposing Building" },
      geometry: {
        type: "Polygon",
        coordinates: [[[0.00004, -0.00004], [0.00008, -0.00004], [0.00008, 0.00004], [0.00004, 0.00004], [0.00004, -0.00004]]],
      },
    },
  ],
};

function makeWorker(buildings = buildingFeatures) {
  return createWorker({
    fetchImpl: async (url) => new Response(
      String(url).includes("TYPENAME=lt_l_n3a0020000") ? JSON.stringify(roadFeatures) : JSON.stringify(buildings),
      { status: 200, headers: { "content-type": "application/json" } },
    ),
  });
}

test("prefers the Map WFS building collection in EPSG:3857", async () => {
  const urls = [];
  const worker = createWorker({
    fetchImpl: async (url) => {
      urls.push(new URL(url));
      return new Response(
        String(url).includes("TYPENAME=lt_l_n3a0020000") ? JSON.stringify(roadFeatures) : JSON.stringify(buildingFeatures),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });

  await worker.fetch(
    new Request(bridgeUrl, {
      headers: { authorization: "Bearer server-only-token" },
    }),
    env,
  );

  const buildingUrl = urls.find((url) => url.searchParams.get("TYPENAME") === "lt_c_spbd");
  assert.equal(buildingUrl?.hostname, "map.vworld.kr");
  assert.equal(buildingUrl?.pathname, "/js/wfs.do");
  assert.equal(buildingUrl?.searchParams.get("SRSNAME"), "EPSG:3857");
  assert.equal(buildingUrl?.searchParams.get("APIKEY"), "vworld-server-only-key");
  assert.equal(buildingUrl?.searchParams.get("DOMAIN"), "uav-dashboard.onrender.com");
});

test("falls back to API WFS without domain when the Map WFS building request fails", async () => {
  const urls = [];
  const worker = createWorker({
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      urls.push(parsed);
      if (parsed.hostname === "map.vworld.kr" && parsed.searchParams.get("TYPENAME") === "lt_c_spbd") {
        return new Response("upstream unavailable", { status: 502 });
      }
      return new Response(
        parsed.searchParams.get("TYPENAME") === "lt_l_n3a0020000" ? JSON.stringify(roadFeatures) : JSON.stringify(buildingFeatures),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });

  const response = await worker.fetch(
    new Request(bridgeUrl, {
      headers: { authorization: "Bearer server-only-token" },
    }),
    env,
  );

  const payload = await response.json();
  const apiBuildingUrl = urls.find((url) => url.hostname === "api.vworld.kr" && url.searchParams.get("typename") === "lt_c_spbd");
  assert.equal(payload.available, true);
  assert.equal(apiBuildingUrl?.searchParams.get("key"), "vworld-server-only-key");
  assert.equal(apiBuildingUrl?.searchParams.has("DOMAIN"), false);
  assert.equal(apiBuildingUrl?.searchParams.get("service"), "WFS");
  assert.equal(apiBuildingUrl?.searchParams.get("request"), "GetFeature");
  assert.equal(apiBuildingUrl?.searchParams.get("srsname"), "EPSG:3857");
});

test("uses the documented EPSG:4326 API WFS request after both EPSG:3857 requests fail", async () => {
  const urls = [];
  const worker = createWorker({
    fetchImpl: async (url) => {
      const parsed = new URL(url);
      urls.push(parsed);
      const isBuilding = (parsed.searchParams.get("TYPENAME") ?? parsed.searchParams.get("typename")) === "lt_c_spbd";
      const isCanonicalWgs84 = parsed.hostname === "api.vworld.kr"
        && parsed.searchParams.get("TYPENAME") === "lt_c_spbd"
        && parsed.searchParams.get("SRSNAME") === "EPSG:4326";
      if (isBuilding && !isCanonicalWgs84) return new Response("upstream unavailable", { status: 502 });
      return new Response(
        isCanonicalWgs84 ? `uavOfficialWfs(${JSON.stringify(buildingFeaturesWgs84)})` : JSON.stringify(roadFeatures),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });

  const response = await worker.fetch(
    new Request(bridgeUrl, { headers: { authorization: "Bearer server-only-token" } }),
    env,
  );
  const payload = await response.json();
  const canonicalUrl = urls.find((url) => url.hostname === "api.vworld.kr"
    && url.searchParams.get("TYPENAME") === "lt_c_spbd"
    && url.searchParams.get("SRSNAME") === "EPSG:4326");

  assert.equal(payload.available, true);
  assert.equal(payload.facade_gap_m, 8.9);
  assert.equal(canonicalUrl?.searchParams.get("SERVICE"), "WFS");
  assert.equal(canonicalUrl?.searchParams.get("request"), "GetFeature");
  assert.equal(canonicalUrl?.searchParams.get("OUTPUT"), "text/javascript");
  assert.equal(canonicalUrl?.searchParams.get("key"), "vworld-server-only-key");
  assert.equal(canonicalUrl?.searchParams.get("callback"), "uavOfficialWfs");
  assert.match(canonicalUrl?.searchParams.get("BBOX") ?? "", /^-0\.001/);
});

test("does not send a browser referer to the API WFS fallback", async () => {
  const requests = [];
  const worker = createWorker({
    fetchImpl: async (url, options) => {
      const parsed = new URL(url);
      requests.push({ parsed, referer: options?.headers?.referer ?? null });
      if (parsed.hostname === "map.vworld.kr" && parsed.searchParams.get("TYPENAME") === "lt_c_spbd") {
        return new Response("upstream unavailable", { status: 502 });
      }
      return new Response(
        parsed.searchParams.get("TYPENAME") === "lt_l_n3a0020000" ? JSON.stringify(roadFeatures) : JSON.stringify(buildingFeatures),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });

  await worker.fetch(
    new Request(bridgeUrl, {
      headers: { authorization: "Bearer server-only-token" },
    }),
    env,
  );

  const apiBuildingRequest = requests.find((request) => request.parsed.hostname === "api.vworld.kr" && request.parsed.searchParams.get("typename") === "lt_c_spbd");
  assert.equal(apiBuildingRequest?.referer, null);
});

const env = {
  OFFICIAL_GIS_BRIDGE_TOKEN: "server-only-token",
  VWORLD_DATA_API_KEY: "vworld-server-only-key",
  VWORLD_REFERER: "https://uav-dashboard.onrender.com",
  VWORLD_WFS_TYPENAME: "lt_c_spbd",
};

test("requires the server-only Render authorization token", async () => {
  const response = await makeWorker().fetch(new Request(bridgeUrl), env);
  const payload = await response.json();

  assert.equal(response.status, 401);
  assert.equal(payload.available, false);
  assert.equal(payload.official_available, false);
  assert.equal(payload.facade_gap_m, null);
  assert.equal(payload.effective_canyon_width_m, null);
  assert.equal(payload.reason, "official_gis_bridge_authorization_required");
  assert.equal(payload.selection_id, selectionId);
  assert.equal(payload.receipt.selection_id, selectionId);
});

test("accepts the separate Cloudflare-internal token without changing the external token", async () => {
  const internalEnv = {
    ...env,
    UAV_API_INTERNAL_TOKEN: "cloudflare-internal-token",
  };
  const response = await makeWorker().fetch(
    new Request(bridgeUrl, {
      headers: { authorization: "Bearer cloudflare-internal-token" },
    }),
    internalEnv,
  );
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(payload.available, true);
  assert.equal(payload.official_available, true);
  assert.equal(payload.source, "official_gis_bridge_receipt");
});

test("requires a valid selection UUID before querying official geometry", async () => {
  let upstreamCalls = 0;
  const worker = createWorker({
    fetchImpl: async () => {
      upstreamCalls += 1;
      return new Response("unexpected", { status: 500 });
    },
  });
  const response = await worker.fetch(
    new Request("https://bridge.example/api/canyon-width?lat=0&lon=-0.00006", {
      headers: { authorization: "Bearer server-only-token" },
    }),
    env,
  );
  const payload = await response.json();

  assert.equal(response.status, 400);
  assert.equal(payload.available, false);
  assert.equal(payload.reason, "invalid_selection_id");
  assert.equal(payload.facade_gap_m, null);
  assert.equal(upstreamCalls, 0);
});

test("requires the Task-7 stable target identifier before querying official geometry", async () => {
  let upstreamCalls = 0;
  const worker = createWorker({
    fetchImpl: async () => {
      upstreamCalls += 1;
      return new Response("unexpected", { status: 500 });
    },
  });
  const response = await worker.fetch(
    new Request(`https://bridge.example/api/canyon-width?lat=0&lon=-0.00006&selection_id=${selectionId}`, {
      headers: { authorization: "Bearer server-only-token" },
    }),
    env,
  );
  const payload = await response.json();

  assert.equal(response.status, 400);
  assert.equal(payload.available, false);
  assert.equal(payload.reason, "invalid_target_identifier");
  assert.equal(payload.facade_gap_m, null);
  assert.equal(upstreamCalls, 0);
});

test("returns a verified facade gap instead of promoting official road right-of-way as a canyon width", async () => {
  const response = await makeWorker().fetch(
    new Request(bridgeUrl, {
      headers: { authorization: "Bearer server-only-token" },
    }),
    env,
  );
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(payload.available, true);
  assert.equal(payload.official_available, true);
  assert.equal(payload.source, "official_gis_bridge_receipt");
  assert.equal(payload.selection_id, selectionId);
  assert.notEqual(payload.facade_gap_m, 49.7);
  assert.equal(payload.official_road_right_of_way_width_m, 49.7);
  assert.equal(payload.receipt.road_crossing_verified, true);
  assert.equal(payload.receipt.selection_id, selectionId);
  assert.equal(payload.target_building.native_feature_id, "lt_c_spbd.7");
  assert.equal(payload.target_building.bd_mgt_sn, buildingManagementNumber);
  assert.equal(payload.receipt.target_native_feature_id, "lt_c_spbd.7");
  assert.equal(payload.receipt.target_bd_mgt_sn, buildingManagementNumber);
  assert.deepEqual(new Set(Object.values(payload.receipt.receipt_sources)), new Set(["official_gis_bridge_receipt"]));
  assert.deepEqual(Object.keys(payload.receipt.receipt_ids).sort(), [
    "facade_gap",
    "opposing_geometry",
    "road_crossing",
    "road_geometry",
    "target_geometry",
  ]);
  for (const receiptId of Object.values(payload.receipt.receipt_ids)) {
    assert.match(receiptId, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  }
  assert.equal(payload.target_building.id, "lt_c_spbd.7");
  assert.equal(payload.opposing_building.id, "opposing-building");
});

test("accepts a Task-7 building management selection without relabeling the native feature ID", async () => {
  const response = await makeWorker().fetch(
    new Request(buildingManagementBridgeUrl, {
      headers: { authorization: "Bearer server-only-token" },
    }),
    env,
  );
  const payload = await response.json();

  assert.equal(payload.available, true);
  assert.equal(payload.target_building.native_feature_id, "lt_c_spbd.7");
  assert.equal(payload.target_building.bd_mgt_sn, buildingManagementNumber);
  assert.equal(payload.receipt.target_native_feature_id, "lt_c_spbd.7");
  assert.equal(payload.receipt.target_bd_mgt_sn, buildingManagementNumber);
});

test("rejects a native request that only equals the building management number", async () => {
  const crossKindUrl = bridgeUrl.replace("target_identifier_value=lt_c_spbd.7", `target_identifier_value=${buildingManagementNumber}`);
  const response = await makeWorker().fetch(
    new Request(crossKindUrl, {
      headers: { authorization: "Bearer server-only-token" },
    }),
    env,
  );
  const payload = await response.json();

  assert.equal(payload.available, false);
  assert.equal(payload.reason, "canyon_target_identifier_mismatch");
  assert.equal(payload.facade_gap_m, null);
  assert.equal(payload.selection_id, selectionId);
});

test("reports a missing native feature ID without falling back to the building management number", async () => {
  const missingNative = structuredClone(buildingFeatures);
  delete missingNative.features[0].id;
  const response = await makeWorker(missingNative).fetch(
    new Request(bridgeUrl, {
      headers: { authorization: "Bearer server-only-token" },
    }),
    env,
  );
  const payload = await response.json();

  assert.equal(payload.available, false);
  assert.equal(payload.reason, "canyon_target_identifier_missing");
  assert.equal(payload.facade_gap_m, null);
  assert.equal(payload.selection_id, selectionId);
});

test("keeps dual-identifier canyon receipts stable when official feature order reverses", async () => {
  const reversed = structuredClone(buildingFeatures);
  reversed.features.reverse();
  const forwardResponse = await makeWorker().fetch(
    new Request(bridgeUrl, { headers: { authorization: "Bearer server-only-token" } }),
    env,
  );
  const reversedResponse = await makeWorker(reversed).fetch(
    new Request(bridgeUrl, { headers: { authorization: "Bearer server-only-token" } }),
    env,
  );
  const forward = await forwardResponse.json();
  const backward = await reversedResponse.json();

  assert.equal(forward.available, true);
  assert.equal(backward.available, true);
  assert.equal(forward.target_building.native_feature_id, backward.target_building.native_feature_id);
  assert.equal(forward.target_building.bd_mgt_sn, backward.target_building.bd_mgt_sn);
  assert.equal(forward.opposing_building.id, backward.opposing_building.id);
  assert.deepEqual(forward.receipt.receipt_ids, backward.receipt.receipt_ids);
});

test("identifies the official upstream that is unavailable without fabricating canyon evidence", async () => {
  const worker = createWorker({
    fetchImpl: async (url) => {
      const typeName = new URL(url).searchParams.get("TYPENAME") ?? new URL(url).searchParams.get("typename");
      return new Response("unavailable", { status: typeName === "lt_c_spbd" ? 502 : 200 });
    },
  });
  const response = await worker.fetch(
    new Request(bridgeUrl, {
      headers: { authorization: "Bearer server-only-token" },
    }),
    env,
  );
  const payload = await response.json();

  assert.equal(response.status, 200);
  assert.equal(payload.available, false);
  assert.equal(payload.source, "official_canyon_width_unavailable");
  assert.equal(payload.reason, "building_upstream_status_502");
  assert.deepEqual(payload.upstream_attempts, [
    { source_origin: "vworld_map_wfs", outcome: "upstream_status_502" },
    { source_origin: "vworld_api_wfs", outcome: "upstream_status_502" },
    { source_origin: "vworld_api_wfs_4326", outcome: "upstream_status_502" },
  ]);
});

test("classifies a VWorld invalid-key service exception without exposing its response", async () => {
  const invalidKeyBody = `<?xml version="1.0"?><ServiceExceptionReport><ServiceException code="INVALID_KEY">등록되지 않은 인증키입니다.</ServiceException></ServiceExceptionReport>`;
  const worker = createWorker({
    fetchImpl: async () => new Response(invalidKeyBody, {
      status: 200,
      headers: { "content-type": "application/xml" },
    }),
  });

  const response = await worker.fetch(
    new Request(bridgeUrl, {
      headers: { authorization: "Bearer server-only-token" },
    }),
    env,
  );
  const payload = await response.json();

  assert.equal(payload.available, false);
  assert.equal(payload.reason, "building_key_unregistered");
  assert.deepEqual(payload.upstream_attempts, [
    { source_origin: "vworld_map_wfs", outcome: "key_unregistered" },
    { source_origin: "vworld_api_wfs", outcome: "key_unregistered" },
    { source_origin: "vworld_api_wfs_4326", outcome: "key_unregistered" },
  ]);
  assert.equal(JSON.stringify(payload).includes("등록되지 않은 인증키"), false);
});

test("does not classify marker text inside valid GeoJSON as an authentication failure", async () => {
  const validGeoJson = structuredClone(buildingFeatures);
  validGeoJson.features[0].properties.buld_nm = "INVALID_KEY PLAZA";
  const worker = createWorker({
    fetchImpl: async () => Response.json(validGeoJson),
  });

  const response = await worker.fetch(
    new Request(bridgeUrl, {
      headers: { authorization: "Bearer server-only-token" },
    }),
    env,
  );
  const payload = await response.json();

  assert.notEqual(payload.reason, "building_key_unregistered");
  assert.equal(
    (payload.upstream_attempts ?? []).some(({ outcome }) => outcome === "key_unregistered"),
    false,
  );
});

test("classifies a structured VWorld JSON key error without exposing its message", async () => {
  const worker = createWorker({
    fetchImpl: async () => Response.json({
      error: { code: "INVALID_KEY", message: "secret upstream detail" },
    }),
  });

  const response = await worker.fetch(
    new Request(bridgeUrl, {
      headers: { authorization: "Bearer server-only-token" },
    }),
    env,
  );
  const payload = await response.json();

  assert.equal(payload.available, false);
  assert.equal(payload.reason, "building_key_unregistered");
  assert.equal(JSON.stringify(payload).includes("secret upstream detail"), false);
});

test("does not substring-match an unrelated structured VWorld error code", async () => {
  const worker = createWorker({
    fetchImpl: async () => Response.json({ error: { code: "NOT_INVALID_KEY" } }),
  });

  const response = await worker.fetch(
    new Request(bridgeUrl, {
      headers: { authorization: "Bearer server-only-token" },
    }),
    env,
  );
  const payload = await response.json();

  assert.notEqual(payload.reason, "building_key_unregistered");
});

test("redacts arbitrary transport exception messages", async () => {
  const worker = createWorker({
    fetchImpl: async () => {
      throw new Error("building_secret-token-must-not-escape");
    },
  });

  const response = await worker.fetch(
    new Request(bridgeUrl, {
      headers: { authorization: "Bearer server-only-token" },
    }),
    env,
  );
  const payload = await response.json();
  const serialized = JSON.stringify(payload);

  assert.equal(payload.available, false);
  assert.equal(serialized.includes("secret-token-must-not-escape"), false);
  assert.equal(
    payload.upstream_attempts.every(({ outcome }) => outcome === "upstream_request_failed"),
    true,
  );
});

function runWfsProbe(fetchImpl, options = {}) {
  return createWorker({ fetchImpl, ...options }).fetch(
    new Request(bridgeUrl, { headers: { authorization: "Bearer server-only-token" } }),
    env,
  ).then((response) => response.json());
}

test("recognizes VWorld key expiration on both WFS hosts without retrying or echoing details", async () => {
  for (const body of [
    '<ServiceExceptionReport><ServiceException code="EXPIRE_KEY">secret</ServiceException></ServiceExceptionReport>',
    "<html><script>alert('인증키 사용기간이 만료되었습니다. secret');</script></html>",
    JSON.stringify({ response: { error: { code: "EXPIRE_KEY", text: "secret" } } }),
  ]) {
    let calls = 0;
    const result = await runWfsProbe(async () => {
      calls++;
      return new Response(body);
    });
    assert.equal(result.reason, "building_key_expired");
    assert.equal(result.facade_gap_m, null);
    assert.equal(result.official_available, false);
    assert.equal(calls, 1);
    assert.equal(JSON.stringify(result).includes("secret"), false);
  }
});

test("stops at a VWorld maintenance redirect or notice without following or leaking it", async () => {
  for (const notice of [
    () => Response.redirect("https://www.vworld.kr/notice/serviceNotice.html?key=do-not-return", 302),
    () => new Response("<html><h1>브이월드 서비스 중단안내</h1>시스템 점검 do-not-return</html>"),
  ]) {
    let count = 0;
    let redirect;
    const result = await runWfsProbe(async (_url, options) => {
      count++;
      redirect = options.redirect;
      return notice();
    });
    assert.equal(result.reason, "building_upstream_maintenance");
    assert.equal(redirect, "manual");
    assert.equal(count, 1);
    assert.equal(result.official_available, false);
    assert.equal(result.facade_gap_m, null);
    assert.equal(result.receipt.selection_id, selectionId);
    assert.deepEqual(result.upstream_attempts, [{ source_origin: "vworld_map_wfs", outcome: "upstream_maintenance" }]);
    assert.equal(JSON.stringify(result).includes("do-not-return"), false);
  }
});

test("does not treat unrelated redirects, HTML or a building name as a maintenance notice", async () => {
  for (const notice of [
    () => Response.redirect("https://other.example/notice/serviceNotice.html", 302),
    () => new Response("<html>점검</html>"),
  ]) {
    const result = await runWfsProbe(async () => notice());
    assert.equal(result.upstream_attempts.length, 3);
    assert.ok(!result.reason.includes("maintenance"));
  }
  const named = structuredClone(buildingFeatures);
  named.features[0].properties.buld_nm = "브이월드 서비스 중단안내 시스템 점검";
  const result = await runWfsProbe(async (url) => Response.json(
    url.searchParams.get("TYPENAME") === "lt_c_spbd" ? named : roadFeatures,
  ));
  assert.equal(result.available, true);
});

test("distinguishes a road outage and does not retry a provider-wide notice", async () => {
  let calls = 0;
  const result = await runWfsProbe(async () => ++calls === 1
    ? Response.json(buildingFeatures)
    : Response.redirect("https://www.vworld.kr/notice/serviceNotice.html", 302));
  assert.equal(calls, 2);
  assert.equal(result.reason, "road_upstream_maintenance");
  assert.equal(result.effective_canyon_width_m, null);
});

test("aborts stalled requests within a shared budget and keeps timeout diagnostics safe", async () => {
  let aborts = 0;
  const result = await runWfsProbe((_url, { signal }) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(new Response("late response", { status: 504 })), 200);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      aborts++;
      reject(new Error("timeout?key=do-not-return"));
    });
  }), { budgetMs: 40 });
  assert.ok(aborts > 0);
  assert.equal(result.reason, "building_upstream_timeout");
  assert.ok(result.upstream_attempts.every(({ outcome }) => outcome === "upstream_timeout"));
  assert.equal(JSON.stringify(result).includes("do-not-return"), false);
});

test("unrecognized 200 JSON falls through to the next WFS request instead of looking like an empty map", async () => {
  let count = 0;
  const result = await runWfsProbe(async () => {
    count++;
    if (count === 1) return Response.json({ error: { message: "undocumented failure" } });
    return Response.json(count === 2 ? buildingFeatures : roadFeatures);
  });
  assert.equal(result.available, true);
  assert.equal(count, 3);
});

test("rejects missing and blank coordinates before reaching the provider", async () => {
  for (const param of ["lat", "lon"]) {
    const url = new URL(bridgeUrl);
    for (const missing of [null, " "]) {
      if (missing === null) url.searchParams.delete(param);
      else url.searchParams.set(param, missing);
      const response = await makeWorker().fetch(
        new Request(url, { headers: { authorization: "Bearer server-only-token" } }), env,
      );
      assert.equal(response.status, 400);
    }
  }
});

test("an exhausted budget does not record a request that never left the Worker", async () => {
  let count = 0;
  const payload = await runWfsProbe(async () => { count++; }, { budgetMs: 0 });
  assert.equal(count, 0);
  assert.equal(payload.reason, "building_upstream_timeout");
  assert.equal(payload.upstream_attempts, undefined);
});

test("a stalled Map WFS request still permits recovery through API WFS", async () => {
  let calls = 0;
  const result = await runWfsProbe(async (_url, { signal }) => {
    calls++;
    if (calls > 1) return Response.json(calls === 2 ? buildingFeatures : roadFeatures);
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("cancelled"))));
  });
  assert.equal(result.official_available, true);
  assert.equal(result.source_chain[1], "vworld_api_wfs");
  assert.equal(calls, 3);
});
