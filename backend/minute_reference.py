"""KMA's public minute table is a display source, never flight evidence."""

import asyncio
from datetime import datetime, timedelta, timezone
import re
import time
from typing import Optional

import httpx


TABLE_URL = "https://www.weather.go.kr/w/weather/land/aws-obs.do"
KST = timezone(timedelta(hours=9))
DIRECTIONS = set("북 북북동 북동 동북동 동 동남동 남동 남남동 남 남남서 남서 서남서 서 서북서 북서 북북서 정온".split())
_cached_table = None


def _text(cell):
    return re.sub(r"\s+", "", re.sub(r"<[^>]+>", "", cell))


def read_station(page: str, station: dict, distance_km: float, now: datetime) -> Optional[dict]:
    if not 0 <= distance_km <= 50 or not page or len(page) > 1500000:
        return None
    timestamps = re.findall(r'<small id="aws-data-tm">\s*(\d{4}\.\d\d\.\d\d \d\d:\d\d)\s*</small>', page)
    if len(timestamps) != 1 or page.count('id="aws-data-holder"') != 1:
        return None
    try:
        observed = datetime.strptime(timestamps[0], "%Y.%m.%d %H:%M").replace(tzinfo=KST)
    except ValueError:
        return None
    if not 0 <= (now - observed).total_seconds() < 900:
        return None

    table = page.split('id="aws-data-holder"', 1)[1].partition("</table>")[0]
    # Ignore disabled columns, then reject a changed layout instead of guessing at indexes.
    table = re.sub(r"<!--.*?-->", "", table, flags=re.S)
    header = [_text(cell) for cell in re.findall(r"<th\b[^>]*>(.*?)</th>", table, re.S)]
    if (len(header) != 10 or not header[0].startswith("번호") or not header[1].startswith("지점")
            or header[2:] != ["고도(m)", "일강수(mm)", "기온(℃)", "체감온도(℃)", "10분풍향",
                               "10분풍속m/s", "습도(%)", "위치"]):
        return None
    marker = f'data-aws-id="{station["id"]}"'
    matches = [row for row in re.findall(r"<tr\b[^>]*>(.*?)</tr>", table, re.S) if marker in row]
    if len(matches) != 1:
        return None
    raw = re.findall(r"<td\b[^>]*>(.*?)</td>", matches[0], re.S)
    cells = [_text(cell) for cell in raw]
    if (len(cells) != 10 or marker not in raw[1] or cells[:2] != [str(station["id"]), station["name"]]
            or 'data-role="aws-wind-speed-value"' not in raw[7] or cells[6] not in DIRECTIONS):
        return None
    try:
        temperature, speed = float(cells[4]), float(cells[7])
    except ValueError:
        return None
    if not (-90 <= temperature <= 65 and 0 <= speed <= 150):
        return None
    return {
        "source": "kma_minute_table", "station_id": str(station["id"]), "station_name": station["name"],
        "distance_km": round(distance_km, 2), "observed_at_utc": observed.astimezone(timezone.utc).isoformat(),
        "wind_speed_mps": speed, "wind_direction_label": cells[6], "temperature_c": temperature,
    }


async def fetch_minute_reference(station: dict, distance_km: float) -> Optional[dict]:
    global _cached_table
    if not 0 <= distance_km <= 50:
        return None
    if not _cached_table or time.monotonic() - _cached_table[0] >= 60:
        try:
            async with httpx.AsyncClient(timeout=4, follow_redirects=False) as client:
                reply = await asyncio.wait_for(client.get(TABLE_URL), timeout=4)
            if reply.status_code != 200 or "text/html" not in reply.headers.get("content-type", ""):
                return None
            page = reply.content.decode("utf-8")
            if len(page) > 1500000 or 'id="aws-data-holder"' not in page:
                return None
            _cached_table = (time.monotonic(), page)
        except (asyncio.TimeoutError, httpx.HTTPError, ValueError):
            return None
    return read_station(_cached_table[1], station, distance_km, datetime.now(timezone.utc))
