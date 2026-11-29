# Deploy — Supabase-only bot (NO Render)

Status when written (2026-11-29): the code is complete and code-checked,
but NOTHING here is live yet. The live bot is still the old Render
long-polling service (ivas-telegram-bot-opde, commit 09ee892). Do the
steps in order. Do NOT put any secret in chat, code, or logs.

## Why

Render Free spins the service down after 15 minutes idle. On
2026-11-29 the bot died at 17:55 Dhaka and stayed dead until a manual
restart at 18:09; a fresh /start then took 115 seconds. Supabase Edge
Functions are serverless: they wake in ~1-3 s and never sleep for 15
minutes, and they are free inside the Supabase free tier. After this
deploy, a command flows:

```
Telegram user -> POST https://iypahipohifnfikdvojf.supabase.co/functions/v1/telegram-bot
  -> Supabase tables (bot_users / user_ivas_keys / messages /
     number_snapshots / webhook_tokens / bot_state)
  -> iVAS API (Bearer, that user's key only, GET only)
  -> Telegram sendMessage back to that user only
```

Expected time per command: **2-5 seconds warm, ~10 seconds on a cold
start**. No 15-minute sleep, no 115-second reply. Incoming SMS still
arrive through the existing `ivas-webhook` function (5-20 s), unchanged.

## 0. What is live right now

- Render: ivas-telegram-bot-opde, Deploy dep-dc61bu6c6qcc73apa9sg
  (commit 09ee892), long-polling every ~10 s. LIVE but slow when asleep.
- Supabase Edge Function `ivas-webhook`: live and Active in the iVAS
  portal, test event HTTP 200 (2026-11-29 17:54 Dhaka).
- Supabase tables: bot_users, user_ivas_keys, messages,
  number_snapshots, webhook_tokens (5 tables). This deploy adds a 6th,
  `bot_state` (step 2).
- Admin: telegram_id 7052377724, status approved, iVAS key saved
  (encrypted) 2026-11-29 18:13. Do NOT regenerate the admin iVAS key
  or the bot token (starts 8954568509:).

## 1. Get the code on the laptop

The laptop already has the repo cloned at `~/ivas-telegram-bot`
(cloned 2026-11-29). Update it with the new files from this machine
(`supabase/functions/telegram-bot/index.ts`, `supabase/config.toml`,
`sql/schema.sql`, this file) — e.g. copy them over, or `git pull` if
the repo was pushed. The new function is at
`supabase/functions/telegram-bot/index.ts`.

## 2. Add the bot_state table (ivas-telegram-bot project ONLY)

Supabase Dashboard > project ivas-telegram-bot > SQL Editor > New
query > paste `sql/schema.sql` (the whole file is idempotent:
`CREATE TABLE IF NOT EXISTS`, `DROP POLICY IF EXISTS`) > Run.
Confirm no error. This adds `bot_state` (awaiting-key state — the old
Render bot kept it in memory, Edge Functions are stateless, so it now
lives in the database). The other 5 tables are untouched by the re-run.

## 3. Copy BOT_ENCRYPTION_KEY from Render (CRITICAL — read this first)

The saved iVAS keys in `user_ivas_keys` are Fernet-encrypted with the
key that lives in Render > service ivas-telegram-bot-opde >
Environment > `BOT_ENCRYPTION_KEY`.

- Copy that EXACT value into the Supabase secrets in step 5.
- Do NOT generate a new one. A different value makes every saved key
  unreadable (decryption fails with an HMAC mismatch) and every user
  — including the admin — must send their iVAS key again.
- Never paste the value in chat. Copy it straight from the Render
  dashboard into the `supabase secrets set` command on the laptop.

## 4. Deploy both Edge Functions (laptop terminal, repo root)

Supabase CLI 3.4.0 is already installed and logged in on the laptop
(2026-11-29). From `~/ivas-telegram-bot`:

```bash
supabase functions deploy telegram-bot --project-ref iypahipohifnfikdvojf
supabase functions deploy ivas-webhook --project-ref iypahipohifnfikdvojf
```

The second deploy re-deploys the SMS webhook with
`supabase/config.toml` (`verify_jwt = false` for both functions), so
the JWT-off setting survives future deploys. (It was already turned
off in the Dashboard on 2026-11-29 after the gateway returned 401.)
Confirm both functions appear in the Dashboard > Edge Functions list
with 0 errors.

## 5. Set the secrets (laptop terminal — one command, project level)

Supabase secrets are project-level: one `secrets set` covers both
functions. Fill in the `<...>` values locally; never paste them in chat:

```bash
supabase secrets set --project-ref iypahipohifnfikdvojf \
  TELEGRAM_BOT_TOKEN=<Fast Forward bot token from BotFather, starts 8954568509: — do NOT revoke it> \
  SUPABASE_URL=https://iypahipohifnfikdvojf.supabase.co \
  SUPABASE_SERVICE_ROLE_KEY=<Secret service_role key from Supabase Settings > API keys, NOT the Publishable key> \
  IVAS_WEBHOOK_SECRET=<the portal-generated whsec_ value from the iVAS Webhooks page — click Show next to Signing secret. NOT the old e22c... value; the portal generates its own secret and the old one fails with 'bad signature'> \
  BOT_ENCRYPTION_KEY=<EXACT value copied from Render env in step 3> \
  TELEGRAM_WEBHOOK_SECRET=<optional: one fresh random string, e.g. openssl rand -hex 32 — only if you also pass it to setWebhook in step 6> \
  WEBHOOK_BASE_URL=https://iypahipohifnfikdvojf.supabase.co/functions/v1/ivas-webhook \
  ADMIN_TELEGRAM_ID=7052377724
```

Note: `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are also
provided by Supabase as built-in Default secrets, but setting them
explicitly is harmless and keeps the function working if the defaults
change.

## 6. Point Telegram at Supabase (laptop terminal)

```bash
curl "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/setWebhook?url=https://iypahipohifnfikdvojf.supabase.co/functions/v1/telegram-bot"
```

If you set `TELEGRAM_WEBHOOK_SECRET` in step 5, add
`&secret_token=<that same value>` to the URL. Verify:

```bash
curl "https://api.telegram.org/bot<TELEGRAM_BOT_TOKEN>/getWebhookInfo"
```

It must show the Supabase URL and `pending_update_count` falling to 0
after a test message. Test in Telegram: /start must reply
"Welcome back, Admin! Fast Forward is ready." in seconds, then
/numbers (200 numbers, ALGERIA 7778), /live, /webhook.

## 7. STOP Render — only after step 6 works

Render Dashboard > service ivas-telegram-bot-opde > **Suspend Service**.
(This is the step that stops the slow bot. Do it AFTER the Supabase
bot answers, not before.)

Why it matters: as long as the Render service runs long-polling, it
calls Telegram `getUpdates` and fights the webhook — Telegram returns
409 Conflict to one of them and updates can be lost or answered twice.
Suspending stops the poller and the 10-second loop.

Verify after suspending: send /start again in Telegram — it must still
be answered in seconds, now by Supabase. Only then, optionally, delete
the Render service entirely. Keep `render.yaml` and `bot/*.py` in the
repo as a deprecated fallback (see below).

## 8. Rollback (if the Supabase bot ever fails)

1. `curl "https://api.telegram.org/bot<TOKEN>/deleteWebhook"`
2. Render Dashboard > service ivas-telegram-bot-opde > Resume Service
   (long-polling starts again; first reply can take ~50 s while it wakes).
3. The saved iVAS keys still work — the Python bot uses the same
   Fernet key and the same tables.

## What changes for users

- Nothing to re-do: same bot (@fastforward69_Bot), same commands,
  same approval flow, same personal webhook URLs. Saved iVAS keys keep
  working because the encryption key is the same.
- Commands answer in seconds instead of up to ~2 minutes.
- The old in-memory "waiting for key" state is now in `bot_state`,
  so it survives restarts.
- No background poller any more: /live and /search fetch fresh data
  from iVAS on demand; incoming SMS still arrive through the
  `ivas-webhook` function (5-20 s) and iVAS's own forwarding.

## Still needs the user / browser (after the code is deployed)

- Step 3: copy `BOT_ENCRYPTION_KEY` from Render env (browser).
- Step 5: the four secret values (BotFather token, Supabase service
  key, portal whsec_ secret, Render encryption key) — all read from
  already-logged-in dashboards, never pasted in chat.
- Step 7: suspend the Render service (browser).
- No real-SMS live test yet: the final proof is one real incoming SMS
  arriving in Telegram within seconds.
