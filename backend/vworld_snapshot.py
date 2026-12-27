"""Server-only fallback for surveyed WFS footprints. Never extrapolate to neighbours."""
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
import math
import os
from pathlib import Path
import re

from building_footprint import _annotate_footprint_result, _point_in_polygon
from urban_canyon import measure_facade_gap

SOURCE = "vworld_wfs_snapshot"


def _read():
    return os.getenv("VWORLD_SITE_SNAPSHOT") or Path("/etc/secrets/vworld-site.json").read_text(encoding="utf-8")


def _valid_path(path, closed=False):
    return (len(path) >= (4 if closed else 2) and (not closed or path[0] == path[-1])
            and all(len(pt) == 2 and all(math.isfinite(x) for x in pt) for pt in path))


def _ground(building):
    props = building["properties"]
    return (re.fullmatch(r"\d{25}", building["id"]) and building["id"] == props["bd_mgt_sn"]
            and building["fid"].startswith("lt_c_spbd.") and int(props["gro_flo_co"]) > 0
            and str(props["buld_se_cd"]) == "0" and _valid_path(building["ring"], closed=True))


def lookup(lat, lon):
    try:
        data = json.loads(_read())
        digest = data.pop("sha256")
        body = json.dumps(data, sort_keys=True, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
        stamp = datetime.fromisoformat(data["snapshot_at"])
        if (sha256(body.encode()).hexdigest() != digest or data["source"] != SOURCE
                or data["crs"] != "EPSG:5186"
                or not timedelta(0) <= datetime.now(timezone.utc) - stamp < timedelta(days=30)
                or not all(re.fullmatch("[a-f0-9]{64}", data["source_hashes"][k])
                           for k in ("lt_c_spbd", "lt_l_n3a0020000"))):
            return None
        hits = [s for s in data["sites"] if _point_in_polygon(lon, lat, s["target"]["lonlat"])]
        if len(hits) != 1:
            return None
        site = hits[0]
        t, b, r = site["target"], site["opposing"], site["road"]
        if (not _ground(t) or not _ground(b) or t["id"] == b["id"] or t["fid"] == b["fid"]
                or not _valid_path(t["lonlat"], closed=True) or len(t["lonlat"]) != len(t["ring"])
                or not r["id"].startswith("lt_l_n3a0020000.") or not _valid_path(r["path"])
                or not 0 < r["width_m"] <= site["distance_m"]):
            return None
        measurement = measure_facade_gap(t["ring"], r["path"], [b])
        if (measurement["available"] and measurement["road_crossing_verified"]
                and measurement["opposing_building_id"] == b["id"]
                and abs(measurement["facade_gap_m"] - site["distance_m"]) <= .051):
            meta = dict(crs=data["crs"], snapshot_at=data["snapshot_at"], sha256=digest, road_id=r["id"])
            return dict(site, measurement=measurement, meta=meta)
    except (OSError, ValueError, TypeError, KeyError, IndexError, ArithmeticError, AttributeError):
        return None


def footprint(site):
    target = site["target"]
    return _annotate_footprint_result(
        dict(available=True, source="footprint_cache", cache_point_inside=True,
             geometry=target["lonlat"], native_feature_id=target["fid"], display_name=target["name"],
             properties=target["properties"], verified_properties=target["properties"], snapshot=site["meta"]),
        source_chain=["vworld_cache_receipt", SOURCE], profile_source="cache", source_origin="vworld_wfs")


def road(site):
    r = site["road"]
    return dict(available=True, official_available=True, geometry_receipt=True,
                source="official_road_right_of_way", query_meta=site["meta"],
                source_chain=["vworld_wfs", SOURCE, "official_road_right_of_way", "lt_l_n3a0020000"],
                geometry_paths=[r["path"]], width_m=r["width_m"], official_road_right_of_way_width_m=r["width_m"],
                lane_count=r.get("lane_count"), road_name=r.get("name"))
