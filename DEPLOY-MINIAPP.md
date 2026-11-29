# Deploy — Telegram Mini App (coloured buttons)

Status when written (2026-11-29): the Mini App code is complete and
code-checked, but NOTHING here is live yet. The live bot is still the
Supabase-only bot (telegram-bot Edge Function, commit 191d6b4) with
its grey inline-keyboard buttons. Do the steps in order. Do NOT put
any secret in chat, code, or logs.

## Why a Mini App at all

Telegram's Bot API has **no coloured inline buttons** — there is no
colour, background, or style field for an `InlineKeyboardButton`.
The reference screenshot's blue/green/red buttons cannot be made
with the Bot API. A Mini App (Telegram Web App) is a real HTML page
opened inside Telegram, so its buttons CAN be coloured with CSS.
That is what this is: `webapp/index.html` + `styles.css` + `app.js`,
a static page with the screenshot's coloured look — but ONLY this
bot's real menus: GET NUMBER (blue), Search Number (blue),
TRAFFIC (green), 2FA ONLINE (blue), Balance (blue), Webhook
(green), Account (blue), SUPPORT (blue, full width). The screenshot was ONLY an
example for the colours; its Refer and WITHDRAWAL menus are NOT
copied — this bot has no referral system and no wallet/withdrawal,
so those buttons do not exist in the app.

## 0. What the Mini App is

- **Files:** `webapp/index.html`, `webapp/styles.css`, `webapp/app.js`
  (static, no build step, no framework).
- **Backend:** new Edge Function `supabase/functions/webapp-api/index.ts`.
  It validates Telegram `initData` server-side (HMAC with the bot
  token, `auth_date` within 24h) on EVERY request and returns only
  that user's own data. Actions: `me`, `numbers`, `range`, `live`,
  `search`, `stats`, `balance`, `account`, `webhook`. No new tables — it uses
  the existing 6 tables. No secret is in the webapp code.
- **Menus — only the bot's real ones (8):** GET NUMBER, Search
  Number, TRAFFIC, 2FA ONLINE, Balance, Webhook, Account, SUPPORT. Each
  button does its real job (see the button list above). Account calls
  live iVAS GET /account (older-docs endpoint — the current docs list
  only /numbers, /messages, /statistics); if iVAS answers 404 the app
  says so honestly instead of faking account info. Refer and
  WITHDRAWAL from the reference screenshot are NOT in the app:
  the screenshot was only an example for the coloured look, and
  this bot has no referral system and no wallet/withdrawal.
- **Bot change:** `supabase/functions/telegram-bot/index.ts`
  `mainMenu()` gained a top row: `🚀 Open App` (a `web_app` button
  pointing at the GitHub Pages URL below). The old inline buttons
  still work exactly as before.

## 1. Get the code into GitHub

Upload these files to https://github.com/hpelitebookg11newlaptop/ivas-telegram-bot
(Add file > Upload files), commit message
`Mini App: coloured Web App + webapp-api backend`:

- webapp/index.html (NEW)
- webapp/styles.css (NEW)
- webapp/app.js (NEW)
- supabase/functions/webapp-api/index.ts (NEW)
- supabase/config.toml (MODIFIED: `[functions.webapp-api] verify_jwt = false`)
- supabase/functions/telegram-bot/index.ts (MODIFIED: Open App button)
- .env.example (MODIFIED: WEBAPP_URL)
- DEPLOY-MINIAPP.md (NEW, this file)

## 2. Turn on GitHub Pages (free hosting for the static page)

1. GitHub repo > **Settings** > **Pages**.
2. **Build and deployment** > Source: **Deploy from a branch**.
3. Branch: **main**, Folder: **/ (root)**. Save.
4. Wait 1–2 minutes. Open this URL in a browser — it must show the
   Mini App page (dark card, coloured buttons):
   `https://hpelitebookg11newlaptop.github.io/ivas-telegram-bot/webapp/`
   A 404 here means Pages has not finished yet — wait and retry.
   (GitHub Pages serves the whole repo, so `/webapp/index.html`
   is reachable at that URL.)

## 3. Deploy the webapp-api Edge Function

No new tables are needed — skip the SQL step. Deploy the function
in the Supabase Dashboard (project ivas-telegram-bot ONLY,
iypahipohifnfikdvojf), the same way telegram-bot was deployed:
**Edge Functions > Deploy a new function > Via Editor**, name
`webapp-api`, paste `supabase/functions/webapp-api/index.ts`,
Deploy. Or from the laptop terminal (repo root, Supabase CLI
already installed and logged in):

```bash
supabase functions deploy webapp-api --project-ref iypahipohifnfikdvojf
```

Then check the function's **Settings** tab: **Verify JWT with legacy
secret must be OFF** (the Mini App carries no Supabase JWT — it
authenticates with Telegram initData). Verify the health endpoint in
a browser — it must return `{"ok": true, "service": "webapp-api"}`:

`https://iypahipohifnfikdvojf.supabase.co/functions/v1/webapp-api`

## 4. Secrets — nothing new to invent

The function reads the SAME project secrets the telegram-bot
function already uses (Edge Functions > Secrets). Check they are
all present — do NOT generate new values:

- `TELEGRAM_BOT_TOKEN` — BotFather token, starts 8954568509: (already set)
- `SUPABASE_URL` + `SUPABASE_SERVICE_ROLE_KEY` — Supabase built-in
  Default secrets (already provided; custom names cannot start with
  `SUPABASE_`, so do not try to add them as custom secrets)
- `BOT_ENCRYPTION_KEY` — the exact value copied from Render env on
  2026-11-29 (already set; a different value breaks every saved key)
- `WEBHOOK_BASE_URL` — `https://iypahipohifnfikdvojf.supabase.co/functions/v1/ivas-webhook` (already set)
- `ADMIN_TELEGRAM_ID` — `7052377724` (already set)
- `WEBAPP_URL` — optional. The code defaults to the GitHub Pages URL
  above, so set it only if the Pages URL is different.

## 5. Redeploy telegram-bot (so the Open App button appears)

The `mainMenu()` change in step 1 only goes live when the function
is redeployed. Dashboard: Edge Functions > telegram-bot > Code tab >
paste the updated `supabase/functions/telegram-bot/index.ts` >
**Deploy updates**. Or from the laptop terminal:

```bash
supabase functions deploy telegram-bot --project-ref iypahipohifnfikdvojf
```

## 6. BotFather — Menu Button (so the app opens from the bot's menu)

1. Telegram > @BotFather > `/mybots` > **Fast Forward** >
   **Bot Settings** > **Menu Button** > **Configure Menu Button**.
2. Button text: `Open App`
3. Web App URL: `https://hpelitebookg11newlaptop.github.io/ivas-telegram-bot/webapp/`
4. Save. (This is the button Telegram shows at the bottom-left of
   the chat, next to the message box.)

## 7. Live test (in Telegram, @fastforward69_Bot)

1. Send `/start` — the reply must now show **🚀 Open App** as the
   first button, above GET NUMBER.
2. Tap **Open App** — the Mini App must open, show your name, and
   show the coloured buttons (blue / green — no red button, since
   the reference's red WITHDRAWAL was only an example).
3. Tap **GET NUMBER** — your ranges must appear in seconds
   (200 numbers, ALGERIA 7778 for the admin).
4. Tap a range — its numbers list, with a Copy button per number.
5. Tap **2FA ONLINE** — latest SMS (or "No SMS yet today").
6. Tap **Search Number**, type part of a number — results appear.
7. Tap **TRAFFIC** and **Balance** — stats/earnings appear.
8. Tap **Webhook** — your personal fast-OTP webhook URL appears,
   with a Copy button.
9. Tap **Account** — your iVAS account info appears (or the honest
   note that iVAS has no /account endpoint in the current docs).
10. Tap **SUPPORT** — help text with a direct link to message the
    admin @Dark_Error_69 (https://t.me/Dark_Error_69) and a link
    back to the bot.
11. Confirm there is NO Refer button and NO WITHDRAWAL button
    anywhere in the app — those were example menus only.
12. In the bot chat, tap **👤 Account** and send `/account` — same
    account info (or the same honest note) as in the Mini App.

## 8. Troubleshooting

- **App shows "Open from Telegram":** it was opened in a browser,
  not from the bot. Open it from @fastforward69_Bot (Open App).
- **"invalid_init_data" / empty results:** close the app and reopen
  it from the bot — initData goes stale after 24h.
- **"waiting for admin approval":** the user has not been approved
  yet. Approve them from the admin's Approve button first.
- **"no iVAS key saved":** the user must send their iVAS key to the
  bot as a message first (the bot deletes it after saving).
- **GitHub Pages 404:** Pages takes 1–2 minutes after enabling;
  check Settings > Pages shows the site as live.
- **Function returns 401:** JWT verification is ON — turn it OFF
  in the function's Settings tab (step 3).

## 9. Rollback

- BotFather > Menu Button > remove it, and/or redeploy
  telegram-bot with the `web_app` row removed. The bot keeps
  working with its inline buttons exactly as before.
- The Mini App page can stay on GitHub Pages — it returns nothing
  without valid Telegram initData.

## Still needs the user / browser (after the code is deployed)

- Steps 2, 3, 5, 6 above (GitHub Pages, function deploy, BotFather).
- No real-SMS live test yet: the final proof is one real incoming
  SMS appearing in the Mini App's 2FA ONLINE view within seconds.
