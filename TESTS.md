# TESTS.md — checks run

## Supabase-only rebuild, 2026-11-29 (NO Render — telegram-bot Edge Function + premium buttons)

New function `supabase/functions/telegram-bot/index.ts` replaces the
Render long-polling bot (`bot/main.py`, now marked DEPRECATED). The
`ivas-webhook` function is untouched. All checks below are code-only
(the harness lives in /tmp, not shipped) — nothing here is deployed
live yet; see DEPLOY-SUPABASE-ONLY.md.

| # | Check | Result |
|---|-------|--------|
| B1 | `python3 -m py_compile bot/*.py` after the deprecation banner edit | ✅ PASS — all 5 Python files compile |
| B2 | TypeScript parse: Node `stripTypeScriptTypes` + `node --check` on the stripped output, both functions | ✅ PASS — `telegram-bot/index.ts` and `ivas-webhook/index.ts` parse cleanly (plain `node --check` is invalid for TS, and `Deno` does not exist in Node — both expected) |
| B3 | OTP extraction, 7 cases (same set as the Python checks) | ✅ PASS — 7/7, in the TS function itself |
| B4 | Fernet cross-compat with Python `cryptography`: TS decrypts a Python-made token; Python decrypts a TS-made token; wrong key rejected | ✅ PASS — byte-compatible both ways. Two bugs found and fixed by this check: (1) WebCrypto AES-CBC already strips PKCS#7 padding, so manual unpad failed with "bad padding" — removed; (2) TS `b64urlEncode` stripped `=` padding, which Python rejects with "Incorrect padding" — padding is now kept |
| B5 | Mocked end-to-end handler test (Node, Deno stub, mocked fetch for Telegram + Supabase PostgREST + iVAS), 39 assertions | ✅ PASS — 39/39: GET health; admin /start (premium card + 6 new buttons, 2 cols × 3 rows); new-user /start pending + admin notified once, repeat /start does not re-notify; pending /numbers blocked; approve callback approves + DMs user; key message deleted + saved encrypted + decrypts to the sent key; /numbers range buttons + snapshots; range pagination edits the message; /live shows OTP + dedupe (2 calls, 1 saved row); /search finds it; /webhook personal URL; menu 2FA ONLINE routes to /live; /cancel; stray text not treated as a key. One harness mock bug found and fixed (empty `on_conflict` merged a new user into the admin row) — the function itself was correct |
| B6 | Premium buttons: labels GET NUMBER / Search Number / TRAFFIC / 2FA ONLINE / Balance / SUPPORT map to the existing menu callbacks (`menu:numbers/search/stats/live/balance/help`); all commands still work | ✅ PASS — routing covered by B5; welcome card says "Welcome to Fast Forward / Choose an option below / Premium OTP Service" |
| B7 | Honest Telegram limit: no colour claim anywhere in code or README — inline buttons have no colour field in the Bot API. Premium look = bold card + emoji labels + 2-column layout | ✅ PASS — the code comment and README say this explicitly |
| B8 | Secret scan of every shipped file (incl. the new function, config.toml, DEPLOY-SUPABASE-ONLY.md) | ✅ PASS — no real `sk_live_` value, no Telegram token value, no `whsec_` value |
| B9 | `supabase/config.toml` parses as TOML and sets `verify_jwt = false` for both `telegram-bot` and `ivas-webhook` | ✅ PASS |
| B10 | `sql/schema.sql` adds `bot_state` (idempotent `CREATE TABLE IF NOT EXISTS` + RLS service-role-only policy) | ✅ PASS by reading; needs the SQL Editor run in the ivas-telegram-bot project |

## NOT tested live (Supabase-only bot — needs deployment)

- `supabase functions deploy telegram-bot` + secrets + `setWebhook`
  (needs the laptop terminal + browser; see DEPLOY-SUPABASE-ONLY.md).
- BOT_ENCRYPTION_KEY copy from Render env — the Fernet check (B4)
  proves the format is compatible, but only the real Render value
  decrypts the real saved keys. A wrong value fails at runtime with
  an HMAC mismatch and every user must re-send their key.
- A real incoming SMS end to end through the new bot (webhook path
  already verified live 2026-11-29 17:54, HTTP 200, Active).
- Render suspend after the Supabase bot answers /start.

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
| L5 | Supabase REST with the stored key | ❌ FAIL — HTTP 401 "Invalid API key" (both with and without browser UA). The surrogate swap works for Telegram and iVAS, so this stored value itself is invalid for project iypahipohifnfikdvojf — most likely the wrong project's key was copied. BLOCKER: needs the correct Secret service-role key from the ivas-telegram-bot project (Settings > API keys). |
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

## Mini App (webapp + webapp-api) — 2026-11-29, code-only

- `node --check webapp/app.js` passes; `index.html` parses (html.parser).
- initData validation (Node harness, Deno stub, real HMAC via node:crypto):
  valid initData accepted with the right user id; tampered user
  rejected; stale auth_date (>24h) rejected; missing hash rejected;
  wrong bot token rejected.
- Fernet round-trip in webapp-api (WebCrypto): encrypt then decrypt
  returns the original key; wrong key rejected. (Cross-compat with
  the Python bot was already proven for telegram-bot, same code.)
- OTP extraction 7/7 (same helper as telegram-bot).
- Every `data-action` button in index.html maps to a handler in
  app.js — 8 real menus only: numbers, search, stats, live,
  balance, webhook, account, support. Refer and WITHDRAWAL were removed
  2026-11-29 (the reference screenshot was only an example for the
  coloured look; this bot has no referral system and no wallet/
  withdrawal, so those buttons do not exist in the app at all).
  Account was added 2026-11-29: it calls the new `account` action
  in webapp-api (live iVAS GET /account, older-docs endpoint); a
  404 from iVAS is returned as `ivas_no_account` and shown honestly
  in the app instead of faking account info.
  No dead buttons: each handler calls a real webapp-api action
  (numbers/range, search, stats, live, balance, account, webhook,
  or the help panel for support). SUPPORT shows a direct link to
  message the admin @Dark_Error_69 (https://t.me/Dark_Error_69);
  the bot's /help text carries the same admin contact.
- Secret scan clean: no real `sk_live_` value, bot token, or `whsec_`
  value in webapp/, webapp-api, or the changed files.
- NOT live-tested yet: GitHub Pages serving the page, webapp-api
  deploy, BotFather Menu Button, and a real SMS in the Mini App's
  2FA ONLINE view.
