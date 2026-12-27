"""Use the peak WSS only for a complete hour at the same KMA station."""
from datetime import datetime, timedelta, timezone
from math import isfinite
import re

import httpx

KST = timezone(timedelta(hours=9))
URL = "https://apihub.kma.go.kr/api/typ01/cgi-bin/url/nph-aws2_min"
MINUTE = timedelta(minutes=1)


def parse_hour(text, station_id, end):
    start = end - 59 * MINUTE
    minutes = {(start + i * MINUTE).astimezone(KST).strftime("%Y%m%d%H%M"): start + i * MINUTE
               for i in range(60)}
    samples = {}
    column = None
    for line in text.splitlines():
        line = line.strip().lstrip("\ufeff")
        if not line:
            continue
        fields = re.split(r"[,\s]+", line.lstrip("#").strip())
        if line.startswith("#"):
            if "WSS" in fields and "STN" in fields:
                column = fields.index("WSS") - fields.index("STN") + 1
            continue
        if column != 5 or len(fields) <= column:
            return {"status": "format_mismatch"}
        tm = fields[0]
        if tm not in minutes or fields[1] != str(station_id) or tm in samples:
            return {"status": "observation_mismatch"}
        try:
            speed = float(fields[column])
        except ValueError:
            return {"status": "invalid_wss"}
        if not 0 <= speed < 150:
            return {"status": "invalid_wss"}
        samples[tm] = speed
    if samples.keys() != minutes.keys():
        return {"status": "incomplete", "sample_count": len(samples)}
    peak = max(samples, key=samples.get)
    return dict(source="kma_aws_wss", status="verified", station_id=station_id, sample_count=60,
                start_utc=start.isoformat(), end_utc=end.isoformat(), peak_utc=minutes[peak].isoformat(),
                speed_mps=samples[peak])


def matches_hour(obs, station_id, end):
    try:
        speed = obs["speed_mps"]
        peak = datetime.fromisoformat(obs["peak_utc"])
        start = end - 59 * MINUTE
        return (obs["source"] == "kma_aws_wss" and obs["status"] == "verified"
                and obs["station_id"] == station_id and obs["sample_count"] == 60
                and obs["start_utc"] == start.isoformat() and obs["end_utc"] == end.isoformat()
                and start <= peak <= end and not peak.second and not peak.microsecond
                and type(speed) in (int, float) and isfinite(speed) and 0 <= speed < 150)
    except (TypeError, KeyError, ValueError, OverflowError):
        return False


async def fetch_hourly_gust(station_id, observed_at_utc, api_key):
    end = observed_at_utc.astimezone(KST)
    params = dict(tm1=(end - 59 * MINUTE).strftime("%Y%m%d%H%M"), tm2=end.strftime("%Y%m%d%H%M"),
                  stn=station_id, disp=0, help=0, authKey=api_key)
    try:
        async with httpx.AsyncClient(timeout=4.0) as client:
            response = await client.get(URL, params=params)
        if response.status_code != 200:
            return {"status": "http_error", "http_status": response.status_code}
        return parse_hour(response.text, station_id, observed_at_utc)
    except (httpx.HTTPError, UnicodeError):
        return {"status": "request_failed"}
