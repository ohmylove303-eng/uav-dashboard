import unittest
from unittest.mock import patch

import httpx

import main


class ProfilerStationTests(unittest.IsolatedAsyncioTestCase):
    async def test_collection_matches_station_ids_and_uses_one_request(self):
        requests = []

        def serve(request):
            requests.append(request)
            return httpx.Response(200, json={"features": [
                {"id": "0-20000-0-47095", "properties": {"traditional_station_identifier": "47095", "name": "CHEORWON"},
                 "geometry": {"type": "Point", "coordinates": [127.3, 38.1, 156]}},
                {"id": "0-20000-0-47102", "properties": {"traditional_station_identifier": "47099"},
                 "geometry": {"type": "Point", "coordinates": [127, 38]}},
                {"id": "0-20000-0-47103", "properties": {"traditional_station_identifier": "47103"},
                 "geometry": {"type": "Point", "coordinates": [38, 127]}},
                None,
            ]})

        with patch.dict(main.WIS2_STATION_CACHE, clear=True):
            async with httpx.AsyncClient(transport=httpx.MockTransport(serve)) as client:
                stations = await main.fetch_wis2_stations(client)
                self.assertEqual(stations, {47095: {"id": 47095, "name": "CHEORWON", "lat": 38.1, "lon": 127.3}})
                self.assertEqual(stations, await main.fetch_wis2_stations(client))
        self.assertEqual(len(requests), 1)
        self.assertNotIn("authKey", requests[0].url.params)

    async def test_unavailable_collection_is_not_cached(self):
        with patch.dict(main.WIS2_STATION_CACHE, clear=True):
            async with httpx.AsyncClient(transport=httpx.MockTransport(lambda r: httpx.Response(503))) as client:
                self.assertEqual(await main.fetch_wis2_stations(client), {})
            self.assertEqual(main.WIS2_STATION_CACHE, {})

    def test_prefer_nearest_station_with_observed_low_layers(self):
        stations = {1: {"lat": 37, "lon": 127}, 2: {"lat": 37.5, "lon": 127}, 3: {"lat": 38, "lon": 127}}
        profiles = {1: [{"height_m": 240}], 3: [{"height_m": 100}], 2: [{"height_m": 200}]}
        match = main.select_profiler_station(37, 127, profiles, stations)
        self.assertEqual(match["station"], stations[2])
        self.assertEqual(match["layers"], profiles[2])
        self.assertAlmostEqual(match["distance_km"], 55.6, places=1)
        self.assertIsNone(main.select_profiler_station(37, 127, profiles, {}))

    def test_keep_high_profile_summary_without_fabricating_low_wind(self):
        profiles = {1: [{"height_m": 350}, {"height_m": 250}]}
        match = main.select_profiler_station(37, 127, profiles, {1: {"lat": 37, "lon": 127}})
        summary = main._profile_summary({"station_id": 1, "layers": match["layers"]})
        self.assertEqual((summary["min_height_m"], summary["max_height_m"], summary["layer_count"]), (250, 350, 2))
        self.assertTrue(summary["reference_only"])
        self.assertEqual(main.build_profile_layers(None, {"layers": profiles[1]}), [])
