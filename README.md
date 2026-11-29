# iVAS Telegram Bot — পাবলিক বট

এই বটটা সবার জন্য। নতুন কেউ বট Start করলে প্রথমে তোমার (অ্যাডমিনের)
অনুমতি লাগবে। তুমি Approve করলেই সে তার নিজের iVAS অ্যাকাউন্ট জুড়তে
পারবে। প্রত্যেকের নাম্বার, SMS আর আয় শুধু সেই দেখবে, অন্য কেউ দেখবে না।

অ্যাডমিন: আবিরুল ইসলাম আবির। বট: @fastforward69_Bot (Fast Forward) —
তুমি চাইলে এই বটটাই ব্যবহার করবা, নতুন বট বানাতে হবে না।

> **নতুন: বট এখন শুধু Supabase এ চলবে, Render এ না।**
> Render ফ্রি ১৫ মিনিট পর ঘুমিয়ে যেত, তাই ২০২৬-১১-২৯ এ বট ১৭:৫৫ এ
> বন্ধ হয়ে গিয়েছিল আর /start এর উত্তর আসতে ১১৫ সেকেন্ড লেগেছিল।
> নতুন বটটা Supabase Edge Function (`supabase/functions/telegram-bot`),
> ঘুমায় না, কমান্ডের উত্তর ২-৫ সেকেন্ডে আসে। ডেপ্লয়ের ধাপগুলো
> `DEPLOY-SUPABASE-ONLY.md` ফাইলে আছে। নিচের পুরনো Render এর ধাপগুলো
> আর ব্যবহার করো না — Render সার্ভিসটা বন্ধ (Suspend) করে দিতে হবে,
> নইলে দুইটা বট একসাথে উত্তর দেওয়ার চেষ্টা করবে।

---

## বোতামগুলো — প্রিমিয়াম লুক

বটের মেনুটা এখন NUMBER BOT এর মতো দেখতে, ২ কলামে ৬টা বড় বোতাম:

| বোতাম | কাজ |
|---|---|
| 📱 GET NUMBER | তোমার নাম্বার, রেঞ্জ অনুযায়ী (`/numbers`) |
| 🔍 Search Number | পুরনো SMS খোঁজা (`/search`) |
| 📊 TRAFFIC | গত ৭ দিনের হিসাব (`/stats`) |
| ⚡ 2FA ONLINE | নতুন SMS আর OTP দেখা (`/live`) |
| 💰 Balance | গত ৩০ দিনের আয় (`/balance`) |
| 🆘 SUPPORT | সাহায্য আর নিয়ম (`/help`) |

উপরে একটা কার্ড আসে: "Welcome to Fast Forward — Choose an option
below to continue using the bot. — Premium OTP Service"।

**সত্যি কথা:** Telegram এর বোতামে রং দেওয়া যায় না। Bot API তে
বোতামের রং, ব্যাকগ্রাউন্ড বা স্টাইলের কোনো অপশনই নাই — রঙিন বোতামের
স্ক্রিনশট অন্য কোনো অ্যাপ বা ছবি দিয়ে বানানো। তাই আমাদের বটে
রঙিন বোতাম আসবে না, কিন্তু বোল্ড কার্ড, ইমোজি আর পরিষ্কার ২ কলামের
লেআউট দিয়ে প্রিমিয়াম লুকটাই আসবে। বোতাম চাপলে আগের মতোই কাজ করবে।

---

## এই বট দিয়ে কী কী হবে

- নতুন SMS আসলে দ্রুত (webhook দিয়ে প্রায় ৫-২০ সেকেন্ডে) Telegram এ
  আসবে, OTP টা আলাদা করে দেখাবে। Webhook না বসালে poller দিয়ে
  প্রায় ১০ সেকেন্ডে আসবে, যখন সার্ভিস জেগে থাকে।
- `/numbers` লিখলে রেঞ্জ অনুযায়ী নাম্বার দেখাবে। রেঞ্জে চাপ দিলে ওই
  রেঞ্জের নাম্বারগুলো দেখাবে।
- `/search 213777800001` লিখলে পুরনো SMS খুঁজে দেখাবে।
- `/stats` লিখলে গত ৭ দিনের হিসাব আর সবচেয়ে বেশি আয়ের নাম্বার দেখাবে।
- `/balance` লিখলে গত ৩০ দিনের আয়ের হিসাব দেখাবে।

## যা হবে না (সত্যি কথা)

- বট দিয়ে নাম্বার **Add করা যাবে না**। iVAS এর API শুধু দেখার জন্য
  (GET only), Add করার কোনো অপশন নাই। পোর্টালেও Add বোতাম নাই,
  নাম্বার iVAS সিস্টেম থেকেই দেয়।
- বট দিয়ে নাম্বার **Remove / Return করা যাবে না**। ওটা iVAS পোর্টালে
  গিয়ে My numbers পেজে Return বোতাম চাপতে হবে।
- লাইভ SMS ১ সেকেন্ডে আসবে না। সবচেয়ে তাড়াতাড়ি হয় webhook দিয়ে
  (প্রায় ৫-২০ সেকেন্ড)। Webhook না থাকলে poller প্রতি ১০ সেকেন্ডে
  একবার চেক করে (একজন ইউজারের জন্য মিনিটে ৬টা রিকোয়েস্ট, iVAS
  এর লিমিট মিনিটে ৬০টার ভিতরে)। Render ফ্রি ১৫ মিনিট পর ঘুমিয়ে
  যায়, তাই ঘুমন্ত সার্ভিসে প্রথম মেসেজ আসতে ৫০ সেকেন্ডের মতো
  লাগতে পারে — webhook এই সমস্যাটা এড়ায়, কারণ webhook Render
  এর উপর নির্ভর করে না।

---

## ধাপে ধাপে ডেপ্লয় (ফোন দিয়ে করা যাবে)

### ধাপ ১: Supabase এ টেবিল বানাও

1. Supabase খোলো: https://supabase.com — **ivas-telegram-bot**
   প্রজেক্টটা খোলো। ভুল করে RedLife প্রজেক্টে যেও না।
2. বাম দিকে **SQL Editor** চাপো, তারপর **New query** চাপো।
3. এই ফোল্ডারের `sql/schema.sql` ফাইলটা পুরো কপি করে ওখানে বসাও।
4. **Run** চাপো। কোনো এরর না আসলে টেবিল হয়ে গেছে।

### ধাপ ২: Supabase এর key নাও

1. Supabase এ **Settings** (নিচে গিয়ার আইকন) চাপো।
2. **API keys** চাপো।
3. **service_role** key টা কপি করো (secret key)। এটা কাউকে দেখিও না।
4. URL টা কপি করো: `https://iypahipohifnfikdvojf.supabase.co`

### ধাপ ৩: BOT_ENCRYPTION_KEY বানাও

এটা একটা গোপন চাবি, ইউজারদের iVAS key এটা দিয়ে লক করা হয়।

1. ফোনে বা ল্যাপটপে এই কমান্ড চালাও (টার্মিনালে):
   `python3 -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"`
2. যেটা আসবে সেটা কপি করে নিরাপদ জায়গায় রাখো।
   **এটা হারালে সবাইকে আবার key দিতে হবে।**

### ধাপ ৪: iVAS এর API key

1. iVAS পোর্টাল খোলো: https://www.ivasms.com/portal/developer/api
2. **নতুন করে Generate করো না।** ২০২৬-১১-২৯ দুপুর ৩টা ১৯ এ
   একটা key আগেই বানানো আছে, আর তুমি বলেছো ওই key টা তোমার
   কাছে সেভ করা আছে। নতুন বানালে পুরনো key টা বাতিল হয়ে যাবে।
   তোমার কাছে সেভ করা key টাই Render এ বসাও।
3. **সত্যি কথা:** আগে তুমি Muse কে সিকিউর ভাবে একটা key দিয়েছিলে।
   ওই key টা আর ফেরত পাওয়া যাবে না, তাই তোমার নিজের সেভ করা
   কপিটাই ব্যবহার করতে হবে।

### ধাপ ৫: Render এ বট চালাও (ফ্রি, ল্যাপটপ বন্ধ থাকলেও চলবে)

1. https://render.com খোলো, GitHub দিয়ে লগইন করো।
2. **New → Web Service** চাপো।
3. এই প্রজেক্টের কোডটা GitHub এ আপলোড করো, তারপর Render এ ওই
   রিপো সিলেক্ট করো। (Render সরাসরি এই ফোল্ডার থেকে নিতে পারে না,
   GitHub এ দিতে হবে।)
4. Build Command: `pip install -r requirements.txt`
5. Start Command: `python -m bot.main`
6. **Environment** এ এইগুলো বসাও (একটা একটা করে):
   - `TELEGRAM_BOT_TOKEN` = BotFather থেকে পাওয়া Fast Forward
     বটের টোকেন। **চ্যাটে লিখে পাঠিও না।**
   - `ADMIN_TELEGRAM_ID` = `7052377724`
   - `SUPABASE_URL` = ধাপ ২ এর URL
   - `SUPABASE_SERVICE_KEY` = ধাপ ২ এর service_role key
   - `BOT_ENCRYPTION_KEY` = ধাপ ৩ এর key
   - `IVAS_API_KEY_ADMIN` = ধাপ ৪ এর key (তোমার নিজের key)
   - `POLL_INTERVAL_SECONDS` = `10`
   - `WEBHOOK_BASE_URL` =
     `https://iypahipohifnfikdvojf.supabase.co/functions/v1/ivas-webhook`
   - `CRON_SECRET` = যেকোনো লম্বা এলোমেলো লেখা (নিজে বানাও)
7. **Create Web Service** চাপো। ২-৩ মিনিট পর বট চালু হবে।
8. Render এর লগে `Starting in long-polling mode.` দেখলে বুঝবা
   বট চালু হয়েছে।

### ধাপ ৬: OTP কীভাবে দ্রুত আসবে (webhook আসল পথ, poller ব্যাকআপ)

লাইভ OTP এর আসল পথ হলো **webhook** (নিচে ধাপ ৮ দেখো), কারণ
webhook Render এর উপর নির্ভর করে না — iVAS নিজেই নতুন SMS
আসার সাথে সাথে Supabase এর ফাংশনকে পাঠায়, আর ফাংশনটি শুধু
ওই নাম্বারের মালিককে Telegram এ পাঠিয়ে দেয়।

দ্বিতীয় পথ হলো **poller**: সার্ভিস জেগে থাকলে প্রতি ১০ সেকেন্ডে
একবার চেক করে। Render ফ্রি ১৫ মিনিট কেউ না ডাকলে ঘুমিয়ে যায়,
এটা স্বাভাবিক, তাই poller একা ২৪ ঘণ্টা OTP দিতে পারবে না।

তৃতীয় পথ হলো **iVAS এর নিজের ফরওয়ার্ডিং**, অ্যাডমিনের
অ্যাকাউন্টে ওটা আগেই ON আছে।

UptimeRobot দিয়ে ৫ মিনিট পর পর জাগিয়ে রাখার চেষ্টা করো না —
মাসে প্রায় ৭২০ ঘণ্টা খরচ হবে, ফ্রি লিমিট ৭৫০ ঘণ্টার খুব কাছে,
আর Render যেকোনো সময় রিস্টার্ট করতে পারে। ২৪ ঘণ্টা জেগে
থাকার দাবি করো না, ওটা ফ্রিতে হবে না।

ঐচ্ছিক: cron-job.org (ফ্রি) দিয়ে দিনে কয়েকবার POST করো
`https://তোমার-render-নাম.onrender.com/poll-now`
হেডারে দাও `X-Cron-Secret: তোমার CRON_SECRET`।
এটা বটকে জাগাবে আর সাথে সাথে একবার চেক করাবে।

### ধাপ ৭: বট চেক করো

1. Telegram এ @fastforward69_Bot খোলো, `/start` পাঠাও।
2. তুমি অ্যাডমিন, তাই সাথে সাথে মেনু আসবে।
3. তোমার iVAS key যদি Render এ না বসিয়ে থাকো, বট চাইবে — key টা
   মেসেজে পাঠাও। বট মেসেজটা ডিলিট করে দেবে।
4. `/numbers` লিখে দেখো তোমার রেঞ্জ আসে কিনা।

### ধাপ ৮: নতুন ইউজার কীভাবে জুড়বে

1. নতুন কেউ বটে `/start` চাপবে।
2. তোমার কাছে Approve / Reject বোতাম আসবে।
3. তুমি Approve চাপলে বট তাকে তার iVAS API key চাইবে।
4. সে key পাঠালে তার অ্যাকাউন্ট জুড়ে যাবে। তার SMS শুধু সেই পাবে,
   তুমি পাবে না। তুমি চাইলে পরে তাকে Block করতে পারবা।
5. দ্রুত OTP পেতে সে বটে `/webhook` লিখে নিজের লিংক নেবে, আর
   নিজের iVAS পোর্টালে Developer > Webhooks এ ওই লিংক বসিয়ে
   message.received চালু করবে (উপরে Webhook অংশ দেখো)।

---

## Webhook দিয়ে দ্রুত OTP — এটাই আসল পথ (প্রত্যেক ইউজারের জন্য)

Poller এ ১০ সেকেন্ড লাগে, আর সার্ভিস ঘুমিয়ে থাকলে আরও দেরি হয়।
Webhook এ ৫-২০ সেকেন্ডে আসে, আর Render ঘুমিয়ে থাকলেও আসে।

### অ্যাডমিন একবার করবে (Edge Function চালু করা)

1. Supabase এ Edge Function বানাও: নাম `ivas-webhook`, এই ফোল্ডারের
   `supabase/functions/ivas-webhook/index.ts` ফাইলটা বসাও।
2. Function এর Secret এ বসাও: `TELEGRAM_BOT_TOKEN`,
   `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` আর
   `IVAS_WEBHOOK_SECRET` (যেকোনো লম্বা গোপন লেখা, নিজে বানাও)।
3. Function টা deploy করো। URL হবে:
   `https://iypahipohifnfikdvojf.supabase.co/functions/v1/ivas-webhook`

### প্রত্যেক ইউজার নিজে করবে (তাদের নিজের iVAS অ্যাকাউন্টে)

**Webhook প্রত্যেকের নিজের iVAS অ্যাকাউন্টে আলাদা করে বসাতে হয়,
একবার সবার জন্য বসানো যায় না।**

1. Telegram এ বটে `/webhook` লেখো। বট তোমার নিজের একটা লিংক দেবে,
   শেষে `?token=...` থাকবে। ওই লিংকটা শুধু তোমার, কাউকে দিও না।
2. তোমার নিজের iVAS পোর্টালে যাও: **Developer > Webhooks**।
3. Webhook URL এর জায়গায় ওই লিংকটা পুরো বসাও।
4. এই ইভেন্টগুলোতে টিক দাও: **message.received**,
   **number.assigned**, **number.removed**।
5. Webhook secret চাইলে `IVAS_WEBHOOK_SECRET` এর মানটা বসাও
   (অ্যাডমিন যেটা বানিয়েছে)।
6. **Save** চাপো। এখন থেকে তোমার নাম্বারে SMS আসলেই ৫-২০
   সেকেন্ডের মধ্যে বটে আসবে, শুধু তোমার কাছেই আসবে।

**সাবধান:** Webhook আর Poller একসাথে চালালে একই SMS দুইবার আসতে
পারে। ডাটাবেজে message_id দিয়ে ডাবল ঠেকানো আছে (একই মেসেজ
দুইবার সেভ হবে না, দুইবার ফরওয়ার্ডও হবে না), তবুও প্রথমে একটা
SMS দিয়ে চেক করে নিও।

---

## নতুন বট বানাতে চাইলে (ঐচ্ছিক)

Fast Forward বটটাই ব্যবহার করা ভালো, কারণ ওটার টোকেন আর ফরওয়ার্ডিং
আগেই সেট করা আছে। নতুন বট চাইলে:

1. Telegram এ @BotFather খোলো, `/newbot` পাঠাও।
2. নাম আর ইউজারনেম দাও (শেষে `bot` থাকতে হবে)।
3. যে টোকেন দেবে সেটা `TELEGRAM_BOT_TOKEN` এ বসাও।

---

## English deploy checklist

- [ ] Run `sql/schema.sql` in the **ivas-telegram-bot** Supabase project only (never RedLife).
- [ ] Copy Supabase URL + service_role key (Settings > API keys).
- [ ] Generate `BOT_ENCRYPTION_KEY` (Fernet) and store it safely.
- [ ] Use the admin iVAS API key you already saved (generated
      2026-11-29 15:19). Do NOT generate a new one — that would kill
      the saved key. A key submitted to Muse via the secure flow
      cannot be read back.
- [ ] Create a Render free Web Service, set all env vars from
      `.env.example`, deploy, check the log for long-polling mode.
- [ ] Deploy the `ivas-webhook` Edge Function in Supabase and set
      its secrets (TELEGRAM_BOT_TOKEN, SUPABASE_URL,
      SUPABASE_SERVICE_ROLE_KEY, IVAS_WEBHOOK_SECRET).
- [ ] Optional: a cron-job.org job POSTing to `/poll-now` with
      `X-Cron-Secret` a few times a day (NOT every 5 minutes, and
      NOT UptimeRobot — 5-minute pings would use ~720h/month of the
      750h free allowance).
- [ ] Test as admin: `/start`, then `/numbers`, then `/live`, then
      `/webhook` to get your personal webhook URL.
- [ ] Test as a second user: `/start` → admin approves → user sends
      their own iVAS key → `/numbers` shows only their numbers →
      user sets their own webhook URL in their own iVAS portal.

## Honest limits (again, so nobody is surprised)

- iVAS API is read-only (GET only). The bot cannot add numbers and
  cannot remove/return numbers. Removal is in the iVAS portal only.
- Numbers are allocated by the iVAS system, not by the bot.
- Fast OTPs come from the webhook (5-20s) and from iVAS forwarding
  (already ON for the admin). The poller (10s) is only a fallback
  and only runs while the Render service is awake. A cold start
  after Render sleeps can take about a minute, and Render free
  cannot run 24 hours nonstop — do not promise that to users.
- Live-tested 2026-11-29: Telegram token works (getMe + a test
  message delivered) and the iVAS key works (GET /numbers, /messages,
  /statistics all returned). The bot is LIVE on Render and /start
  answers as admin. NOT tested live yet: the Edge Function webhook
  delivery with a real SMS, and the 10-second poller end to end.
  Supabase: the 4 tables were applied and the service key issue was
  fixed with GRANTs during deploy. See TESTS.md.

## Mini App (coloured buttons) — added 2026-11-29

Telegram inline buttons cannot be coloured (the Bot API has no
colour field), so the coloured UI lives in a Mini App — a static
web page opened inside Telegram from the bot.

- Page: `webapp/` (`index.html`, `styles.css`, `app.js`), hosted free
  on GitHub Pages: https://hpelitebookg11newlaptop.github.io/ivas-telegram-bot/webapp/
- Backend: `supabase/functions/webapp-api/index.ts` — validates
  Telegram `initData` server-side (HMAC with the bot token) on every
  request and returns only that user's own data. No secret is in the
  webapp code. No new tables.
- Buttons (real CSS colours, 8 menus — ONLY this bot's real menus):
  GET NUMBER blue, Search Number blue, TRAFFIC green, 2FA ONLINE
  blue, Balance blue, Webhook green, Account blue, SUPPORT blue
  (full width).
  The reference screenshot was only an example for the coloured
  look: its Refer and WITHDRAWAL menus are NOT in this bot (no
  referral system, no wallet/withdrawal), so they are not in the
  app at all. Each button does its real job: GET NUMBER → ranges
  and numbers, Search Number → SMS search, TRAFFIC → stats,
  2FA ONLINE → live SMS/OTP, Balance → earnings, Webhook → your
  personal fast-OTP webhook URL with Copy, Account → your iVAS
  account info (GET /account — older-docs endpoint; if the current
  API has no such endpoint the app says so honestly instead of
  faking it), SUPPORT → help, with a direct link to message the
  admin @Dark_Error_69 (https://t.me/Dark_Error_69).
- The bot's /start menu gained a `🚀 Open App` button (web_app).
- Deploy: see `DEPLOY-MINIAPP.md`. NOT live until GitHub Pages is
  enabled, webapp-api is deployed, and BotFather's Menu Button is set.
