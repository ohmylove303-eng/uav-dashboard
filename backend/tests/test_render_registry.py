import asyncio
import copy
import hashlib
import json
import os
import unittest
from unittest.mock import AsyncMock, patch

import httpx
import main
import render_registry as registry
from official_building_registry import building_hub_query_from_management_number


SID = "10000000-0000-4000-8000-000000000003"
NUMBER = "1114010300100310000019224"
POINT = (37.5, 127)
RING = [[126.99, 37.49], [127.01, 37.49], [127.01, 37.51], [126.99, 37.51], [126.99, 37.49]]


def fixture():
    local = {
        "available": True, "source": "vworld_cache_receipt", "source_origin": "vworld_wfs",
        "source_chain": ["vworld_cache_receipt"], "geometry": RING, "official_selection_match": True,
        "official_footprint_available": True, "official_geometry_receipt": True, "stale_cache": False,
        "properties": {"bd_mgt_sn": NUMBER, "height": "7", "gro_flo_co": "6"},
        "registry_reason": "molit_building_hub_key_not_configured", "registry_status": "unavailable",
    }
    receipt = {"kind": "molit_building_hub_title", "bd_mgt_sn": NUMBER, "record_id": "12345",
               "record_count": 1, "selection": "single_record",
               "query": building_hub_query_from_management_number(NUMBER), "native_feature_id": None}
    source = {"height_m": {"source": "molit_building_hub", "status": "official_verified",
                           "property_key": "heit", "value": 42.5}}
    selection = {
        "selection_id": SID, "bd_mgt_sn": NUMBER, "status": "official_verified",
        "official_footprint_receipt": {"kind": "verified_building_footprint", "source_origin": "vworld_wfs",
                                       "point_inside": True, "geometry": RING},
        "official_registry_receipt": receipt, "fields": {"height_m": 42.5}, "field_sources": source,
        "source_chain": ["vworld_cache_receipt", "molit_building_hub"],
    }
    remote = {**local, "selection_id": SID, "building_selection": selection, "official_available": True,
              "status": "official_verified", "registry_status": "official_verified", "registry_reason": None,
              "registry_receipt": receipt, "field_sources": source, "source_chain": selection["source_chain"],
              "properties": {"bd_mgt_sn": NUMBER, "buld_hg": 42.5, "gro_flo_co": 6}}
    return copy.deepcopy(local), copy.deepcopy(remote)


class RenderRegistryTests(unittest.IsolatedAsyncioTestCase):
    async def test_map_endpoints_bind_the_same_polygon_and_independent_registry_height(self):
        local, remote = fixture()
        data = registry.merge_registry(local, remote, SID)
        data["selection_id"] = SID
        data["building_selection"] = main._build_building_selection(SID, data).model_dump()
        with patch.object(main, "_lookup_building_selection", AsyncMock(return_value=data)):
            shape = await main.get_building_footprint(*POINT, SID)
            height = await main.get_building_height(*POINT, SID)
        geometry = shape["geometry_receipt"]
        measured = height["receipt"]
        self.assertEqual(geometry["kind"], "official_building_geometry")
        self.assertEqual(measured["kind"], "official_building_height")
        digest = hashlib.sha256(json.dumps(RING, separators=(",", ":")).encode()).hexdigest()
        for receipt in (geometry, measured):
            self.assertEqual(receipt["selection_id"], SID)
            self.assertEqual(receipt["bd_mgt_sn"], NUMBER)
            self.assertEqual(receipt["geometry_hash"], digest)
        self.assertEqual(measured["height_m"], 42.5)
        self.assertEqual(measured["record_id"], "12345")
        self.assertEqual(measured["source"], "molit_building_hub")
        self.assertNotIn("geometry_receipt", data)
        self.assertNotIn("geometry_hash", main._build_official_building_height_evidence(data)["receipt"])

    async def test_map_binding_rejects_mismatches_without_changing_height_contract(self):
        local, remote = fixture()
        data = registry.merge_registry(local, remote, SID)
        data["selection_id"] = SID
        data["building_selection"] = main._build_building_selection(SID, data).model_dump()
        for path, value in (("stale_cache", True), ("geometry", RING[:-1]), ("source_origin", "osm"),
                            ("building_selection.selection_id", "other"),
                            ("building_selection.official_footprint_receipt.geometry", []),
                            ("building_selection.official_registry_receipt.bd_mgt_sn", "wrong"),
                            ("building_selection.field_sources.height_m.source", "official_floor_count_derived"),
                            ("building_selection.fields.height_m", 7)):
            invalid = copy.deepcopy(data)
            target = invalid
            *parts, key = path.split(".")
            for part in parts:
                target = target[part]
            target[key] = value
            with patch.object(main, "_lookup_building_selection", AsyncMock(return_value=invalid)):
                height = await main.get_building_height(*POINT, SID)
                self.assertNotIn("geometry_hash", height.get("receipt", {}), path)
        with patch.object(main, "_lookup_building_selection", AsyncMock(return_value=data)):
            for lat, lon, sid in ((38, 127, SID), (*POINT, None), (*POINT, "other")):
                shape = await main.get_building_footprint(lat, lon, sid)
                self.assertNotIn("geometry_receipt", shape)

    async def test_geometry_only_cache_does_not_publish_unverified_dimensions(self):
        local, remote = fixture()
        local["properties"].update(height_m=7, floors=6, far_percent=200, bcr_percent=50)
        local["field_sources"] = {"height_m": {"value": 7}, "floor_count": {"value": 6}}
        with patch.dict(os.environ, {"RENDER_EXTERNAL_HOSTNAME": registry.STAGING_HOST}), \
                patch.object(registry, "_read_registry", AsyncMock(return_value=None)):
            unavailable = await registry.enrich_staging_registry(local, *POINT, SID)
        self.assertEqual(unavailable["geometry"], RING)
        self.assertEqual(unavailable["properties"], {"bd_mgt_sn": NUMBER})
        self.assertEqual(unavailable["field_sources"], {})
        self.assertEqual(main._build_building_selection(SID, unavailable).fields, {})
        verified = registry.merge_registry(local, remote, SID)
        self.assertEqual(verified["properties"], {"bd_mgt_sn": NUMBER, "buld_hg": 42.5})
        self.assertEqual(local["properties"]["height"], "7")

    async def test_simultaneous_reads_share_only_identical_pending_queries(self):
        local, remote = fixture()
        started, finish = asyncio.Event(), asyncio.Event()

        async def request(*_):
            started.set()
            await finish.wait()
            return remote

        with patch.dict(os.environ, {"RENDER_EXTERNAL_HOSTNAME": registry.STAGING_HOST}), \
                patch.object(registry, "_read_registry", AsyncMock(side_effect=request)) as read:
            tasks = [asyncio.create_task(registry.enrich_staging_registry(local, lat, lon, sid))
                     for lat, lon, sid in [(*POINT, SID)] * 3 + [
                         (*POINT, SID[:-1] + "4"), (37.501, 127, SID)]]
            await asyncio.wait_for(started.wait(), timeout=2)
            tasks[0].cancel()
            finish.set()
            results = await asyncio.gather(*tasks, return_exceptions=True)
            self.assertIsInstance(results[0], asyncio.CancelledError)
            self.assertEqual(read.await_count, 3)
            self.assertEqual(results[1]["registry_status"], "official_verified")
            self.assertEqual(results[2]["registry_status"], "official_verified")
            self.assertEqual(results[3]["registry_reason"], "render_registry_unverified")
            await registry.enrich_staging_registry(local, *POINT, SID)
            self.assertEqual(read.await_count, 4)

    def test_binding_uses_only_receipted_fields_and_keeps_local_geometry(self):
        local, remote = fixture()
        result = registry.merge_registry(local, remote, SID)
        self.assertEqual(result["geometry"], RING)
        self.assertNotIn("buld_hg", local["properties"])
        selection = main._build_building_selection(SID, result)
        self.assertEqual(selection.fields, {"height_m": 42.5})
        self.assertEqual(selection.status, "official_verified")
        height = main._build_official_building_height_evidence(result)
        self.assertIsNone(height["estimated_floors"])
        self.assertEqual(height["field_sources"]["estimated_height_m"]["source"], "molit_building_hub")
        self.assertEqual(height["estimated_height_m"], 42.5)

    def test_no_cross_binding_or_partial_acceptance(self):
        for path, wrong in (
            ("selection_id", "other"), ("building_selection.selection_id", "other"),
            ("building_selection.bd_mgt_sn", "000"), ("registry_receipt.bd_mgt_sn", "000"),
            ("registry_receipt.query.ji", "1111"), ("registry_receipt.record_id", None),
            ("registry_receipt.record_count", 2), ("stale_cache", True), ("official_available", False),
            ("building_selection.official_footprint_receipt.geometry", []), ("geometry", []),
            ("building_selection.official_footprint_receipt.point_inside", False),
            ("building_selection.fields.height_m", 3), ("field_sources.height_m.value", 8),
            ("field_sources.height_m.source", "osm_fallback"), ("properties.buld_hg", 0),
            ("building_selection.fields", []), ("building_selection.official_registry_receipt", None),
        ):
            local, remote = fixture()
            cursor = remote
            *parents, key = path.split(".")
            for parent in parents:
                cursor = cursor[parent]
            cursor[key] = wrong
            self.assertIsNone(registry.merge_registry(local, remote, SID), path)

    async def test_only_staging_calls_canonical_render_and_only_for_containing_official_geometry(self):
        local, remote = fixture()
        with patch.object(registry, "_read_registry", AsyncMock(return_value=remote)) as read:
            with patch.dict(os.environ, {"RENDER_EXTERNAL_HOSTNAME": "uav-dashboard.onrender.com"}):
                self.assertIs(await registry.enrich_staging_registry(local, *POINT, SID), local)
            with patch.dict(os.environ, {"RENDER_EXTERNAL_HOSTNAME": "uav-dashboard-staging.onrender.com"}):
                for changes in ({"registry_reason": "molit_building_hub_access_denied"},
                                {"official_selection_match": False}, {"stale_cache": True}):
                    bad = {**local, **changes}
                    self.assertIs(await registry.enrich_staging_registry(bad, *POINT, SID), bad)
                self.assertIs(await registry.enrich_staging_registry(local, 38, 127, SID), local)
                self.assertIs(await registry.enrich_staging_registry(local, *POINT, None), local)
                read.assert_not_awaited()
                result = await registry.enrich_staging_registry(local, *POINT, SID)
                self.assertEqual(result["registry_status"], "official_verified")
                read.assert_awaited_once_with(*POINT, SID)

    async def test_rejected_or_unavailable_upstream_does_not_become_a_height(self):
        local, _ = fixture()
        with patch.dict(os.environ, {"RENDER_EXTERNAL_HOSTNAME": "uav-dashboard-staging.onrender.com"}):
            for error in (httpx.ReadTimeout("secret"), ValueError("secret")):
                with patch.object(registry, "_read_registry", AsyncMock(side_effect=error)):
                    result = await registry.enrich_staging_registry(local, *POINT, SID)
                    self.assertEqual(result["registry_status"], "unavailable")
                    self.assertNotIn("secret", str(result))
                    self.assertNotIn("buld_hg", result["properties"])

    async def test_staging_fallback_after_timeout_requires_matching_receipt(self):
        local, remote = fixture()
        local["registry_reason"] = "molit_building_hub_timeout"
        with (
            patch.dict(os.environ, {"RENDER_EXTERNAL_HOSTNAME": registry.STAGING_HOST}),
            patch.object(registry, "_read_registry", AsyncMock(side_effect=[remote, {**remote, "selection_id": "foreign"}])),
        ):
            verified = await registry.enrich_staging_registry(local, *POINT, SID)
            rejected = await registry.enrich_staging_registry(local, *POINT, SID)
        self.assertEqual(verified["registry_status"], "official_verified")
        self.assertEqual(rejected["registry_status"], "unavailable")
        self.assertNotIn("buld_hg", rejected["properties"])

    async def test_only_explicit_transient_registry_failure_can_retry(self):
        local, remote = fixture()
        with patch.dict(os.environ, {"RENDER_EXTERNAL_HOSTNAME": registry.STAGING_HOST}):
            for reason, attempts in (("molit_building_hub_upstream_http_503", 2),
                                     ("molit_building_hub_quota_exceeded", 1),
                                     ("molit_building_hub_access_denied", 1),
                                     ("official_registry_ambiguous", 1)):
                failed = {**remote, "registry_status": "unavailable", "registry_reason": reason}
                with patch.object(registry, "_read_registry", AsyncMock(side_effect=[failed, remote])) as read:
                    result = await registry.enrich_staging_registry(local, *POINT, SID)
                self.assertEqual(read.await_count, attempts)
                self.assertEqual(result["registry_status"] == "official_verified", attempts == 2)
