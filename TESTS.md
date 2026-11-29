# TESTS.md — checks run

## Speed upgrade, 2026-11-29 (webhook fast path + 10s poller)

| # | Check | Result |
|---|-------|--------|
| S1 | `python3 -m py_compile bot/*.py` after edits | ✅ PASS — all 5 Python files compile |
| S2 | `build_app()` in isolated venv: ADMIN_ID 7052377724, POLL_INTERVAL 10, ENABLE_POLLER off by default, 9 CommandHandlers (incl. new /webhook), 3 CallbackQueryHandlers, 1 MessageHandler; Store has get_or_create_webhook_token, get_user_id_by_webhook_token, get_owner_by_number | ✅ PASS |
| S3 | OTP extraction, 7 cases (re-run after edits) | ✅ PASS — 7/7 |
| S4 | Webhook HMAC logic in Node with fake payloads: signature `timestamp.body` accepted, raw `body` accepted, wrong signature rejected, empty signature rejected, fresh timestamp accepted, 1-hour-old timestamp rejected, OTP extracted, phone number ignored as OTP | ✅ PASS — 8/8 |
| S5 | `supabase/functions/ivas-webhook/index.ts` syntax: Node type-stripper parses the whole file (fails only at runtime on `Deno` not existing in Node, which is expected) | ✅ PASS — parses cleanly |
| S6 | Secret scan of every shipped file: no real `sk_live_` key value, no Telegram bot token value | ✅ PASS — no real secret value in any file |
| S7 | Poll interval math: 10s per user = 6 req/min per user, inside the portal limit of 60/min per account and inside the older 10/min limit; users staggered 6s apart in each cycle | ✅ PASS by construction (POLL_INTERVAL_SECONDS=10 in code and render.yaml) |
| S8 | Render service health check | ✅ PASS — browser.open on https://ivas-telegram-bot-opde.onrender.com returned `{"ok": true, "service": "ivas-telegram-bot"}` (crawled 2026-11-29 10:46 UTC). NOTE: this is the OLD deployed code — the changes in this pass are not live until pushed to GitHub (see below). |
| S9 | Poller sleep floor: when ENABLE_POLLER=1 the loop slept `max(POLL_INTERVAL, 30)`, which would have capped the 10s interval at 30s | ✅ FIXED — floor is now `max(POLL_INTERVAL, 10)`; re-compiled OK |

## NOT tested live (needs deployment + a real SMS)

- The Edge Function webhook delivery end to end (needs the function
  deployed in Supabase + a user setting their webhook URL in their
  own iVAS portal + a real SMS arriving).
- The 10-second poller end to end on Render (ENABLE_POLLER is off
  by default; the poller is a fallback, not the fast path).
- The /webhook command end to end (needs the deployed bot + a real
  Supabase row in webhook_tokens).
- Render auto-deploy after pushing these changes to GitHub (the
  local folder is not a git checkout; push from the machine that
  holds the clone, see README deploy steps).

## Live verification, 2026-11-29 (fix run)

Two earlier "failures" turned out to be test-harness bugs, not bad
credentials. The stored Telegram token and iVAS key are VALID.

| # | Check | Result |
|---|-------|--------|
| L1 | Telegram getMe with the stored token, raw surrogate in URL | ✅ PASS — HTTP 200, bot id 8954568509, @fastforward69_Bot, "Fast Forward". The earlier 404s were caused by `url_with_surrogate_path_segment` percent-encoding the surrogate (`hsurr:` → `hsurr%3A`), so Sentinel never swapped it. Fixed in the connector helper (raw surrogate). |
| L2 | Telegram sendMessage to admin chat 7052377724 | ✅ PASS — message_id 278 delivered live from @fastforward69_Bot. |
| L3 | iVAS GET /numbers with stored key, Bearer + browser User-Agent | ✅ PASS — HTTP 200, `success:true`, 200 Algeria 7778 numbers, rate 0.012. The earlier 403 was Cloudflare Error 1010 blocking Python's default User-Agent, not a bad key. X-API-Key auth returns 401, so Bearer is correct. |
| L4 | Bot's own `IvasClient` (httpx) against live iVAS | ✅ PASS — get_numbers 3 rows, get_messages 0 rows (none today, matches dashboard), get_statistics success with total_messages 0. Fixed httpx crashing on this VM's `NO_PROXY` (`[::1]`) by sanitising it at import. |
| L5 | Supabase REST with the stored key | ❌ FAIL — HTTP 401 "Invalid API key" (both with and without browser UA). The surrogate swap works for Telegram and iVAS, so this stored value itself is invalid for project iypahipohifnfikdvojf — most likely the wrong project's key was copied. BLOCKER: needs the correct Secret service_role key from the ivas-telegram-bot project (Settings > API keys). |
| L6 | Supabase schema apply | ⏳ NOT DONE — needs the Supabase dashboard SQL editor (browser task). `sql/schema.sql` was checked by reading only. |

## Code-only checks (original build)

Everything below is a code-only check, run in an isolated venv in
/tmp. The test scripts themselves are not shipped; they live only
in /tmp.

## Checks run and results

| # | Check | Result |
|---|-------|--------|
| 1 | `python3 -m py_compile bot/*.py` | ✅ PASS — all 5 Python files compile |
| 2 | OTP extraction, 7 cases (6-digit, 4-digit, 8-digit, phone number must NOT match, no code, empty/None, 6-digit preferred over 4-digit) | ✅ PASS — 7/7 |
| 3 | Fernet round-trip: encrypt then decrypt returns the original key; decrypting with a different key raises ValueError | ✅ PASS |
| 4 | iVAS response parsing, both doc versions: current 3-endpoint shape (bare list, `{"data": [...]}`) and legacy shape (`{"success": true, "numbers"/"messages": [...]}`); unknown shape returns `[]`, not a crash | ✅ PASS |
| 5 | Secret scan of every shipped file: no `sk_live_` + 10 or more key characters anywhere (the bare format hint `sk_live_...` in docs is not a key) | ✅ PASS — no real secret value in any file |
| 6 | `bot.main` import + `build_app()` with dummy env (fake JWT-shaped Supabase key, dummy bot token): registers 8 CommandHandlers, 3 CallbackQueryHandlers, 1 MessageHandler; missing `TELEGRAM_BOT_TOKEN` raises a clear RuntimeError | ✅ PASS |
| 7 | `supabase/functions/ivas-webhook/index.ts` | ⚠️ NOT type-checked — no Deno in this VM, and `node --check` is invalid for TypeScript. Reviewed by hand only. |

## Environment quirk found while testing (not a bot bug)

In this VM, `supabase.create_client()` failed with
`InvalidURL: Invalid port: ':1]'` until the proxy environment
variables were cleared. The cause is httpx parsing this VM's
`NO_PROXY` value (it contains `[::1]`). The bot does not set any
proxy itself, and Render does not set that variable, so this does
not affect deployment. It only affected the local test run.

## NOT tested (needs deployment)

- The approval flow end to end (needs the deployed bot + Telegram).
- Saving/reading rows in the real Supabase project (needs the
  correct service-role key; `sql/schema.sql` was checked by reading
  only, and has not been applied yet).
- The Render deploy, cron-job.org /poll-now trigger, and the Edge
  Function webhook delivery (needs deployment + a real SMS).
- The `supabase` package version pin against the real project
  (requirements pin `supabase==2.9.1`; if Render's install resolves
  differently, check the build log).

## Design change in the fix run (2026-11-29)

- The bot is now ON-DEMAND, not 24h polling. The background poller
  is OFF by default (`ENABLE_POLLER=0` in render.yaml); live SMS
  arrive through iVAS's own forwarding, which is already ON.
  `/live`, `/numbers`, `/search` and `/stats` each fetch fresh data
  when the user asks, and `/live` now saves what it fetched so
  `/search` works without a poller. POST /poll-now triggers exactly
  one poll cycle. `bot/main.py` docstring and help text updated.
- `bot/ivas_client.py` now sends a browser User-Agent on every
  request (Cloudflare 1010 otherwise) and sanitises NO_PROXY at
  import. `bot/db.py` sanitises NO_PROXY before creating the
  Supabase client. `bot/main.py` also sanitises NO_PROXY at startup.

## How to re-run the checks after any edit

```bash
python3 -m py_compile bot/*.py
# then run the /tmp test scripts again, or re-create them from the
# cases listed above (OTP, Fernet round-trip, parse_numbers /
# parse_messages with both shapes, secret scan).
```
