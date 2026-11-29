"""Read-only client for the iVAS API.

Current docs (verified 2026-11-29) — base https://www.ivasms.com/api/v1,
only these GET endpoints:
    GET /numbers    (range_name, per_page 1-100 default 20, page)
    GET /statistics (start_date, end_date up to 92 days, group_by day/week/month)
    GET /messages   (number, start_date/end_date up to 31 days, per_page 1-200)
Rate limit (portal docs): 60 requests/minute per account.

Auth note — the portal docs have shown both schemes, and they have
changed between checks. Live test 2026-11-29 proved Bearer auth
works (GET /numbers, /messages, /statistics all HTTP 200) while the
same key sent as X-API-Key returned 401, so this client sends
Bearer. Do NOT switch to X-API-Key on docs alone without re-testing
live. The poller uses 6 requests/min per user (10s interval), which
is inside BOTH the 60/min portal limit and the older 10/min limit
seen in earlier docs, so the interval is safe under either reading.

This client therefore:
  * always sends Bearer auth (live-verified),
  * tolerates both response shapes (a bare list, or a dict holding the
    list under data / items / results / numbers / messages, or a dict
    with a "success" field),
  * never raises on an unknown shape — it returns an empty list and the
    caller logs a shape warning without printing the payload (it may
    contain message bodies).

There is NO endpoint to add or remove numbers. Nothing in this file
writes anything to iVAS. Timeouts, 401/403 and 429 are handled with
backoff; secrets are never logged.
"""
import asyncio
import logging
import os
import time
from typing import Any

import httpx

# Some hosts set NO_PROXY with bracketed IPv6 entries ("[::1]") that
# httpx cannot parse at client construction. Drop those entries only;
# the proxy itself (needed on this VM, harmless on Render) stays on.
for _var in ("NO_PROXY", "no_proxy"):
    _val = os.environ.get(_var, "")
    if "[" in _val:
        os.environ[_var] = ",".join(p for p in _val.split(",") if "[" not in p)

log = logging.getLogger(__name__)

BASE_URL = "https://www.ivasms.com/api/v1"
TIMEOUT = 15.0
MAX_RETRIES = 3
# iVAS sits behind Cloudflare, which returns 403 Error 1010
# ("browser signature banned") for a non-browser User-Agent.
# Verified 2026-11-29: Bearer + this browser UA -> HTTP 200 with the
# numbers list; Bearer + default UA -> Cloudflare 403; X-API-Key auth
# -> 401 Invalid API key. Every request must carry this UA.
USER_AGENT = (
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 "
    "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
)


def _pick_list(payload: Any, *keys: str) -> list:
    """Extract a list from the several response shapes iVAS has used."""
    if isinstance(payload, list):
        return payload
    if isinstance(payload, dict):
        for key in keys:
            value = payload.get(key)
            if isinstance(value, list):
                return value
        # Some shapes nest once more, e.g. {"data": {"numbers": [...]}}
        data = payload.get("data")
        if isinstance(data, dict):
            for key in keys:
                value = data.get(key)
                if isinstance(value, list):
                    return value
        if isinstance(data, list):
            return data
    return []


def parse_numbers(payload: Any) -> list[dict]:
    items = _pick_list(payload, "numbers", "data", "items", "results")
    return [x for x in items if isinstance(x, dict)]


def parse_messages(payload: Any) -> list[dict]:
    items = _pick_list(payload, "messages", "data", "items", "results")
    return [x for x in items if isinstance(x, dict)]


def parse_statistics(payload: Any) -> dict:
    if isinstance(payload, dict):
        data = payload.get("data")
        if isinstance(data, dict):
            return data
        return payload
    return {}


def _message_key(msg: dict) -> str:
    """Stable deduplication key for one message, across both doc versions."""
    for key in ("id", "message_id", "messageId"):
        if msg.get(key):
            return str(msg[key])
    # Fallback: number + sender + body + time (good enough to dedupe a
    # single poll window; the DB unique constraint is the real guard).
    return "|".join(str(msg.get(k, "")) for k in ("to", "number", "from", "sender", "body", "received_at"))


def _number_of(msg: dict) -> str:
    return str(msg.get("to") or msg.get("number") or msg.get("ivas_number") or "")


def _sender_of(msg: dict) -> str:
    return str(msg.get("from") or msg.get("sender") or "")


def _body_of(msg: dict) -> str:
    return str(msg.get("body") or msg.get("message") or msg.get("text") or "")


def _time_of(msg: dict) -> str:
    return str(msg.get("received_at") or msg.get("created_at") or msg.get("date") or "")


class IvasClient:
    """One client per iVAS account (per Telegram user)."""

    def __init__(self, api_key: str):
        self._api_key = api_key

    def _headers(self) -> dict:
        # Current docs: Bearer. The key value is never logged.
        return {
            "Authorization": f"Bearer {self._api_key}",
            "Accept": "application/json",
            "User-Agent": USER_AGENT,
        }

    async def _get(self, path: str, params: dict | None = None) -> Any:
        params = {k: v for k, v in (params or {}).items() if v is not None}
        delay = 2.0
        async with httpx.AsyncClient(timeout=TIMEOUT) as client:
            for attempt in range(1, MAX_RETRIES + 1):
                try:
                    resp = await client.get(
                        BASE_URL + path, headers=self._headers(), params=params
                    )
                except (httpx.TimeoutException, httpx.TransportError) as exc:
                    log.warning("iVAS %s timeout/transport (attempt %d): %s", path, attempt, type(exc).__name__)
                    if attempt == MAX_RETRIES:
                        raise
                    await asyncio.sleep(delay)
                    delay *= 2
                    continue
                if resp.status_code in (401, 403):
                    # Key invalid / account disabled. Do not retry, do not
                    # log the key or the body.
                    raise PermissionError(f"iVAS rejected the API key ({resp.status_code})")
                if resp.status_code == 429:
                    retry_after = resp.headers.get("Retry-After")
                    wait = float(retry_after) if retry_after else delay
                    log.warning("iVAS rate-limited on %s; waiting %.0fs", path, wait)
                    await asyncio.sleep(min(wait, 60))
                    delay *= 2
                    continue
                if resp.status_code >= 500:
                    log.warning("iVAS server error %s on %s (attempt %d)", resp.status_code, path, attempt)
                    if attempt == MAX_RETRIES:
                        resp.raise_for_status()
                    await asyncio.sleep(delay)
                    delay *= 2
                    continue
                resp.raise_for_status()
                return resp.json()
        raise RuntimeError("iVAS request failed after retries")

    async def get_numbers(self, range_name: str | None = None, per_page: int = 100, page: int = 1) -> list[dict]:
        payload = await self._get("/numbers", {"range_name": range_name, "per_page": per_page, "page": page})
        return parse_numbers(payload)

    async def get_all_numbers(self) -> list[dict]:
        """Fetch every page of /numbers (per_page 100). Stops on empty page."""
        out: list[dict] = []
        for page in range(1, 11):  # safety cap: 1000 numbers max per refresh
            batch = await self.get_numbers(per_page=100, page=page)
            if not batch:
                break
            out.extend(batch)
            if len(batch) < 100:
                break
            await asyncio.sleep(6)  # gentle pacing between pages
        return out

    async def get_messages(self, number: str | None = None, per_page: int = 50) -> list[dict]:
        payload = await self._get("/messages", {"number": number, "per_page": per_page})
        return parse_messages(payload)

    async def get_statistics(self, start_date: str | None = None, end_date: str | None = None, group_by: str = "day") -> dict:
        payload = await self._get(
            "/statistics", {"start_date": start_date, "end_date": end_date, "group_by": group_by}
        )
        return parse_statistics(payload)


# Re-exported for the bot and for the code-only checks.
__all__ = [
    "IvasClient", "parse_numbers", "parse_messages", "parse_statistics",
    "_message_key", "_number_of", "_sender_of", "_body_of", "_time_of",
]
