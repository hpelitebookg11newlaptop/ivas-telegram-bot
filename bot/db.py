"""Supabase access for the bot. Service-role key only, server side.

The bot talks to Supabase through the `supabase` client with the SERVICE
ROLE key from the environment. End users never touch Supabase directly,
and RLS (see sql/schema.sql) gives anon / authenticated zero access.

No secret is ever logged here. API keys pass through encrypted (see
bot/crypto.py); only Fernet tokens are stored.
"""
import logging
import os

log = logging.getLogger(__name__)

STATUS_PENDING = "pending"
STATUS_APPROVED = "approved"
STATUS_BLOCKED = "blocked"


class Store:
    def __init__(self):
        url = os.environ.get("SUPABASE_URL", "")
        key = os.environ.get("SUPABASE_SERVICE_KEY", "")
        if not url or not key:
            raise RuntimeError("SUPABASE_URL and SUPABASE_SERVICE_KEY must be set.")
        # Same NO_PROXY fix as bot/ivas_client.py: bracketed IPv6 entries
        # ("[::1]") crash the httpx client that supabase-py builds.
        for _var in ("NO_PROXY", "no_proxy"):
            _val = os.environ.get(_var, "")
            if "[" in _val:
                os.environ[_var] = ",".join(p for p in _val.split(",") if "[" not in p)
        from supabase import create_client  # imported lazily for testability

        self.client = create_client(url, key)

    # -- users ------------------------------------------------------------
    def get_user(self, telegram_id: int) -> dict | None:
        res = self.client.table("bot_users").select("*").eq("telegram_id", telegram_id).execute()
        return res.data[0] if res.data else None

    def upsert_user(self, telegram_id: int, username: str | None, first_name: str | None) -> dict:
        existing = self.get_user(telegram_id)
        if existing:
            return existing
        res = (
            self.client.table("bot_users")
            .insert({"telegram_id": telegram_id, "username": username, "first_name": first_name})
            .execute()
        )
        return res.data[0]

    def set_status(self, telegram_id: int, status: str, approved_by: int | None = None) -> None:
        values: dict = {"status": status}
        if status == STATUS_APPROVED:
            values["approved_by"] = approved_by
            values["approved_at"] = "now()"
        self.client.table("bot_users").update(values).eq("telegram_id", telegram_id).execute()

    def list_approved_users(self) -> list[dict]:
        res = self.client.table("bot_users").select("*").eq("status", STATUS_APPROVED).execute()
        return res.data or []

    def list_pending_users(self) -> list[dict]:
        res = self.client.table("bot_users").select("*").eq("status", STATUS_PENDING).execute()
        return res.data or []

    # -- per-user iVAS keys (encrypted) ------------------------------------
    def save_ivas_key(self, telegram_id: int, encrypted_token: str) -> None:
        self.client.table("user_ivas_keys").upsert(
            {"telegram_id": telegram_id, "api_key_encrypted": encrypted_token},
            on_conflict="telegram_id",
        ).execute()

    def get_ivas_key_encrypted(self, telegram_id: int) -> str | None:
        res = self.client.table("user_ivas_keys").select("api_key_encrypted").eq("telegram_id", telegram_id).execute()
        return res.data[0]["api_key_encrypted"] if res.data else None

    # -- messages -----------------------------------------------------------
    def message_exists(self, message_id: str) -> bool:
        res = self.client.table("messages").select("id").eq("message_id", message_id).limit(1).execute()
        return bool(res.data)

    def save_message(self, telegram_id: int, ivas_number: str, sender: str, body: str, received_at: str | None, otp: str | None, message_id: str) -> bool:
        """Save one SMS. Returns False if it was already saved (dedupe)."""
        try:
            self.client.table("messages").insert(
                {
                    "telegram_id": telegram_id,
                    "ivas_number": ivas_number,
                    "sender": sender,
                    "body": body,
                    "received_at": received_at or None,
                    "otp": otp,
                    "message_id": message_id,
                }
            ).execute()
            return True
        except Exception as exc:
            # Unique-violation on message_id means "already saved".
            log.debug("message save skipped (probably duplicate): %s", type(exc).__name__)
            return False

    def search_messages(self, telegram_id: int, query: str, limit: int = 10) -> list[dict]:
        """Search ONLY this user's saved messages (isolation is the point)."""
        q = f"%{query}%"
        res = (
            self.client.table("messages")
            .select("*")
            .eq("telegram_id", telegram_id)
            .or_(f"ivas_number.ilike.{q},sender.ilike.{q},body.ilike.{q},otp.eq.{query}")
            .order("received_at", desc=True)
            .limit(limit)
            .execute()
        )
        return res.data or []

    def latest_messages(self, telegram_id: int, limit: int = 10) -> list[dict]:
        res = (
            self.client.table("messages")
            .select("*")
            .eq("telegram_id", telegram_id)
            .order("received_at", desc=True)
            .limit(limit)
            .execute()
        )
        return res.data or []

    # -- number snapshots ----------------------------------------------------
    def save_number_snapshot(self, telegram_id: int, numbers: list[dict]) -> None:
        rows = [
            {
                "telegram_id": telegram_id,
                "ivas_number": str(n.get("number") or n.get("to") or ""),
                "range_name": str(n.get("range_name") or n.get("range") or ""),
                "rate": n.get("rate") or n.get("rates"),
            }
            for n in numbers
            if n.get("number") or n.get("to")
        ]
        if rows:
            self.client.table("number_snapshots").upsert(rows, on_conflict="telegram_id,ivas_number").execute()

    def get_ranges(self, telegram_id: int) -> list[dict]:
        res = (
            self.client.table("number_snapshots")
            .select("range_name")
            .eq("telegram_id", telegram_id)
            .execute()
        )
        seen: dict[str, int] = {}
        for row in res.data or []:
            name = row.get("range_name") or "Unknown"
            seen[name] = seen.get(name, 0) + 1
        return [{"range_name": k, "count": v} for k, v in sorted(seen.items())]

    def get_numbers_in_range(self, telegram_id: int, range_name: str) -> list[dict]:
        res = (
            self.client.table("number_snapshots")
            .select("*")
            .eq("telegram_id", telegram_id)
            .eq("range_name", range_name)
            .order("ivas_number")
            .execute()
        )
        return res.data or []
