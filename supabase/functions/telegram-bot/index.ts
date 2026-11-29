// Fast Forward — Telegram bot, Supabase-only (NO Render).
//
// This Edge Function IS the bot. Telegram sends every update to it
// through a webhook, it answers through the Telegram Bot API, and it
// calls the iVAS API live for the user who asked — nothing polls,
// nothing sleeps, nothing needs a server that stays awake.
//
// Flow of one command (typically 2-5 seconds warm, ~10s cold start):
//   Telegram user -> POST to this function (Telegram webhook)
//     -> Supabase tables (bot_users / user_ivas_keys / messages /
//        number_snapshots / webhook_tokens / bot_state)
//     -> iVAS API (Bearer, per-user key, GET only)
//     -> Telegram sendMessage back to that user only.
//
// Why this replaces the Render bot (bot/main.py, now DEPRECATED):
//   Render Free spins the service down after 15 minutes idle. On
//   2026-11-29 the bot died at 17:55 Dhaka and stayed dead until a
//   manual restart at 18:09; a fresh /start then took 115 seconds.
//   Supabase Edge Functions are serverless — they wake in ~1-3s and
//   never "spin down" for 15 minutes. The iVAS SMS webhook
//   (supabase/functions/ivas-webhook, untouched) already works this
//   way and is the fast path for incoming OTPs; this function is the
//   same idea for commands.
//
// Deploy (see DEPLOY-SUPABASE-ONLY.md for the exact steps):
//   supabase functions deploy telegram-bot --project-ref iypahipohifnfikdvojf
//   Secrets (project level, shared by both functions):
//     TELEGRAM_BOT_TOKEN, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
//     IVAS_WEBHOOK_SECRET (portal whsec_ value), BOT_ENCRYPTION_KEY
//     (SAME value as Render env — copy it, do not invent a new one,
//     or every saved iVAS key becomes unreadable),
//     TELEGRAM_WEBHOOK_SECRET (optional), WEBHOOK_BASE_URL,
//     ADMIN_TELEGRAM_ID=7052377724
//   Then set the Telegram webhook:
//     https://api.telegram.org/bot<TOKEN>/setWebhook?url=https://<ref>.supabase.co/functions/v1/telegram-bot
//   Then STOP (suspend) the Render service, or two bots fight over updates.
//
// Security:
//   * No secret is ever in this file, in a log, or echoed to a user.
//   * iVAS API keys are stored Fernet-encrypted (BOT_ENCRYPTION_KEY),
//     byte-compatible with the old Python bot (bot/crypto.py), so the
//     keys saved on 2026-11-29 keep working — no user must re-send.
//   * verify_jwt = false in supabase/config.toml: Telegram and iVAS
//     carry no Supabase JWT. Telegram requests are optionally checked
//     against TELEGRAM_WEBHOOK_SECRET (X-Telegram-Bot-Api-Secret-Token).
//   * Every user only ever sees their own data (telegram_id everywhere).

declare const Deno: {
  env: { get(key: string): string | undefined };
  serve: (handler: (req: Request) => Promise<Response> | Response) => void;
};

const TG_TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
const SB_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SB_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const ADMIN_ID = Number(Deno.env.get("ADMIN_TELEGRAM_ID") ?? "7052377724");
const WEBHOOK_BASE_URL = Deno.env.get("WEBHOOK_BASE_URL") ??
  "https://iypahipohifnfikdvojf.supabase.co/functions/v1/ivas-webhook";
const TG_WEBHOOK_SECRET = Deno.env.get("TELEGRAM_WEBHOOK_SECRET") ?? "";
const ENC_KEY_B64 = Deno.env.get("BOT_ENCRYPTION_KEY") ?? "";
// Mini App URL (GitHub Pages, see DEPLOY-MINIAPP.md). The web_app
// button in mainMenu() opens it. Telegram inline buttons cannot be
// coloured — the Mini App is a real HTML page, so its buttons can be.
const WEBAPP_URL = Deno.env.get("WEBAPP_URL") ??
  "https://hpelitebookg11newlaptop.github.io/ivas-telegram-bot/webapp/";

const IVAS_BASE = "https://www.ivasms.com/api/v1";
const IVAS_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const PAGE_SIZE = 10;

// ---------------------------------------------------------------------------
// Small utilities (pure — unit-tested)
// ---------------------------------------------------------------------------

function esc(text: unknown): string {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function b64urlDecode(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") +
    "===".slice(0, (4 - (s.length % 4)) % 4);
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

function b64urlEncode(bytes: Uint8Array): string {
  let bin = "";
  bytes.forEach((b) => {
    bin += String.fromCharCode(b);
  });
  // Keep the "=" padding: Python's Fernet (urlsafe_b64decode) rejects
  // unpadded tokens with "Incorrect padding", and real Fernet tokens
  // always carry it. ("=" is legal inside a URL query value.)
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_");
}

function hex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function extractOtp(text: string | null | undefined): string | null {
  if (!text) return null;
  const codes = text.match(/(?<!\d)\d{4,8}(?!\d)/g) ?? [];
  return codes.find((c) => c.length === 6) ?? codes[0] ?? null;
}

// ---------------------------------------------------------------------------
// Fernet — byte-compatible with Python `cryptography` Fernet (bot/crypto.py).
// Token layout: 0x80 || 8-byte BE timestamp || 16-byte IV || ciphertext
//   || 32-byte HMAC-SHA256. Key: 32 bytes, signing = first 16, AES = last 16.
// ---------------------------------------------------------------------------

async function hmacSha256(keyBytes: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, data));
}

// NOTE: WebCrypto's AES-CBC adds PKCS#7 padding on encrypt and removes
// it on decrypt by itself — do NOT pad/unpad manually here. (An earlier
// version did, and decryption of Python-made tokens failed with
// "bad padding" because the padding block had already been removed.)
async function fernetDecrypt(token: string, keyB64: string): Promise<string> {
  const key = b64urlDecode(keyB64);
  if (key.length !== 32) throw new Error("BOT_ENCRYPTION_KEY must be 32 bytes");
  const signingKey = key.slice(0, 16);
  const encKey = key.slice(16, 32);
  const raw = b64urlDecode(token);
  if (raw[0] !== 0x80) throw new Error("bad Fernet version");
  const sentHmac = raw.slice(raw.length - 32);
  const data = raw.slice(0, raw.length - 32);
  const expected = await hmacSha256(signingKey, data);
  if (hex(expected.buffer) !== hex(sentHmac.buffer)) {
    throw new Error("Fernet HMAC mismatch — wrong BOT_ENCRYPTION_KEY");
  }
  const iv = raw.slice(9, 25);
  const ciphertext = raw.slice(25, raw.length - 32);
  const aesKey = await crypto.subtle.importKey("raw", encKey, { name: "AES-CBC" }, false, ["decrypt"]);
  const plain = new Uint8Array(
    await crypto.subtle.decrypt({ name: "AES-CBC", iv }, aesKey, ciphertext),
  );
  return new TextDecoder().decode(plain);
}

async function fernetEncrypt(plainText: string, keyB64: string): Promise<string> {
  const key = b64urlDecode(keyB64);
  if (key.length !== 32) throw new Error("BOT_ENCRYPTION_KEY must be 32 bytes");
  const signingKey = key.slice(0, 16);
  const encKey = key.slice(16, 32);
  const iv = crypto.getRandomValues(new Uint8Array(16));
  const ts = Math.floor(Date.now() / 1000);
  const header = new Uint8Array(25);
  header[0] = 0x80;
  const view = new DataView(header.buffer);
  view.setUint32(1, Math.floor(ts / 0x100000000));
  view.setUint32(5, ts >>> 0);
  header.set(iv, 9);
  const aesKey = await crypto.subtle.importKey("raw", encKey, { name: "AES-CBC" }, false, ["encrypt"]);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt(
      { name: "AES-CBC", iv },
      aesKey,
      new TextEncoder().encode(plainText),
    ),
  );
  const payload = new Uint8Array(header.length + ciphertext.length);
  payload.set(header);
  payload.set(ciphertext, header.length);
  const sig = await hmacSha256(signingKey, payload);
  const out = new Uint8Array(payload.length + sig.length);
  out.set(payload);
  out.set(sig, payload.length);
  return b64urlEncode(out);
}

// ---------------------------------------------------------------------------
// Supabase — plain PostgREST over fetch (no external import, so the
// function stays self-contained and testable). Service-role key only.
// ---------------------------------------------------------------------------

async function sb(
  method: string,
  path: string,
  body: unknown = undefined,
  prefer?: string,
): Promise<unknown> {
  const headers: Record<string, string> = {
    apikey: SB_KEY,
    Authorization: `Bearer ${SB_KEY}`,
    "Content-Type": "application/json",
  };
  if (prefer) headers["Prefer"] = prefer;
  const res = await fetch(`${SB_URL}/rest/v1/${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`Supabase ${method} ${path} -> ${res.status}`);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

type Row = Record<string, unknown>;

async function getUser(telegramId: number): Promise<Row | null> {
  const rows = (await sb("GET", `bot_users?telegram_id=eq.${telegramId}&select=*`)) as Row[];
  return rows[0] ?? null;
}

async function upsertUser(
  telegramId: number,
  username: string | null,
  firstName: string | null,
): Promise<{ user: Row; created: boolean }> {
  const existing = await getUser(telegramId);
  if (existing) {
    await sb(
      "PATCH",
      `bot_users?telegram_id=eq.${telegramId}`,
      { username, first_name: firstName },
    );
    return { user: { ...existing, username, first_name: firstName }, created: false };
  }
  const rows = (await sb(
    "POST",
    "bot_users",
    { telegram_id: telegramId, username, first_name: firstName },
    "return=representation",
  )) as Row[];
  return { user: rows[0], created: true };
}

async function setStatus(
  telegramId: number,
  status: string,
  approvedBy?: number,
): Promise<void> {
  const values: Row = { status };
  if (status === "approved") {
    values["approved_by"] = approvedBy ?? null;
    values["approved_at"] = new Date().toISOString();
  }
  await sb("PATCH", `bot_users?telegram_id=eq.${telegramId}`, values);
}

async function getKeyEncrypted(telegramId: number): Promise<string | null> {
  const rows = (await sb(
    "GET",
    `user_ivas_keys?telegram_id=eq.${telegramId}&select=api_key_encrypted`,
  )) as Row[];
  return (rows[0]?.["api_key_encrypted"] as string) ?? null;
}

async function saveKey(telegramId: number, encryptedToken: string): Promise<void> {
  await sb(
    "POST",
    "user_ivas_keys?on_conflict=telegram_id",
    { telegram_id: telegramId, api_key_encrypted: encryptedToken },
    "resolution=merge-duplicates,return=representation",
  );
}

async function getOrCreateWebhookToken(telegramId: number): Promise<string> {
  const rows = (await sb(
    "GET",
    `webhook_tokens?telegram_id=eq.${telegramId}&select=token`,
  )) as Row[];
  if (rows[0]) return rows[0]["token"] as string;
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const token = b64urlEncode(bytes);
  await sb("POST", "webhook_tokens", { telegram_id: telegramId, token });
  return token;
}

// Awaiting-key state (the old bot kept this in memory; Edge Functions are
// stateless, so it lives in the bot_state table added to sql/schema.sql).
// If the table is missing (schema not re-run yet) the bot still works:
// a key-like message from an approved user with no saved key is accepted.
async function getAwaiting(telegramId: number): Promise<boolean> {
  try {
    const rows = (await sb(
      "GET",
      `bot_state?telegram_id=eq.${telegramId}&select=awaiting_key`,
    )) as Row[];
    return rows[0]?.["awaiting_key"] === true;
  } catch {
    return false;
  }
}

async function setAwaiting(telegramId: number, value: boolean): Promise<void> {
  try {
    await sb(
      "POST",
      "bot_state?on_conflict=telegram_id",
      { telegram_id: telegramId, awaiting_key: value },
      "resolution=merge-duplicates",
    );
  } catch {
    // Table missing — the no-key heuristic in handleTextMessage covers it.
  }
}

async function saveMessage(
  telegramId: number,
  ivasNumber: string,
  sender: string,
  body: string,
  receivedAt: string | null,
  otp: string | null,
  messageId: string,
): Promise<boolean> {
  try {
    await sb(
      "POST",
      "messages?on_conflict=message_id",
      {
        telegram_id: telegramId,
        ivas_number: ivasNumber,
        sender,
        body,
        received_at: receivedAt,
        otp,
        message_id: messageId || null,
      },
      "resolution=ignore-duplicates",
    );
    return true;
  } catch {
    return false;
  }
}

async function searchMessages(
  telegramId: number,
  query: string,
  limit = 10,
): Promise<Row[]> {
  const params = new URLSearchParams({
    telegram_id: `eq.${telegramId}`,
    select: "*",
    order: "received_at.desc",
    limit: String(limit),
    or: `(ivas_number.ilike.*${query}*,sender.ilike.*${query}*,body.ilike.*${query}*,otp.eq.${query})`,
  });
  return (await sb("GET", `messages?${params.toString()}`)) as Row[];
}

async function saveNumberSnapshot(telegramId: number, numbers: Row[]): Promise<void> {
  const rows = numbers
    .filter((n) => n["number"] || n["to"])
    .map((n) => ({
      telegram_id: telegramId,
      ivas_number: String(n["number"] ?? n["to"] ?? ""),
      range_name: String(n["range_name"] ?? n["range"] ?? ""),
      rate: (n["rate"] ?? n["rates"] ?? null) as number | null,
    }));
  if (!rows.length) return;
  await sb(
    "POST",
    "number_snapshots?on_conflict=telegram_id,ivas_number",
    rows,
    "resolution=merge-duplicates",
  );
}

async function getNumbersInRange(telegramId: number, rangeName: string): Promise<Row[]> {
  const params = new URLSearchParams({
    telegram_id: `eq.${telegramId}`,
    range_name: `eq.${rangeName}`,
    select: "*",
    order: "ivas_number",
  });
  return (await sb("GET", `number_snapshots?${params.toString()}`)) as Row[];
}

// ---------------------------------------------------------------------------
// iVAS API — read-only GET, Bearer auth (live-verified 2026-11-29:
// X-API-Key returns 401). Browser User-Agent is required: Cloudflare
// returns 403 Error 1010 for a non-browser UA. Tolerates both
// response shapes (bare list, or dict holding the list).
// ---------------------------------------------------------------------------

class IvasAuthError extends Error {}

function pickList(payload: unknown, ...keys: string[]): Row[] {
  if (Array.isArray(payload)) return payload.filter((x) => typeof x === "object" && x !== null) as Row[];
  if (payload && typeof payload === "object") {
    const obj = payload as Row;
    for (const key of keys) {
      if (Array.isArray(obj[key])) return obj[key] as Row[];
    }
    const data = obj["data"];
    if (data && typeof data === "object" && !Array.isArray(data)) {
      for (const key of keys) {
        if (Array.isArray((data as Row)[key])) return (data as Row)[key] as Row[];
      }
    }
    if (Array.isArray(data)) return data as Row[];
  }
  return [];
}

function msgKey(m: Row): string {
  for (const k of ["id", "message_id", "messageId"]) {
    if (m[k]) return String(m[k]);
  }
  return ["to", "number", "from", "sender", "body", "received_at"]
    .map((k) => String(m[k] ?? ""))
    .join("|");
}

const numOf = (m: Row): string => String(m["to"] ?? m["number"] ?? m["ivas_number"] ?? "");
const senderOf = (m: Row): string => String(m["from"] ?? m["sender"] ?? "");
const bodyOf = (m: Row): string => String(m["body"] ?? m["message"] ?? m["text"] ?? "");
const timeOf = (m: Row): string => String(m["received_at"] ?? m["created_at"] ?? m["date"] ?? "");

async function ivasGet(
  apiKey: string,
  path: string,
  params: Record<string, string | number | undefined> = {},
): Promise<unknown> {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined) qs.set(k, String(v));
  }
  const url = `${IVAS_BASE}${path}${qs.toString() ? `?${qs.toString()}` : ""}`;
  let delay = 2000;
  for (let attempt = 1; attempt <= 3; attempt++) {
    let res: Response;
    try {
      res = await fetch(url, {
        headers: {
          Authorization: `Bearer ${apiKey}`,
          Accept: "application/json",
          "User-Agent": IVAS_UA,
        },
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      if (attempt === 3) throw new Error("iVAS did not answer");
      await new Promise((r) => setTimeout(r, delay));
      delay *= 2;
      continue;
    }
    if (res.status === 401 || res.status === 403) {
      throw new IvasAuthError(`iVAS rejected the API key (${res.status})`);
    }
    if (res.status === 429) {
      const wait = Number(res.headers.get("Retry-After") ?? "") || delay / 1000;
      await new Promise((r) => setTimeout(r, Math.min(wait, 60) * 1000));
      delay *= 2;
      continue;
    }
    if (res.status >= 500) {
      if (attempt === 3) throw new Error(`iVAS server error ${res.status}`);
      await new Promise((r) => setTimeout(r, delay));
      delay *= 2;
      continue;
    }
    if (!res.ok) throw new Error(`iVAS HTTP ${res.status}`);
    return await res.json();
  }
  throw new Error("iVAS request failed");
}

async function ivasGetAllNumbers(apiKey: string): Promise<Row[]> {
  const out: Row[] = [];
  for (let page = 1; page <= 10; page++) {
    const payload = await ivasGet(apiKey, "/numbers", { range_name: undefined, per_page: 100, page });
    const batch = pickList(payload, "numbers", "data", "items", "results");
    if (!batch.length) break;
    out.push(...batch);
    if (batch.length < 100) break;
  }
  return out;
}

async function ivasGetMessages(apiKey: string, perPage = 10): Promise<Row[]> {
  const payload = await ivasGet(apiKey, "/messages", { per_page: perPage });
  return pickList(payload, "messages", "data", "items", "results");
}

async function ivasGetStatistics(
  apiKey: string,
  startDate: string,
  endDate: string,
): Promise<Row> {
  const payload = await ivasGet(apiKey, "/statistics", {
    start_date: startDate,
    end_date: endDate,
    group_by: "day",
  });
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const obj = payload as Row;
    if (obj["data"] && typeof obj["data"] === "object") return obj["data"] as Row;
    return obj;
  }
  return {};
}

// ---------------------------------------------------------------------------
// Telegram Bot API
// ---------------------------------------------------------------------------

async function tg(method: string, payload: Row): Promise<Row> {
  const res = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = (await res.json().catch(() => ({}))) as Row;
  return data;
}

// Premium button layout (NUMBER BOT style, adapted to Fast Forward).
//
// HONEST LIMIT — Telegram Bot API has NO coloured inline buttons:
// there is no colour, background, or style field for an
// InlineKeyboardButton. Any screenshot showing coloured buttons was
// made with a different client, an image, or editing — the Bot API
// cannot reproduce it. The premium look here comes from what Telegram
// DOES allow: a bold welcome card, emoji-prefixed labels, and a clean
// 2-column keyboard. Do not promise users coloured buttons.
//
// Button map (labels are new, the actions are unchanged):
//   📱 GET NUMBER     -> /numbers   (ranges + numbers)
//   🔍 Search Number  -> /search    (SMS history search)
//   📊 TRAFFIC        -> /stats     (last 7 days)
//   ⚡ 2FA ONLINE     -> /live      (latest SMS / OTPs)
//   💰 Balance        -> /balance   (last 30 days earnings)
//   🆘 SUPPORT        -> /help      (help + limits)
function mainMenu(): Row {
  return {
    inline_keyboard: [
      // Mini App — opens the coloured Web App (webapp/). The URL is
      // the GitHub Pages address from DEPLOY-MINIAPP.md.
      [
        { text: "🚀 Open App", web_app: { url: WEBAPP_URL } },
      ],
      [
        { text: "📱 GET NUMBER", callback_data: "menu:numbers" },
        { text: "🔍 Search Number", callback_data: "menu:search" },
      ],
      [
        { text: "📊 TRAFFIC", callback_data: "menu:stats" },
        { text: "⚡ 2FA ONLINE", callback_data: "menu:live" },
      ],
      [
        { text: "💰 Balance", callback_data: "menu:balance" },
        { text: "🆘 SUPPORT", callback_data: "menu:help" },
      ],
    ],
  };
}

async function sendMessage(chatId: number, text: string, markup?: Row): Promise<void> {
  await tg("sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    ...(markup ? { reply_markup: markup } : {}),
  });
}

async function editMessage(chatId: number, messageId: number, text: string, markup?: Row): Promise<void> {
  await tg("editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text,
    parse_mode: "HTML",
    ...(markup ? { reply_markup: markup } : {}),
  });
}

async function deleteMessage(chatId: number, messageId: number): Promise<void> {
  await tg("deleteMessage", { chat_id: chatId, message_id: messageId }).catch(() => undefined);
}

async function answerCallback(callbackId: string, text?: string): Promise<void> {
  await tg("answerCallbackQuery", {
    callback_query_id: callbackId,
    ...(text ? { text } : {}),
  });
}

// ---------------------------------------------------------------------------
// Welcome messages — same wording as the old Render bot
// ---------------------------------------------------------------------------

// Premium welcome card — same card for every user, then the text that
// fits them (new / returning / admin). The card mirrors the NUMBER BOT
// reference: a bold title, one line telling the user to choose below,
// and a "Premium OTP Service" tagline. Telegram renders bold + emoji;
// it does not render coloured buttons or a coloured card background.
const WELCOME_CARD =
  "✨ <b>Welcome to Fast Forward</b> ✨\n" +
  "Choose an option below to continue using the bot.\n" +
  "⚡ <b>Premium OTP Service</b>\n\n";

const WELCOME_NEW =
  WELCOME_CARD +
  "👋 Hello, and welcome! This bot connects to <b>your own iVAS account</b> " +
  "and brings your numbers and SMS straight to Telegram.\n\n" +
  "💬 <b>What you can do here:</b>\n" +
  "📱 Get numbers, grouped by range\n" +
  "📩 Get new SMS and OTPs forwarded to you live\n" +
  "🔍 Search your SMS history any time\n" +
  "📊 Check your stats and earnings\n\n" +
  "🔐 <b>Your data stays yours.</b> You only ever see your own numbers, " +
  "your own SMS and your own earnings — never anyone else's.\n\n" +
  "⏳ <b>One small step first:</b> this bot is private, so the admin has " +
  "to approve you before you can start. Your request has just been sent " +
  "to the admin. You will get a message here the moment you are approved.\n\n" +
  "💛 Thank you for joining Fast Forward!";

const WELCOME_BACK =
  WELCOME_CARD +
  "👋 Good to see you again! Your numbers, live SMS and stats are " +
  "waiting below.\n\n" +
  "🚀 Tap <b>Open App</b> for the coloured Mini App, or use the buttons below.\n\n" +
  "👇 Tap a button below to continue.";

const WELCOME_ADMIN =
  WELCOME_CARD +
  "👑 <b>Welcome back, Admin!</b> ✨\n\n" +
  "⚡ <b>Fast Forward</b> is ready.\n\n" +
  "You are the main admin of this bot. New users need your approval " +
  "before they can use it, and each approved user only ever sees " +
  "their own iVAS account.\n\n" +
  "💬 <b>Your tools:</b>\n" +
  "📱 GET NUMBER — your ranges and numbers\n" +
  "⚡ 2FA ONLINE — your latest SMS\n" +
  "🔍 Search Number — search your SMS history\n" +
  "📊 TRAFFIC — your earnings and top numbers\n" +
  "⚡ /webhook — your personal fast-OTP webhook URL\n\n" +
  "If your own iVAS API key is not saved yet, send it now as a " +
  "message — I will delete it after saving.\n\n" +
  "👇 Tap a button below to continue.";

const HELP_TEXT =
  "🤖 <b>iVAS Bot — help</b>\n\n" +
  "/numbers — your numbers, grouped by range. Tap a range to list it.\n" +
  "/live — your latest SMS.\n" +
  "/search &lt;number or text or OTP&gt; — search your saved SMS.\n" +
  "/stats — message counts and top-earning numbers (last 7 days).\n" +
  "/balance — your earnings total (from statistics).\n" +
  "/webhook — your personal fast-OTP webhook URL (5-20s).\n" +
  "/cancel — stop waiting for an API key.\n" +
  "/help — this help.\n\n" +
  "Limits: the bot cannot add or remove numbers. Adding is done by " +
  "iVAS, removing is done in the iVAS portal (Return button). " +
  "Fast OTPs arrive through the webhook (/webhook) and through " +
  "iVAS's own forwarding; /live and /search also fetch fresh data " +
  "from iVAS when you ask.";

// ---------------------------------------------------------------------------
// Per-update context: one object for messages and callback queries, so
// every handler works the same in both cases.
// ---------------------------------------------------------------------------

interface Ctx {
  userId: number;
  username: string | null;
  firstName: string | null;
  chatId: number;
  messageId?: number;
  callbackId?: string;
  reply: (text: string, markup?: Row) => Promise<void>;
  edit: (text: string, markup?: Row) => Promise<void>;
  answer: (text?: string) => Promise<void>;
}

function ctxFromMessage(msg: Row): Ctx {
  const from = (msg["from"] ?? {}) as Row;
  const chat = (msg["chat"] ?? {}) as Row;
  const userId = Number(from["id"]);
  const chatId = Number(chat["id"]);
  const messageId = Number(msg["message_id"]);
  return {
    userId,
    username: (from["username"] as string) ?? null,
    firstName: (from["first_name"] as string) ?? null,
    chatId,
    messageId,
    reply: (text, markup) => sendMessage(chatId, text, markup),
    edit: (text, markup) => sendMessage(chatId, text, markup),
    answer: () => Promise.resolve(),
  };
}

function ctxFromCallback(query: Row): Ctx {
  const from = (query["from"] ?? {}) as Row;
  const msg = (query["message"] ?? {}) as Row;
  const chat = (msg["chat"] ?? {}) as Row;
  const userId = Number(from["id"]);
  const chatId = Number(chat["id"]);
  const messageId = Number(msg["message_id"]);
  const callbackId = String(query["id"]);
  return {
    userId,
    username: (from["username"] as string) ?? null,
    firstName: (from["first_name"] as string) ?? null,
    chatId,
    messageId,
    callbackId,
    reply: (text, markup) => sendMessage(chatId, text, markup),
    edit: (text, markup) => editMessage(chatId, messageId, text, markup),
    answer: (text) => answerCallback(callbackId, text),
  };
}

const isAdmin = (id: number): boolean => id === ADMIN_ID;

async function isApproved(telegramId: number): Promise<boolean> {
  if (isAdmin(telegramId)) return true;
  const user = await getUser(telegramId);
  return user?.["status"] === "approved";
}

/** Decrypt this user's saved iVAS key, or null if there is none / it is unreadable. */
async function getIvasKey(telegramId: number): Promise<string | null> {
  const token = await getKeyEncrypted(telegramId);
  if (!token) return null;
  try {
    return await fernetDecrypt(token, ENC_KEY_B64);
  } catch {
    return null;
  }
}

/** Shared guard: approved user + saved key. Replies with the reason when it fails. */
async function requireKey(ctx: Ctx): Promise<string | null> {
  if (!(await isApproved(ctx.userId))) {
    await ctx.reply("⏳ Please wait for admin approval first. Use /start.");
    return null;
  }
  const key = await getIvasKey(ctx.userId);
  if (!key) {
    await setAwaiting(ctx.userId, true);
    await ctx.reply(
      "🔑 I do not have your iVAS API key yet.\n\n" +
        "Send it as a message now (I will delete it after saving). " +
        "Get it from: iVAS portal > Developer API > Generate key.",
    );
    return null;
  }
  return key;
}

function formatMessageRow(m: Row): string {
  const number = numOf(m);
  const sender = senderOf(m);
  const body = bodyOf(m);
  const when = timeOf(m);
  const otp = extractOtp(body);
  const otpLine = otp ? `\n🔑 <b>OTP: <code>${esc(otp)}</code></b>` : "";
  return (
    `📩 <b>${esc(number)}</b>\n` +
    `From: ${esc(sender)}\n` +
    `Time: ${esc(when)}\n` +
    `${esc(body)}${otpLine}`
  );
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

async function cmdStart(ctx: Ctx): Promise<void> {
  const { user, created } = await upsertUser(ctx.userId, ctx.username, ctx.firstName);
  if (isAdmin(ctx.userId)) {
    await setStatus(ctx.userId, "approved", ctx.userId);
    await setAwaiting(ctx.userId, true);
    await ctx.reply(WELCOME_ADMIN, mainMenu());
    return;
  }
  const status = user["status"] as string;
  if (status === "approved") {
    await ctx.reply(WELCOME_BACK, mainMenu());
  } else if (status === "blocked") {
    await ctx.reply("🚫 Your access to this bot has been blocked by the admin.");
  } else {
    await ctx.reply(WELCOME_NEW);
    // Notify the admin only once per request: only when the row was
    // just created (the old bot used in-memory state for this; the
    // Edge Function is stateless, so "just created" is the signal).
    if (created) {
      const name = esc(ctx.firstName ?? ctx.username ?? String(ctx.userId));
      await sendMessage(
        ADMIN_ID,
        "🔔 <b>New bot user needs approval</b>\n\n" +
          `Name: ${name}\n` +
          `Username: @${esc(ctx.username ?? "-")}\n` +
          `Telegram ID: <code>${ctx.userId}</code>`,
        {
          inline_keyboard: [[
            { text: "✅ Approve", callback_data: `approve:${ctx.userId}` },
            { text: "❌ Reject", callback_data: `reject:${ctx.userId}` },
          ]],
        },
      ).catch(() => undefined);
    }
  }
}

async function cmdHelp(ctx: Ctx): Promise<void> {
  await ctx.reply(HELP_TEXT, mainMenu());
}

async function cmdCancel(ctx: Ctx): Promise<void> {
  await setAwaiting(ctx.userId, false);
  await ctx.reply("Cancelled. Use /help to see the commands.");
}

async function cmdNumbers(ctx: Ctx): Promise<void> {
  const key = await requireKey(ctx);
  if (!key) return;
  await ctx.reply("📱 Fetching your numbers…");
  let numbers: Row[];
  try {
    numbers = await ivasGetAllNumbers(key);
  } catch (e) {
    if (e instanceof IvasAuthError) {
      await setAwaiting(ctx.userId, true);
      await ctx.reply("⚠️ iVAS rejected your API key (401/403). Please send a new key.");
    } else {
      await ctx.reply("⚠️ iVAS did not answer. Please try again in a minute.");
    }
    return;
  }
  if (!numbers.length) {
    await ctx.reply("You have no numbers allocated yet. iVAS allocates numbers.");
    return;
  }
  await saveNumberSnapshot(ctx.userId, numbers).catch(() => undefined);
  const ranges = new Map<string, number>();
  for (const n of numbers) {
    const name = String(n["range_name"] ?? n["range"] ?? "Unknown");
    ranges.set(name, (ranges.get(name) ?? 0) + 1);
  }
  const buttons = [...ranges.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([name, count]) => [
      { text: `${name} (${count})`, callback_data: `rng:${name}:0` },
    ]);
  await ctx.reply(
    `📱 You have <b>${numbers.length}</b> numbers in <b>${ranges.size}</b> ranges.\nTap a range to see its numbers:`,
    { inline_keyboard: buttons },
  );
}

async function cmdLive(ctx: Ctx): Promise<void> {
  const key = await requireKey(ctx);
  if (!key) return;
  let msgs: Row[];
  try {
    msgs = await ivasGetMessages(key, 10);
  } catch (e) {
    if (e instanceof IvasAuthError) {
      await setAwaiting(ctx.userId, true);
      await ctx.reply("⚠️ iVAS rejected your API key (401/403). Please send a new key.");
    } else {
      await ctx.reply("⚠️ iVAS did not answer. Please try again in a minute.");
    }
    return;
  }
  if (!msgs.length) {
    await ctx.reply("No SMS yet today. New SMS will appear here.");
    return;
  }
  for (const m of msgs) {
    await saveMessage(
      ctx.userId,
      numOf(m),
      senderOf(m),
      bodyOf(m),
      timeOf(m) || null,
      extractOtp(bodyOf(m)),
      msgKey(m),
    );
  }
  await ctx.reply(
    "💬 <b>Latest SMS</b>\n\n" + msgs.slice(0, 10).map(formatMessageRow).join("\n\n"),
  );
}

async function cmdSearch(ctx: Ctx, queryText: string): Promise<void> {
  if (!(await isApproved(ctx.userId))) {
    await ctx.reply("⏳ Please wait for admin approval first. Use /start.");
    return;
  }
  const q = queryText.trim();
  if (!q) {
    await ctx.reply("Usage: /search <number or text or OTP>\nExample: /search 213777800001");
    return;
  }
  const rows = await searchMessages(ctx.userId, q, 10);
  if (!rows.length) {
    await ctx.reply(`No saved SMS found for “${esc(q)}” yet.`);
    return;
  }
  const lines = [`🔍 <b>Results for ${esc(q)}</b>`];
  for (const r of rows) {
    const otp = r["otp"] ? ` | OTP: <code>${esc(r["otp"])}</code>` : "";
    lines.push(
      `\n📩 <code>${esc(r["ivas_number"] ?? "")}</code> from ${esc(r["sender"] ?? "")}${otp}\n${esc(r["body"] ?? "")}`,
    );
  }
  await ctx.reply(lines.join("\n"));
}

async function cmdStats(ctx: Ctx): Promise<void> {
  const key = await requireKey(ctx);
  if (!key) return;
  const today = new Date();
  const start = new Date(today.getTime() - 7 * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
  let stats: Row;
  try {
    stats = await ivasGetStatistics(key, start, today.toISOString().slice(0, 10));
  } catch (e) {
    if (e instanceof IvasAuthError) {
      await setAwaiting(ctx.userId, true);
      await ctx.reply("⚠️ iVAS rejected your API key (401/403). Please send a new key.");
    } else {
      await ctx.reply("⚠️ iVAS did not answer. Please try again in a minute.");
    }
    return;
  }
  const lines = ["📊 <b>Stats — last 7 days</b>"];
  for (const k of ["total_messages", "messages", "total", "count"]) {
    if (k in stats) {
      lines.push(`Messages: <b>${esc(stats[k])}</b>`);
      break;
    }
  }
  for (const k of ["total_earnings", "earnings", "total_amount", "amount"]) {
    if (k in stats) {
      lines.push(`Earnings: <b>${esc(stats[k])}</b>`);
      break;
    }
  }
  const top = (stats["top_numbers"] ?? stats["best_earning_numbers"] ?? stats["top"] ?? []) as unknown;
  if (Array.isArray(top) && top.length) {
    lines.push("\n🏆 <b>Top earning numbers:</b>");
    for (const item of top.slice(0, 10)) {
      if (item && typeof item === "object") {
        const it = item as Row;
        lines.push(
          `• <code>${esc(it["number"] ?? it["to"] ?? "")}</code> — ${esc(it["earnings"] ?? it["amount"] ?? it["count"] ?? "")}`,
        );
      } else {
        lines.push(`• ${esc(item)}`);
      }
    }
  }
  if (lines.length === 1) lines.push("No statistics returned for this period yet.");
  lines.push("\n(Data comes from GET /statistics. Full detail is in the iVAS portal.)");
  await ctx.reply(lines.join("\n"));
}

async function cmdBalance(ctx: Ctx): Promise<void> {
  const key = await requireKey(ctx);
  if (!key) return;
  const today = new Date();
  const start = new Date(today.getTime() - 30 * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
  let stats: Row;
  try {
    stats = await ivasGetStatistics(key, start, today.toISOString().slice(0, 10));
  } catch (e) {
    if (e instanceof IvasAuthError) {
      await setAwaiting(ctx.userId, true);
      await ctx.reply("⚠️ iVAS rejected your API key (401/403). Please send a new key.");
    } else {
      await ctx.reply("⚠️ iVAS did not answer. Please try again in a minute.");
    }
    return;
  }
  const lines = ["💰 <b>Balance / earnings — last 30 days</b>"];
  let found = false;
  for (const k of ["total_earnings", "earnings", "total_amount", "amount"]) {
    if (k in stats) {
      lines.push(`Earnings: <b>${esc(stats[k])}</b>`);
      found = true;
      break;
    }
  }
  if (!found) lines.push("iVAS did not return an earnings total for this period.");
  lines.push(
    "\nNote: the current iVAS API docs have no /account endpoint, " +
      "so there is no live wallet-balance field to show. The exact " +
      "balance is in the iVAS portal dashboard.",
  );
  await ctx.reply(lines.join("\n"));
}

async function cmdWebhook(ctx: Ctx): Promise<void> {
  if (!(await isApproved(ctx.userId))) {
    await ctx.reply("⏳ Please wait for admin approval first. Use /start.");
    return;
  }
  let token: string;
  try {
    token = await getOrCreateWebhookToken(ctx.userId);
  } catch {
    await ctx.reply("⚠️ Could not create your webhook URL right now. Try again later.");
    return;
  }
  const url = `${WEBHOOK_BASE_URL}?token=${token}`;
  await ctx.reply(
    "⚡ <b>Fast OTP — your personal webhook</b>\n\n" +
      "This is the fastest way to get OTPs (about 5-20 seconds). " +
      "Set it up once in <b>your own</b> iVAS portal:\n\n" +
      "1️⃣ iVAS portal &gt; Developer &gt; Webhooks\n" +
      "2️⃣ Webhook URL — paste this (it is yours alone, do not share it):\n" +
      `<code>${esc(url)}</code>\n\n` +
      "3️⃣ Tick these events: <b>message.received</b>, " +
      "<b>number.assigned</b>, <b>number.removed</b>\n" +
      "4️⃣ Save. New SMS on your numbers will now reach you here " +
      "in seconds.\n\n" +
      "🔐 If this URL ever leaks, send /webhook again after asking " +
      "the admin to delete the old token — a fresh one will be made.\n\n" +
      "Without the webhook, OTPs still arrive through iVAS's own " +
      "forwarding and through /live (fresh iVAS check on demand).",
  );
}

// ---------------------------------------------------------------------------
// Callback queries + plain-text messages
// ---------------------------------------------------------------------------

async function onApprovalButton(ctx: Ctx, data: string): Promise<void> {
  await ctx.answer();
  if (!isAdmin(ctx.userId)) {
    await ctx.edit("🚫 Only the main admin can approve users.");
    return;
  }
  const [action, userIdS] = data.split(":");
  const targetId = Number(userIdS);
  if (action === "approve") {
    await setStatus(targetId, "approved", ctx.userId);
    await ctx.edit(`✅ Approved user <code>${targetId}</code>.`);
    await sendMessage(
      targetId,
      "🎉 <b>You are approved — welcome to Fast Forward!</b> ✨\n\n" +
        "⚡ You are in! Now let us connect <b>your own iVAS account</b>.\n\n" +
        "🔑 Send me your own iVAS API key as a message.\n" +
        "How to get it: iVAS portal &gt; Developer API &gt; " +
        "Generate key (it is shown only once — save it).\n\n" +
        "🔐 I will delete your message after saving the key, " +
        "and I will never show the key back to anyone.\n" +
        "Send /cancel if you change your mind.",
    ).catch(() => undefined);
    await setAwaiting(targetId, true);
  } else {
    await setStatus(targetId, "blocked");
    await ctx.edit(`❌ Rejected user <code>${targetId}</code>.`);
    await sendMessage(targetId, "🚫 Your request was not approved by the admin.").catch(
      () => undefined,
    );
  }
}

async function onRangeButton(ctx: Ctx, data: string): Promise<void> {
  await ctx.answer();
  if (!(await isApproved(ctx.userId))) {
    await ctx.edit("⏳ Please wait for admin approval first.");
    return;
  }
  const [, rangeName, pageS] = data.split(":");
  let page = Number(pageS) || 0;
  const rows = await getNumbersInRange(ctx.userId, rangeName);
  if (!rows.length) {
    await ctx.edit("No numbers saved for that range yet. Run /numbers first.");
    return;
  }
  const totalPages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  page = Math.max(0, Math.min(page, totalPages - 1));
  const chunk = rows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  const lines = [`📱 <b>${esc(rangeName)}</b> — page ${page + 1}/${totalPages}`];
  for (const r of chunk) lines.push(`<code>${esc(r["ivas_number"])}</code>`);
  const nav: Row[] = [];
  if (page > 0) nav.push({ text: "⬅️ Prev", callback_data: `rng:${rangeName}:${page - 1}` });
  if (page < totalPages - 1) {
    nav.push({ text: "Next ➡️", callback_data: `rng:${rangeName}:${page + 1}` });
  }
  const keyboard: Row[][] = [];
  if (nav.length) keyboard.push(nav);
  keyboard.push([{ text: "⬅️ All ranges", callback_data: "menu:numbers" }]);
  await ctx.edit(lines.join("\n"), { inline_keyboard: keyboard });
}

async function onMenuButton(ctx: Ctx, data: string): Promise<void> {
  await ctx.answer();
  const action = data.split(":")[1];
  if (action === "numbers") await cmdNumbers(ctx);
  else if (action === "live") await cmdLive(ctx);
  else if (action === "stats") await cmdStats(ctx);
  else if (action === "balance") await cmdBalance(ctx);
  else if (action === "help") await cmdHelp(ctx);
  else if (action === "search") {
    await ctx.edit("Send: /search <number or text or OTP>\nExample: /search 213777800001");
  }
}

/** Plain text: an iVAS API key being sent, or a stray message. */
async function handleTextMessage(ctx: Ctx, text: string, messageId?: number): Promise<void> {
  const awaiting = await getAwaiting(ctx.userId);
  const hasKey = (await getKeyEncrypted(ctx.userId)) !== null;
  // Accept a key when the bot is waiting for one, when an approved user
  // has no key yet, or when the text is shaped like an iVAS key.
  const looksKey = text.length >= 20 && /^[A-Za-z0-9_\-.:]+$/.test(text);
  if (!awaiting && !(!hasKey && (await isApproved(ctx.userId))) && !looksKey) {
    await ctx.reply(
      "I did not understand that. Use /help to see what I can do, or /start to begin.",
    );
    return;
  }
  if (!(await isApproved(ctx.userId))) {
    await setAwaiting(ctx.userId, false);
    await ctx.reply(WELCOME_NEW);
    return;
  }
  const key = text.trim();
  await setAwaiting(ctx.userId, false);
  // Delete the message that contains the key, so it is not left in chat.
  if (messageId) await deleteMessage(ctx.chatId, messageId);
  if (key.length < 20) {
    await setAwaiting(ctx.userId, true);
    await ctx.reply(
      "⚠️ That does not look like an iVAS API key (too short). Please try again: send your key as a message.",
    );
    return;
  }
  try {
    const encrypted = await fernetEncrypt(key, ENC_KEY_B64);
    await saveKey(ctx.userId, encrypted);
  } catch {
    await ctx.reply("⚠️ I could not save the key. Please try again later.");
    return;
  }
  await ctx.reply(
    "✅ Your iVAS API key is saved (encrypted).\n\n" +
      "Now try /numbers to see your ranges, or /live to see your latest SMS.",
    mainMenu(),
  );
}

// ---------------------------------------------------------------------------
// Dispatcher + HTTP entry point
// ---------------------------------------------------------------------------

async function handleUpdate(update: Row): Promise<void> {
  if (update["message"]) {
    const msg = update["message"] as Row;
    const text = String(msg["text"] ?? "");
    const ctx = ctxFromMessage(msg);
    if (text.startsWith("/")) {
      const [rawCmd, ...args] = text.slice(1).split(/\s+/);
      const cmd = rawCmd.split("@")[0];
      if (cmd === "start") await cmdStart(ctx);
      else if (cmd === "help") await cmdHelp(ctx);
      else if (cmd === "cancel") await cmdCancel(ctx);
      else if (cmd === "numbers") await cmdNumbers(ctx);
      else if (cmd === "live") await cmdLive(ctx);
      else if (cmd === "search") await cmdSearch(ctx, args.join(" "));
      else if (cmd === "stats") await cmdStats(ctx);
      else if (cmd === "balance") await cmdBalance(ctx);
      else if (cmd === "webhook") await cmdWebhook(ctx);
      else await ctx.reply("Unknown command. Use /help to see what I can do.");
    } else if (text) {
      await handleTextMessage(ctx, text, ctx.messageId);
    }
    return;
  }
  if (update["callback_query"]) {
    const query = update["callback_query"] as Row;
    const data = String(query["data"] ?? "");
    const ctx = ctxFromCallback(query);
    if (data.startsWith("approve:") || data.startsWith("reject:")) {
      await onApprovalButton(ctx, data);
    } else if (data.startsWith("rng:")) {
      await onRangeButton(ctx, data);
    } else if (data.startsWith("menu:")) {
      await onMenuButton(ctx, data);
    } else {
      await ctx.answer();
    }
  }
}

async function handler(req: Request): Promise<Response> {
  if (req.method === "GET") {
    return new Response(JSON.stringify({ ok: true, service: "telegram-bot" }), {
      headers: { "Content-Type": "application/json" },
    });
  }
  if (req.method !== "POST") {
    return new Response("method not allowed", { status: 405 });
  }
  // Telegram webhook secret (set as secret_token in setWebhook). If it is
  // configured, a request without the matching header is not from Telegram.
  if (TG_WEBHOOK_SECRET) {
    const got = req.headers.get("x-telegram-bot-api-secret-token") ?? "";
    if (got !== TG_WEBHOOK_SECRET) {
      return new Response("unauthorised", { status: 401 });
    }
  }
  let update: Row;
  try {
    update = (await req.json()) as Row;
  } catch {
    return new Response("bad json", { status: 400 });
  }
  try {
    await handleUpdate(update);
  } catch (e) {
    // Never fail the webhook with a 500: Telegram would retry the update.
    // The user already got (or will get) an error message from the handler.
    console.error("handleUpdate failed:", e instanceof Error ? e.message : String(e));
  }
  return new Response("ok", { status: 200 });
}

Deno.serve(handler);

export {
  handler,
  handleUpdate,
  extractOtp,
  fernetEncrypt,
  fernetDecrypt,
  esc,
  pickList,
  msgKey,
};
