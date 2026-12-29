from datetime import datetime, timedelta, timezone
from unittest import IsolatedAsyncioTestCase
from unittest.mock import patch
from uuid import uuid4
import hashlib
import json

from fastapi.testclient import TestClient
import main
from tests.task7_evaluation_fixtures import SELECTION_ID, server_building, authoritative_weather
import official_building_registry as registry
from tests.test_weather_resilience import FakeAsyncClient, FakeResponse, kma_surface_text


class FallbackTests(IsolatedAsyncioTestCase):
    def test_branch_identity(self):
        footprint = {"properties": {"buld_nm": "시청", "buld_nm_dc": "본관동", "gro_flo_co": 6, "und_flo_co": 1}}
        wrong = {"bldNm": "시청", "dongNm": "신관", "grndFlrCnt": 13, "ugrndFlrCnt": 5}
        right = {"bldNm": "도서관", "dongNm": "본관동", "grndFlrCnt": 6, "ugrndFlrCnt": 1}
        self.assertIsNone(registry._select_single_matching_record([wrong, {"bldNm": "별도"}], footprint))
        self.assertEqual(registry._select_single_matching_record([wrong, right], footprint), right)
        self.assertIsNone(registry._select_single_matching_record([right, right], footprint))

    async def test_verified_aws_receipt_replaces_only_missing_gust(self):
        end = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0)
        text = kma_surface_text(end.astimezone(main.KST)).replace("7.8", "-9.0")
        def handler(url, params):
            return FakeResponse(text=text) if "sfctm2" in url else FakeResponse(status_code=503)
        obs = dict(source="kma_aws_wss", status="verified", station_id=108, sample_count=60,
                   end_utc=end.isoformat(), start_utc=(end-timedelta(minutes=59)).isoformat(),
                   peak_utc=(end-timedelta(minutes=24)).isoformat(), speed_mps=9.4)
        with (patch.object(main, "KMA_API_KEY", "test"), patch.object(main.httpx, "AsyncClient", side_effect=lambda **kw: FakeAsyncClient(handler)),
              patch.object(main, "fetch_hourly_gust", return_value=obs) as request):
            w = await main.fetch_kma_surface_observation(37.5662952, 126.9779451)
            self.assertEqual(w["gust_speed"], 9.4)
            self.assertEqual(w["receipt"]["gust_observation"], obs)
            self.assertIn("kma_aws_wss", w["source_chain"])
            w["source"] = main._weather_source_text(w)
            context = main.WeatherEvidenceContext(latitude=37.5662952, longitude=126.9779451)
            self.assertTrue(main._build_weather_evidence(w, context=context)["authoritative"])
            w["receipt"]["gust_observation"]["station_id"] = 112
            self.assertFalse(main._build_weather_evidence(w, context=context)["authoritative"])
            for bad in (dict(station_id=112), dict(sample_count=59), dict(speed_mps=-1), dict(end_utc="bad"), dict(status="unavailable")):
                request.return_value = {**obs, **bad}
                bad_w = await main.fetch_kma_surface_observation(37.5662952, 126.9779451)
                self.assertFalse(bad_w["authoritative"])
                self.assertIsNone(main._public_weather(bad_w)["gust_speed"])

    async def test_ground_pair(self):
        import vworld_snapshot as snap
        meta, site, data = self.snapshot()
        t, now = site["target"], datetime.now(timezone.utc)
        with patch.object(snap, "_read", side_effect=data):
            self.assertIsNone(snap.lookup(38,127))
            self.assertIsNotNone(snap.lookup(37.55,126.95))
            sid=str(uuid4())
            target={"kind":"bd_mgt_sn","value":t["id"]}
            result=await main.fetch_canyon_width_evidence(37.55,126.95,selection_id=sid,target_identifier=target)
            self.assertTrue(main._normalize_canyon_evidence(result)["official_available"])
            self.assertEqual(result["facade_gap_m"],20)
            self.assertEqual(result["official_road_right_of_way_width_m"],8)
            self.assertEqual(result["receipt"]["selection_id"],sid)
            site["opposing"]["properties"]["gro_flo_co"]=0
            self.assertIsNone(snap.lookup(37.55,126.95))
            site["opposing"]["properties"]["gro_flo_co"]=4
            site["road"]["path"]=[[35,-10],[35,30]]
            self.assertIsNone(snap.lookup(37.55,126.95))
            site["road"]["path"]=[[15,-10],[15,30]]
            meta["snapshot_at"]=(now-timedelta(days=45)).isoformat()
            self.assertIsNone(snap.lookup(37.55,126.95))


    @staticmethod
    def snapshot():
        def b(n, x):
            return dict(id=str(n)*25, name=str(n), fid=f"lt_c_spbd.{n}",
                        properties=dict(bd_mgt_sn=str(n)*25,gro_flo_co=4,buld_se_cd="0"),
                        ring=[[x,0],[x+5,0],[x+5,8],[x,8],[x,0]])
        t=b(1,0)
        t["lonlat"]=[[126.9,37.5],[127,37.5],[127,37.6],[126.9,37.6],[126.9,37.5]]
        site=dict(target=t,opposing=b(2,25),distance_m=20,
                  road=dict(id="lt_l_n3a0020000.1",width_m=8, lane_count=2, name=None,path=[[15,-10],[15,30]]))
        now=datetime.now(timezone.utc)
        meta=dict(source="vworld_wfs_snapshot",crs="EPSG:5186",snapshot_at=now.isoformat(),
                  source_hashes={"lt_l_n3a0020000":"a"*64,"lt_c_spbd":"b"*64},sites=[site])
        def data():
            body=json.dumps(meta,ensure_ascii=False,separators=(",",":"),sort_keys=True)
            return json.dumps(dict(meta,sha256=hashlib.sha256(body.encode()).hexdigest()))
        return meta, site, data

    def test_evaluation_rejects_wrong_target_expiry_and_corruption(self):
        meta, site, data = self.snapshot()
        payload = dict(selection_id=SELECTION_ID, latitude=37.55, longitude=126.95, street_width=999)
        building = server_building()
        weather = authoritative_weather(latitude=37.55, longitude=126.95, selection_id=SELECTION_ID)
        with (
            patch.object(main, "_lookup_building_selection", return_value=building),
            patch.object(main, "fetch_weather_safe", return_value=weather),
            patch.object(main, "fetch_kp_index_safe", return_value=3),
            patch.object(main, "fetch_kma_upper_air_profile_safe", return_value=None),
            patch.object(main, "fetch_kma_wind_profiler_profile_safe", return_value=None),
            patch.object(main, "_vworld_api_key", return_value=None),
            patch.object(main, "fetch_official_gis_bridge_canyon_evidence", return_value=None),
            patch.object(main.vworld_snapshot, "_read") as read,
            TestClient(main.app) as client,
        ):
            def evaluate(valid=False):
                response = client.post("/api/evaluate", json=payload)
                self.assertEqual(response.status_code, 200)
                result = response.json()
                if valid:
                    self.assertTrue(result["official_available"])
                else:
                    self.assertEqual(result["final_judgment"], "HOLD")
                return result["canyon_evidence"]

            read.return_value = data()
            self.assertFalse(evaluate()["official_available"])
            building["building_selection"]["native_feature_id"] = site["target"]["fid"]
            self.assertEqual(evaluate(valid=True)["facade_gap_m"], 20)
            payload["selection_id"] = str(uuid4())
            self.assertEqual(client.post("/api/evaluate", json=payload).json()["final_judgment"], "HOLD")
            payload["selection_id"] = SELECTION_ID
            read.return_value = data().replace("5186", "3857")
            self.assertFalse(evaluate()["official_available"])
            meta["snapshot_at"] = (datetime.now(timezone.utc) - timedelta(days=45)).isoformat()
            read.return_value = data()
            self.assertFalse(evaluate()["official_available"])

    async def test_one_parcel_lookup_keeps_snapshot_views_consistent(self):
        import asyncio
        meta, site, data = self.snapshot()
        props = site["target"]["properties"]
        props["bd_mgt_sn"] = site["target"]["id"] = "1114010300100310000011111"
        title = dict(bldNm="시청", grndFlrCnt=4, heit=24.5, mgmBldrgstPk="123")
        outcomes = [[title], registry.OfficialBuildingRegistryError("molit_building_hub_timeout")]
        with (patch.object(main.vworld_snapshot, "_read", side_effect=data),
              patch.object(registry, "_service_key_candidates", return_value=[("title", "test")]),
              patch.object(registry, "_fetch_title_records", side_effect=outcomes)):
            copies = await asyncio.gather(*(main._lookup_building_selection(37.55, 126.95, SELECTION_ID)
                                            for _ in range(2)))
            self.assertEqual([f["properties"].get("buld_hg") for f in copies], [24.5, 24.5])
            self.assertEqual(copies[0]["registry_receipt"], copies[1]["registry_receipt"])
            self.assertIsNot(copies[0]["properties"], copies[1]["properties"])
            props["gro_flo_co"] = 7
            other = await main._lookup_building_selection(37.55, 126.95, str(uuid4()))
            self.assertNotIn("buld_hg", other["properties"])

    async def test_asos_publication_delay_only_allows_bound_minute_reference_gust(self):
        end = datetime.now(timezone.utc).replace(second=0, microsecond=0) - timedelta(minutes=3)
        reference = dict(source="kma_minute_table", station_id="108", station_name="서울", distance_km=1.2,
                         observed_at_utc=end.isoformat(), wind_direction_label="서", wind_speed_mps=2.3)
        gust = dict(source="kma_aws_wss", status="verified", station_id=108, sample_count=60,
                    end_utc=end.isoformat(), start_utc=(end-timedelta(minutes=59)).isoformat(),
                    peak_utc=(end-timedelta(minutes=7)).isoformat(), speed_mps=6.2)
        with (patch.object(main, "fetch_weather_safe", return_value=main._make_weather_unavailable("surface_weather_no_observation")),
              patch.object(main, "fetch_kp_index_safe", return_value=3),
              patch.object(main, "fetch_kma_upper_air_profile_safe", return_value=None),
              patch.object(main, "fetch_kma_wind_profiler_profile_safe", return_value=None),
              patch.object(main, "fetch_surface_reference", return_value=None),
              patch.object(main, "fetch_minute_reference", return_value=reference),
              patch.object(main, "_kma_api_key_for", return_value="test"),
              patch.object(main, "fetch_hourly_gust", return_value=gust) as request):
            result = await main.get_weather_api(37.5662952, 126.9779451, SELECTION_ID, True)
            self.assertFalse(result["official_available"])
            self.assertIsNone(result["weather"]["gust_speed"])
            self.assertEqual(result["reference_observation"].get("gust_observation"), gust)
            for bad in (dict(sample_count=59), dict(station_id=112), dict(end_utc="bad")):
                request.return_value = {**gust, **bad}
                result = await main.get_weather_api(37.5662952, 126.9779451, SELECTION_ID, True)
                self.assertNotIn("gust_observation", result["reference_observation"])

            public = {**gust, "source": "kma_aws_public_wss", "status": "reference_only"}
            with patch.object(main, "fetch_public_hour", return_value=public) as portal:
                for status in ("request_failed", "http_error"):
                    request.return_value = {"status": status}
                    result = await main.get_weather_api(37.5662952, 126.9779451, SELECTION_ID, True)
                    self.assertFalse(result["official_available"])
                    self.assertIsNone(result["weather"]["gust_speed"])
                    portal.assert_called_with(108, end)
                    self.assertEqual(result["reference_observation"].get("gust_observation"), public)
                portal.reset_mock()
                request.return_value = {"status": "incomplete", "sample_count": 59}
                result = await main.get_weather_api(37.5662952, 126.9779451, SELECTION_ID, True)
                portal.assert_not_awaited()
                self.assertNotIn("gust_observation", result["reference_observation"])

    async def test_snapshot_parcel_rows_expire_at_90_seconds(self):
        _, _, data = self.snapshot()
        old = dict(bldNm="시청", grndFlrCnt=4, heit=24.5, mgmBldrgstPk="123")
        updated = dict(old, heit=25.0)
        with (patch.object(main.vworld_snapshot, "_read", side_effect=data),
              patch.object(registry, "_service_key_candidates", return_value=[("title", "test")]),
              patch.object(registry, "_fetch_title_records", side_effect=[[old], [updated]]),
              patch.object(registry, "time") as clock):
            for instant, height in [(100, 24.5), (189.99, 24.5), (190, 25.0)]:
                clock.monotonic.return_value = instant
                selected = await main._lookup_building_selection(37.55, 126.95, str(uuid4()))
                self.assertEqual(selected["properties"].get("buld_hg"), height)

    async def test_timeout_keeps_public_wss_out_of_authority_and_checks_wmo_station(self):
        end = datetime.now(timezone.utc).replace(minute=0, second=0, microsecond=0)
        ref = dict(station_id="0-20000-0-47108", station_name="SEOUL", distance_km=1.2,
                   observed_at_utc=end.isoformat(), wind_speed_mps=1.9, wind_direction_deg=301)
        rows = [dict(awsStnId=108, awsTroblKnd="", awsWss="4.5",
                     tm=(end.astimezone(main.KST)-timedelta(minutes=i)).strftime("%Y%m%d%H%M")) for i in range(60)]
        payload = dict(db="MINDB_01M", stnId="108", dataTm=rows[0]["tm"], windUnit="m/s", items=rows)
        def serve(url, params):
            self.assertEqual(url, "https://www.weather.go.kr/w/observation/land/aws-obs-data.do")
            self.assertNotIn("authKey", params)
            return FakeResponse(json_data=payload)
        with (patch.object(main, "fetch_weather_safe", return_value=main._make_weather_unavailable("surface_weather_timeout")),
              patch.object(main, "fetch_kp_index_safe", return_value=3),
              patch.object(main, "fetch_kma_upper_air_profile_safe", return_value=None),
              patch.object(main, "fetch_kma_wind_profiler_profile_safe", return_value=None),
              patch.object(main, "fetch_surface_reference", return_value=ref),
              patch.object(main.httpx, "AsyncClient", side_effect=lambda **kw: FakeAsyncClient(serve))):
            data = await main.get_weather_api(37.5662952, 126.9779451, SELECTION_ID, True)
            self.assertFalse(data["official_available"])
            self.assertIsNone(data["weather"]["gust_speed"])
            self.assertEqual(data["reference_observation"].get("gust_observation", {}).get("speed_mps"), 4.5)
            ref["station_id"] = "0-20000-0-47112"
            data = await main.get_weather_api(37.5662952, 126.9779451, SELECTION_ID, True)
            self.assertNotIn("gust_observation", data["reference_observation"])

    def test_gust_gate_distinguishes_input_and_adjusted_value(self):
        gate = main.evaluate_gate4(2.7, {"gust": 15})
        self.assertIn("2.7", gate.reason)
        self.assertIn("3.5", gate.reason)
        self.assertAlmostEqual(gate.value, 3.51)
