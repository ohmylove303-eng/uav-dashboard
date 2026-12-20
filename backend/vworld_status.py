"""Recognize the provider's service-wide notice without retaining response data."""

import json
import re
import os
from urllib.parse import urlsplit


def vworld_referer() -> str:
    return (os.getenv("VWORLD_REFERER") or os.getenv("VWORLD_DOMAIN") or "https://uav-vercel.pages.dev/").strip()


def registered_domain(referer: str) -> str:
    return urlsplit(referer if "://" in referer else "//" + referer).netloc


def is_vworld_key_expired(text: str) -> bool:
    prefix = text[:4096].lstrip()
    if prefix.startswith("<"):
        return bool(
            re.search(r"""<ServiceException\b[^>]*\bcode\s*=\s*["'](?:EXPIRE_KEY|EXPIRED_KEY|KEY_EXPIRED)["']""", prefix, re.I)
            or re.search(r"인증키(?: 사용기간)?[이가] 만료되었습니다", prefix)
        )
    if len(text) > 4096 or not prefix.startswith("{"):
        return False
    try:
        body = json.loads(text)
    except ValueError:
        return False
    if not isinstance(body, dict) or "features" in body:
        return False
    response = body.get("response")
    for node in (body, body.get("error"), response.get("error") if isinstance(response, dict) else None):
        if isinstance(node, dict) and node.get("code") in ("EXPIRE_KEY", "EXPIRED_KEY", "KEY_EXPIRED"):
            return True
    return False


def is_vworld_maintenance(text: str, location: str = "") -> bool:
    if location:
        try:
            target = urlsplit(location)
        except ValueError:
            return False
        return (
            target.scheme == "https"
            and target.netloc == "www.vworld.kr"
            and target.path == "/notice/serviceNotice.html"
        )
    return bool(
        re.match(r"\s*<(?:!doctype\s+html|html)\b", text, re.IGNORECASE)
        and "브이월드 서비스 중단안내" in text
        and "시스템 점검" in text
    )
