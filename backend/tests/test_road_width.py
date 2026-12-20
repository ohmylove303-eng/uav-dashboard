from pathlib import Path
import json
import sys
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlparse

from fastapi.testclient import TestClient


BACKEND_ROOT = Path(__file__).resolve().parents[1]
if str(BACKEND_ROOT) not in sys.path:
    sys.path.insert(0, str(BACKEND_ROOT))

import main  # noqa: E402


class _FakeResponse:
    def __init__(self, status_code: int, text: str):
        self.status_code = status_code
        self.text = text


class _FakeAsyncClient:
    calls = []
    responses = []

    def __init__(self, *args, **kwargs):
        self.args = args
        self.kwargs = kwargs

    async def __aenter__(self):
        return self

    async def __aexit__(self, exc_type, exc, tb):
        return False

    async def get(self, url, headers=None):
        self.__class__.calls.append({"url": str(url), "headers": dict(headers or {})})
        response = self.__class__.responses.pop(0)
        if isinstance(response, Exception):
            raise response
        return response


class RoadWidthRouteTests(unittest.TestCase):
    def setUp(self):
        self.client = TestClient(main.app)

    def test_expired_key_stops_before_widening_the_search(self):
        _FakeAsyncClient.calls = []
        _FakeAsyncClient.responses = [_FakeResponse(200, '<ServiceException code="EXPIRE_KEY">secret</ServiceException>')]
        with patch.object(main, "_vworld_api_key", return_value="server-only-key"), patch.object(
            main.httpx, "AsyncClient", _FakeAsyncClient
        ):
            result = self.client.get("/api/road-width", params={"lat": 37.5663, "lon": 126.9780}).json()
        self.assertEqual(result["reason"], "vworld_key_expired")
        self.assertEqual(len(_FakeAsyncClient.calls), 1)
        self.assertFalse(result["official_available"])
        self.assertIsNone(result["width_m"])
        self.assertNotIn("secret", str(result))

    def test_maintenance_redirect_stops_before_widening_the_search(self):
        redirect = _FakeResponse(302, "")
        redirect.headers = {"location": "https://www.vworld.kr/notice/serviceNotice.html?key=secret"}
        notice = _FakeResponse(200, "<html>브이월드 서비스 중단안내 시스템 점검 secret</html>")
        for outage in (redirect, notice):
            _FakeAsyncClient.calls = []
            _FakeAsyncClient.responses = [outage]
            with patch.object(main, "_vworld_api_key", return_value="server-only-key"), patch.object(
                main.httpx, "AsyncClient", _FakeAsyncClient
            ):
                result = self.client.get("/api/road-width", params={"lat": 37.5663, "lon": 126.9780}).json()
            self.assertEqual(result["reason"], "vworld_maintenance")
            self.assertEqual(len(_FakeAsyncClient.calls), 1)
            self.assertFalse(result["official_available"])
            self.assertIsNone(result["width_m"])
            self.assertNotIn("secret", str(result))

    def test_api_wfs_request_uses_registered_host_without_scheme_or_path(self):
        request_url = main._build_vworld_wfs_request_url(
            {"url": "https://api.vworld.kr/req/wfs", "mode": "api"},
            "1,2,3,4",
            "test-key",
            "https://uav-vercel.pages.dev/",
        )
        query = parse_qs(urlparse(request_url).query)

        self.assertEqual(query["key"], ["test-key"])
        self.assertEqual(query["domain"], ["uav-vercel.pages.dev"])

    def test_route_builds_vworld_request_and_selects_closest_official_feature(self):
        _FakeAsyncClient.calls = []
        _FakeAsyncClient.responses = [
            _FakeResponse(
                200,
                json.dumps(
                    {
                        "response": {
                            "result": {
                                "featureCollection": {
                                    "features": [
                                        {
                                            "geometry": {
                                                "type": "LineString",
                                                "coordinates": [
                                                    [14135126.3, 4518366.4],
                                                    [14135132.3, 4518372.4],
                                                ],
                                            },
                                            "properties": {
                                                "rvwd": "14.5",
                                                "rdln": "4",
                                                "rdnm": "Sejong-daero",
                                            },
                                        },
                                        {
                                            "geometry": {
                                                "type": "LineString",
                                                "coordinates": [
                                                    [14136026.3, 4519366.4],
                                                    [14136032.3, 4519372.4],
                                                ],
                                            },
                                            "properties": {
                                                "rvwd": "21.0",
                                                "rdln": "6",
                                                "rdnm": "Far Road",
                                            },
                                        },
                                    ]
                                }
                            }
                        }
                    }
                ),
            )
        ]

        with patch.dict(
            main.os.environ,
            {"VWORLD_DATA_API_KEY": "test-key", "VWORLD_REFERER": "https://uav-vercel.pages.dev/"},
            clear=False,
        ), patch.object(main.httpx, "AsyncClient", _FakeAsyncClient):
            response = self.client.get("/api/road-width", params={"lat": 37.5665, "lon": 126.9780})

        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertTrue(payload["available"])
        self.assertTrue(payload["official_available"])
        self.assertEqual(payload["width_m"], 14.5)
        self.assertEqual(payload["lane_count"], 4)
        self.assertEqual(payload["road_name"], "Sejong-daero")
        self.assertEqual(payload["source_chain"][:2], ["vworld_wfs", "official_road_right_of_way"])
        self.assertEqual(payload["official_road_right_of_way_width_m"], 14.5)
        self.assertTrue(payload["geometry_receipt"])
        self.assertEqual(payload["query_meta"]["layer"], "lt_l_n3a0020000")
        self.assertIn("propertyname=rvwd%2Crdln%2Crdnm%2Cag_geom", _FakeAsyncClient.calls[0]["url"])
        self.assertIn("BBOX=", _FakeAsyncClient.calls[0]["url"].upper())
        self.assertEqual(_FakeAsyncClient.calls[0]["headers"]["Referer"], "https://uav-vercel.pages.dev/")

    def test_data_api_fallback_binds_actual_road_geometry_and_does_not_leak_key(self):
        _FakeAsyncClient.calls = []
        x, y = main._lonlat_to_mercator(126.978, 37.5665)
        feature = {"geometry": {"type": "LineString", "coordinates": [[x-5, y], [x+5, y]]},
                   "properties": {"rvwd": "24.5", "rdnm": "test"}}
        data = {"response": {"status": "OK", "result": {"featureCollection": {"features": [feature]}}}}
        _FakeAsyncClient.responses = [_FakeResponse(502, ""), main.httpx.ConnectTimeout("secret"),
                                      _FakeResponse(200, json.dumps(data))]
        with patch.object(main, "_vworld_api_key", return_value="server-only-key"), patch.object(
            main.httpx, "AsyncClient", _FakeAsyncClient
        ):
            result = self.client.get("/api/road-width", params={"lat": 37.5665, "lon": 126.978}).json()
        self.assertTrue(result["official_available"])
        self.assertEqual(result["width_m"], 24.5)
        self.assertIn("vworld_data", result["source_chain"])
        self.assertNotIn("server-only-key", str(result))
        self.assertNotIn("secret", str(result))
        url = urlparse(_FakeAsyncClient.calls[-1]["url"])
        self.assertEqual(url.path, "/req/data")
        self.assertEqual(parse_qs(url.query)["data"], [main.VWORLD_ROAD_LAYER.upper()])
        self.assertEqual(parse_qs(url.query)["crs"], ["EPSG:3857"])

    def test_route_returns_typed_unavailable_payload_for_upstream_failure(self):
        _FakeAsyncClient.calls = []
        _FakeAsyncClient.responses = [_FakeResponse(502, "bad gateway")] * 6

        with patch.dict(
            main.os.environ,
            {"VWORLD_DATA_API_KEY": "test-key", "VWORLD_REFERER": "https://uav-vercel.pages.dev/"},
            clear=False,
        ), patch.object(main.httpx, "AsyncClient", _FakeAsyncClient):
            response = self.client.get("/api/road-width", params={"lat": 37.5665, "lon": 126.9780})

        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertFalse(payload["available"])
        self.assertFalse(payload["official_available"])
        self.assertEqual(payload["source"], "official_road_right_of_way_unavailable")
        self.assertEqual(payload["reason"], "upstream_status_502")
        self.assertEqual(len(_FakeAsyncClient.calls), 3)
        self.assertEqual([a["mode"] for a in payload["upstream_attempts"]], ["api", "map", "data"])
        self.assertIsNone(payload["width_m"])
        self.assertIsNone(payload["lane_count"])


if __name__ == "__main__":
    unittest.main()
