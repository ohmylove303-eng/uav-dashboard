import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock, patch

import main
import building_footprint
import httpx
import surface_reference


SID = "3ceb5910-1e8d-408c-8851-5ad792e78ffb"
POINT = (37.5662952, 126.9779451)


def report():
    return {
        "status": "reference_only", "selection_id": SID, "source": "kma_wis2_synop",
        "authoritative": False, "official_available": False,
        "observation": {
            "station_id": "0-20000-0-47108", "station_name": "SEOUL", "distance_km": 1.21,
            "observed_at_utc": (datetime.now(timezone.utc) - timedelta(minutes=5)).isoformat(),
            "wind_speed_mps": 3.1, "wind_direction_deg": 325, "visibility_km": None,
            "temperature_c": -1.3, "untrusted": "ignored",
        },
    }


class RenderWeatherTests(unittest.IsolatedAsyncioTestCase):
    def test_kma_minute_reference_checks_station_time_units_and_header_layout(self):
        from minute_reference import read_station
        moment = datetime(2026, 12, 20, 6, 20, tzinfo=timezone.utc)
        station = {"id": 108, "name": "서울"}
        marker = '<small id="aws-data-tm">2026.12.20 15:15</small>'
        header = ''.join('<th>' + col + '</th>' for col in (
            "번호", "지점", "고도(m)", "일강수(mm)", "기온(℃)", "체감온도(℃)", "10분풍향",
            '10분풍속<br><em data-role="aws-wind-unit">m/s</em>', "습도(%)", "위치"
        ))
        row = ('<tr><td>108</td><td><a data-aws-id="108">서울</a></td><td>86</td>'
               '<!--<td>유</td>--><td>-</td><td>-0.3</td><td>0</td><td>서북서</td>'
               '<td><span data-role="aws-wind-speed-value">2.7</span></td><td>38</td><td>서울</td></tr>')
        sample = marker + '<div id="aws-data-holder"><table><thead><tr>' + header + '</tr></thead><tbody>' + row + '</tbody></table></div>'
        obs = read_station(sample, station, 1.21, moment)
        self.assertEqual(obs["wind_direction_label"], "서북서")
        self.assertEqual(obs["wind_speed_mps"], 2.7)
        self.assertEqual(obs["temperature_c"], -0.3)
        self.assertIsNone(obs.get("visibility_km"))
        self.assertNotIn("gust_speed", obs)
        self.assertNotIn("precipitation_prob", obs)
        for before, after in (("15:15", "15:21"), ("15:15", "15:00"), ("서북서", "x"),
                              ("m/s", "km/h"), ('data-aws-id="108"', 'data-aws-id="109"'),
                              ("기온(℃)", "다른항목"), ("서울", "인천"), ("2.7", "-1"), (row, row + row)):
            self.assertIsNone(read_station(sample.replace(before, after), station, 1.21, moment), before)
        self.assertIsNone(read_station(sample, station, 60, moment))

    async def test_retries_only_a_temporary_reference_failure(self):
        ok = httpx.Response(200, json=report())
        for first in (httpx.Response(503), httpx.ReadTimeout("timeout")):
            with patch.object(httpx.AsyncClient, "get", AsyncMock(side_effect=[first, ok])) as get:
                obs = await surface_reference.fetch_surface_reference(*POINT, SID)
                self.assertIsNotNone(obs)
                self.assertEqual(obs["station_name"], "SEOUL")
                self.assertEqual(get.await_count, 2)
        for rejected in (httpx.Response(403), httpx.Response(503, headers={"retry-after": "30"}),
                         httpx.Response(200, json={**report(), "selection_id": "other"})):
            with patch.object(httpx.AsyncClient, "get", AsyncMock(return_value=rejected)) as get:
                self.assertIsNone(await surface_reference.fetch_surface_reference(*POINT, SID))
                get.assert_awaited_once()

    def test_reference_is_recent_local_and_bound_to_the_requested_selection(self):
        from surface_reference import verified_reference
        clean = verified_reference(report(), SID)
        self.assertEqual(clean["wind_speed_mps"], 3.1)
        self.assertNotIn("untrusted", clean)
        self.assertIsNone(verified_reference(report(), "different"))
        for overrides in ({"official_available": True}, {"authoritative": True}, {"status": "official_verified"},
                          {"source": "other"}, {"observation": None}):
            self.assertIsNone(verified_reference({**report(), **overrides}, SID))
        for field, value in (
            ("distance_km", 50.01), ("wind_speed_mps", False), ("wind_speed_mps", float("nan")),
            ("wind_direction_deg", 361), ("observed_at_utc", "invalid"),
            ("observed_at_utc", (datetime.now(timezone.utc) - timedelta(hours=1)).isoformat()),
            ("observed_at_utc", (datetime.now(timezone.utc) + timedelta(minutes=2)).isoformat()),
        ):
            candidate = report()
            candidate["observation"][field] = value
            self.assertIsNone(verified_reference(candidate, SID), field)

    async def test_display_reference_never_fills_missing_flight_weather(self):
        unavailable = main._make_weather_unavailable("surface_weather_unconfigured")
        with (
            patch.object(main, "fetch_weather_safe", AsyncMock(return_value=unavailable)),
            patch.object(main, "fetch_kp_index_safe", AsyncMock(return_value=3.0)),
            patch.object(main, "fetch_kma_upper_air_profile_safe", AsyncMock(return_value=None)),
            patch.object(main, "fetch_kma_wind_profiler_profile_safe", AsyncMock(return_value=None)),
            patch.object(main, "fetch_surface_reference", AsyncMock(return_value=report()["observation"])) as lookup,
        ):
            data = await main.get_weather_api(*POINT, selection_id=SID, include_reference=True)
            lookup.assert_awaited_once_with(*POINT, SID)
            self.assertFalse(data["official_available"])
            self.assertFalse(data["weather_evidence"]["authoritative"])
            self.assertEqual(data["reason"], "surface_weather_unconfigured")
            self.assertEqual(data["reference_observation"]["wind_speed_mps"], 3.1)
            for key in ("wind_speed", "gust_speed", "visibility", "temperature", "precipitation_prob"):
                self.assertIsNone(data["weather"][key])
            self.assertNotIn("reference_observation", data["weather_evidence"])
            other = await main.get_weather_api(*POINT, selection_id=SID)
            self.assertIsNone(other.get("reference_observation"))
            lookup.assert_awaited_once()

    async def test_selected_building_without_provider_does_not_wait_for_unverified_osm(self):
        with (
            patch.object(building_footprint, "_resolve_vworld_api_key", return_value=None),
            patch.object(building_footprint, "_match_cached_footprint", return_value=None),
            patch.object(building_footprint, "_lookup_osm_fallback_sync", return_value=None) as osm,
        ):
            data = await main._lookup_building_selection(*POINT, SID)
            self.assertEqual(data["building_selection"]["status"], "unavailable")
            osm.assert_not_called()

    async def test_corridor_without_weather_has_no_synthetic_go_or_recommendation(self):
        weather = main._make_weather_unavailable("surface_weather_unconfigured")
        request = main.CorridorAnalysisRequest(
            point_a=main.RoutePoint(lat=37.5665, lon=126.9780),
            point_b=main.RoutePoint(lat=37.5700, lon=126.9850),
            segment_count=3, altitude=50, drone_type=main.DroneModel.MAVIC_3.value,
        )
        with patch.object(main, "fetch_weather_safe", AsyncMock(return_value=weather)):
            result = await main.analyze_corridor(request)
        self.assertEqual(result["overall_judgment"], "HOLD")
        self.assertIsNone(result["recommended_altitude"])
        self.assertEqual(len(result["segments"]), 3)
        for segment in result["segments"]:
            self.assertEqual(segment["status"], "HOLD")
            self.assertIsNone(segment["wind_speed"])
            self.assertIsNone(segment["building_height"])
