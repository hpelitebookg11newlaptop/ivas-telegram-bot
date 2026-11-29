// Fast Forward — Mini App API (Telegram Web App backend).
//
// This Edge Function is the ONLY server the Mini App (webapp/)
// talks to. The Mini App is a static page hosted on GitHub Pages;
// it sends Telegram's `initData` with every request, and this
// function validates that initData server-side before returning
// ANY user data. Nothing in the webapp code can see another user's
// numbers, SMS, or key, and no secret lives in the webapp code.
//
// Auth — Telegram Web App initData validation (Telegram docs):
//   data_check_string = all initData pairs EXCEPT `hash`, sorted
//   alphabetically, joined as "key=value" with "\n" between pairs.
//   secret = HMAC-SHA256(key="WebAppData", msg=<bot token>)
//   hash   = HMAC-SHA256(key=secret, msg=data_check_string), hex.
//   The `user` field is JSON: {"id": 7052377724, "first_name": ...}.
//   `auth_date` must be within the last 24 hours, or the request
//   is rejected (a copied initData string goes stale fast).
//   Live finding 2026-11-29: web.telegram.org initData failed
//   BOTH the decoded and the raw form, so validateInitData tries
//   six forms (3 encodings x with/without the `signature` field)
//   and logs which one matched. See its comment for the diagnosis.
// A request that fails validation gets 401 and no data at all.
//
// What it serves (all per-user, by telegram_id from initData):
//   me       — approval status, has_key, first name, is_admin
//   numbers  — ranges with counts (live iVAS GET /numbers)
//   range    — numbers in one range, paginated (snapshots + live)
//   live     — latest SMS with OTPs highlighted (live iVAS)
//   search   — search saved SMS (messages table, this user only)
//   stats    — last 7 days statistics (live iVAS)
//   balance  — last 30 days earnings (live iVAS)
//   account  — account info (live iVAS GET /account — from the
//               older API docs; the current docs list only
//               /numbers, /messages, /statistics, so a 404 here
//               is reported honestly as ivas_no_account, not faked)
//   webhook  — the user's personal fast-OTP webhook URL
//
// Security:
//   * No secret is ever in this file, in a log, or in a response.
//     The raw iVAS key is decrypted in memory only, used for one
//     iVAS call, and never returned to the client.
//   * iVAS keys are Fernet-encrypted (BOT_ENCRYPTION_KEY), byte-
//     compatible with the Python bot and the telegram-bot function,
//     so keys saved on 2026-11-29 keep working.
//   * verify_jwt = false in supabase/config.toml: the Mini App
//     carries no Supabase JWT; initData is the credential.
//   * CORS is open (the page is served from GitHub Pages), but
//     every request still needs valid initData — an open origin
//     without initData gets nothing.
//
// Deploy (see DEPLOY-MINIAPP.md for the exact steps):
//   supabase functions deploy webapp-api --project-ref iypahipohifnfikdvojf
//   Secrets (project level, shared with telegram-bot / ivas-webhook):
//     TELEGRAM_BOT_TOKEN, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
//     BOT_ENCRYPTION_KEY (SAME value as Render env — copy it, do not
//     invent a new one), WEBHOOK_BASE_URL, ADMIN_TELEGRAM_ID=7052377724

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
const ENC_KEY_B64 = Deno.env.get("BOT_ENCRYPTION_KEY") ?? "";

const IVAS_BASE = "https://www.ivasms.com/api/v1";
const IVAS_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
const PAGE_SIZE = 50;
const INITDATA_MAX_AGE_SECONDS = 24 * 60 * 60;

// ---------------------------------------------------------------------------
// Small utilities (pure — unit-tested)
// ---------------------------------------------------------------------------

function hex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function hmacSha256(keyBytes: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, data));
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
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_");
}

export function extractOtp(text: string | null | undefined): string | null {
  if (!text) return null;
  const codes = text.match(/(?<!\d)\d{4,8}(?!\d)/g) ?? [];
  return codes.find((c) => c.length === 6) ?? codes[0] ?? null;
}

// ---------------------------------------------------------------------------
// Telegram initData validation
// ---------------------------------------------------------------------------

export interface InitDataUser {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
}

export interface ValidatedInitData {
  user: InitDataUser;
  authDate: number;
  /** Which data_check_string form matched (logged so we learn what
   * Telegram Web actually uses). 0 = decoded excl signature,
   * 1 = decoded incl signature, 2 = raw excl signature,
   * 3 = raw incl signature, 4 = decodeURIComponent excl signature,
   * 5 = decodeURIComponent incl signature. */
  matchedVariant?: number;
  /** Key names present in the initData (names only, never values). */
  fields?: string[];
}

/** Safe inspection of an initData string: key names only, no values,
 * no token. Used only for the 401 debug payload and log lines. */
export function inspectInitData(initData: string): { fields: string[]; hasHash: boolean; hasUser: boolean; authDate: string | null } {
  const fields: string[] = [];
  try {
    for (const part of initData.split("&")) {
      const eq = part.indexOf("=");
      if (eq < 0) continue;
      fields.push(part.slice(0, eq));
    }
  } catch { /* ignore */ }
  let hasHash = false;
  let hasUser = false;
  let authDate: string | null = null;
  try {
    const p = new URLSearchParams(initData);
    hasHash = !!p.get("hash");
    hasUser = !!p.get("user");
    authDate = p.get("auth_date");
  } catch { /* ignore */ }
  return { fields, hasHash, hasUser, authDate };
}

/**
 * Validate a Telegram Web App initData string.
 * Returns the user on success, or null when the hash does not match,
 * the data is malformed, or auth_date is older than 24h.
 * `nowSeconds` is injectable so tests can control the clock.
 *
 * DIAGNOSIS (2026-11-29, live 401s from Telegram Web):
 * The token is proven correct — telegram-bot reads the SAME project
 * secret TELEGRAM_BOT_TOKEN and sends messages fine all day, and
 * the health check reports token_len 46. The HMAC code is proven
 * correct too (synthetic test vectors pass for both the decoded
 * and the raw form). Yet web.telegram.org initData failed BOTH
 * forms ("hash mismatch (both decoded and raw forms tried)" in
 * the logs, fresh auth_date, app.js sends tg.initData verbatim).
 * So the hash Telegram Web computed must use a data_check_string
 * form we had not tried yet. The remaining plausible differences:
 *   (a) the `signature` field (present in web.telegram.org
 *       initData) is INCLUDED in the hashed pairs, not excluded;
 *   (b) values are decoded with decodeURIComponent per pair,
 *       which — unlike URLSearchParams — does NOT turn a literal
 *       "+" into a space;
 *   (c) the received hash differs only in letter case.
 * This version therefore tries SIX forms (3 encodings x with /
 * without signature) and compares case-insensitively. A hash can
 * only match if Telegram computed it with the real bot token, so
 * trying more forms cannot let a forged initData through.
 * On success it logs which variant matched, so the next deploy
 * can keep just that form. On failure it logs only the field
 * NAMES and the variant count — never initData or the token.
 */
export async function validateInitData(
  initData: string,
  botToken: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<ValidatedInitData | null> {
  if (!initData || !botToken) {
    console.error("validateInitData: missing initData or bot token (token set: " + String(!!botToken) + ")");
    return null;
  }
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(initData);
  } catch {
    return null;
  }
  const receivedHashRaw = params.get("hash");
  const authDateRaw = params.get("auth_date");
  const userRaw = params.get("user");
  if (!receivedHashRaw || !authDateRaw || !userRaw) {
    console.error("validateInitData: missing field (hash: " + String(!!receivedHashRaw) + ", auth_date: " + String(!!authDateRaw) + ", user: " + String(!!userRaw) + ")");
    return null;
  }
  const receivedHash = receivedHashRaw.toLowerCase();
  const authDate = Number(authDateRaw);
  if (!Number.isFinite(authDate)) return null;
  // Reject stale initData (a copied string) and future-dated data.
  if (nowSeconds - authDate > INITDATA_MAX_AGE_SECONDS) {
    console.error("validateInitData: stale initData, age seconds: " + String(nowSeconds - authDate));
    return null;
  }
  if (authDate - nowSeconds > 300) {
    console.error("validateInitData: future auth_date, seconds ahead: " + String(authDate - nowSeconds));
    return null;
  }

  const secret = await hmacSha256(
    new TextEncoder().encode("WebAppData"),
    new TextEncoder().encode(botToken),
  );

  // All three encodings, each with and without the `signature` field.
  // Encoding 1 — URLSearchParams-decoded (Telegram docs example;
  // turns a literal "+" into a space).
  const decodedPairs: string[] = [];
  const decodedPairsWithSig: string[] = [];
  for (const [key, value] of params.entries()) {
    if (key === "hash") continue;
    if (key === "signature") {
      decodedPairsWithSig.push(`${key}=${value}`);
      continue;
    }
    decodedPairs.push(`${key}=${value}`);
    decodedPairsWithSig.push(`${key}=${value}`);
  }
  // Encoding 2 — raw, still percent-encoded as Telegram sent it.
  // Split on "&" (an encoded "&" inside a value is %26, so this
  // split is safe) and keep each pair as-is.
  const rawPairs: string[] = [];
  const rawPairsWithSig: string[] = [];
  for (const part of initData.split("&")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const key = part.slice(0, eq);
    if (key === "hash") continue;
    if (key === "signature") {
      rawPairsWithSig.push(part);
      continue;
    }
    rawPairs.push(part);
    rawPairsWithSig.push(part);
  }
  // Encoding 3 — decodeURIComponent per pair: decodes %XX but
  // keeps a literal "+" as "+" (URLSearchParams would make it a
  // space). Differs from encoding 1 only when a value contains "+".
  const uriPairs: string[] = [];
  const uriPairsWithSig: string[] = [];
  for (const part of initData.split("&")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const key = part.slice(0, eq);
    if (key === "hash") continue;
    let pair: string;
    try {
      pair = `${key}=${decodeURIComponent(part.slice(eq + 1))}`;
    } catch {
      continue;
    }
    if (key === "signature") {
      uriPairsWithSig.push(pair);
      continue;
    }
    uriPairs.push(pair);
    uriPairsWithSig.push(pair);
  }

  const candidateLists: string[][] = [
    decodedPairs, decodedPairsWithSig,
    rawPairs, rawPairsWithSig,
    uriPairs, uriPairsWithSig,
  ];
  const candidates = candidateLists.map((pairs) => [...pairs].sort().join("\n"));
  const fields = inspectInitData(initData).fields;

  let matchedVariant = -1;
  for (let i = 0; i < candidates.length; i++) {
    const expected = hex(
      (await hmacSha256(secret, new TextEncoder().encode(candidates[i]))).buffer,
    ).toLowerCase();
    // Constant-time-ish compare: compare every byte, no early exit.
    if (receivedHash.length !== expected.length) continue;
    let diff = 0;
    for (let j = 0; j < expected.length; j++) {
      diff |= receivedHash.charCodeAt(j) ^ expected.charCodeAt(j);
    }
    if (diff === 0) {
      matchedVariant = i;
      break;
    }
  }
  if (matchedVariant < 0) {
    console.error("validateInitData: hash mismatch (6 forms tried, fields: " + fields.join(",") + ")");
    return null;
  }
  console.log("validateInitData: matched variant " + matchedVariant + " (fields: " + fields.join(",") + ")");

  let user: InitDataUser;
  try {
    user = JSON.parse(userRaw) as InitDataUser;
  } catch {
    return null;
  }
  if (!user || typeof user.id !== "number") return null;
  return { user, authDate, matchedVariant, fields };
}
// ---------------------------------------------------------------------------
// Fernet — byte-compatible with Python `cryptography` Fernet.
// Same code as supabase/functions/telegram-bot/index.ts (kept in sync:
// token layout 0x80 || 8-byte BE timestamp || 16-byte IV || ciphertext
// || 32-byte HMAC-SHA256; key 32 bytes, signing = first 16, AES = last 16).
// WebCrypto's AES-CBC strips PKCS#7 padding on decrypt by itself —
// do NOT pad/unpad manually.
// ---------------------------------------------------------------------------

export async function fernetDecrypt(token: string, keyB64: string): Promise<string> {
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

export async function fernetEncrypt(plainText: string, keyB64: string): Promise<string> {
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
// Supabase — plain PostgREST over fetch (no external import).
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

async function getKeyEncrypted(telegramId: number): Promise<string | null> {
  const rows = (await sb(
    "GET",
    `user_ivas_keys?telegram_id=eq.${telegramId}&select=api_key_encrypted`,
  )) as Row[];
  return (rows[0]?.["api_key_encrypted"] as string) ?? null;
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

async function getNumbersInRange(telegramId: number, rangeName: string): Promise<Row[]> {
  const params = new URLSearchParams({
    telegram_id: `eq.${telegramId}`,
    range_name: `eq.${rangeName}`,
    select: "*",
    order: "ivas_number",
  });
  return (await sb("GET", `number_snapshots?${params.toString()}`)) as Row[];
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

// ---------------------------------------------------------------------------
// iVAS API — read-only GET, Bearer auth (live-verified 2026-11-29:
// X-API-Key returns 401). Browser User-Agent required (Cloudflare
// returns 403 Error 1010 for a non-browser UA).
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
    const payload = await ivasGet(apiKey, "/numbers", { per_page: 100, page });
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
// Actions — every one runs for the initData user only.
// ---------------------------------------------------------------------------

interface ApiCtx {
  userId: number;
  isAdmin: boolean;
}

async function requireApproved(ctx: ApiCtx): Promise<{ ok: boolean; error?: string }> {
  if (ctx.isAdmin) return { ok: true };
  const user = await getUser(ctx.userId);
  if (!user) return { ok: false, error: "not_registered" };
  if (user["status"] !== "approved") return { ok: false, error: "not_approved" };
  return { ok: true };
}

async function requireKey(ctx: ApiCtx): Promise<string | null> {
  const token = await getKeyEncrypted(ctx.userId);
  if (!token) return null;
  try {
    return await fernetDecrypt(token, ENC_KEY_B64);
  } catch {
    return null;
  }
}

function publicMessage(m: Row): Row {
  const body = bodyOf(m);
  return {
    number: numOf(m),
    sender: senderOf(m),
    body,
    received_at: timeOf(m),
    otp: extractOtp(body),
  };
}

async function doAction(action: string, params: Row, ctx: ApiCtx): Promise<Row> {
  if (action === "me") {
    const user = await getUser(ctx.userId);
    const hasKey = (await getKeyEncrypted(ctx.userId)) !== null;
    return {
      telegram_id: ctx.userId,
      is_admin: ctx.isAdmin,
      status: user?.["status"] ?? "pending",
      has_key: hasKey,
    };
  }
  if (action === "webhook") {
    const approved = await requireApproved(ctx);
    if (!approved.ok) return { ok: false, error: approved.error };
    const token = await getOrCreateWebhookToken(ctx.userId);
    return { url: `${WEBHOOK_BASE_URL}?token=${token}` };
  }

  const approved = await requireApproved(ctx);
  if (!approved.ok) return { ok: false, error: approved.error };

  if (action === "search") {
    const q = String(params["q"] ?? "").trim();
    if (!q) return { ok: false, error: "empty_query" };
    const rows = await searchMessages(ctx.userId, q, 10);
    return { results: rows.map(publicMessage) };
  }

  // Every action below needs the user's own iVAS key.
  const key = await requireKey(ctx);
  if (!key) return { ok: false, error: "no_key" };

  try {
    if (action === "numbers") {
      const numbers = await ivasGetAllNumbers(key);
      await saveNumberSnapshot(ctx.userId, numbers).catch(() => undefined);
      const ranges = new Map<string, number>();
      for (const n of numbers) {
        const name = String(n["range_name"] ?? n["range"] ?? "Unknown");
        ranges.set(name, (ranges.get(name) ?? 0) + 1);
      }
      return {
        total: numbers.length,
        ranges: [...ranges.entries()]
          .sort((a, b) => a[0].localeCompare(b[0]))
          .map(([name, count]) => ({ name, count })),
      };
    }
    if (action === "range") {
      const rangeName = String(params["range"] ?? "");
      const page = Math.max(0, Number(params["page"] ?? 0) || 0);
      let rows = await getNumbersInRange(ctx.userId, rangeName);
      if (!rows.length) {
        const numbers = await ivasGetAllNumbers(key);
        await saveNumberSnapshot(ctx.userId, numbers).catch(() => undefined);
        rows = await getNumbersInRange(ctx.userId, rangeName);
      }
      const totalPages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
      const safePage = Math.min(page, totalPages - 1);
      return {
        range: rangeName,
        page: safePage,
        total_pages: totalPages,
        total: rows.length,
        numbers: rows
          .slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE)
          .map((r) => String(r["ivas_number"] ?? "")),
      };
    }
    if (action === "live") {
      const msgs = await ivasGetMessages(key, 10);
      return { messages: msgs.map(publicMessage) };
    }
    if (action === "account") {
      // GET /account — from the older iVAS API docs only; the
      // current docs list only /numbers, /messages, /statistics.
      // A 404 is honest, not faked: the app shows that iVAS has
      // no /account endpoint in the current docs.
      try {
        const payload = await ivasGet(key, "/account");
        let account: Row = {};
        if (payload && typeof payload === "object" && !Array.isArray(payload)) {
          const obj = payload as Row;
          account = (obj["data"] && typeof obj["data"] === "object")
            ? (obj["data"] as Row)
            : obj;
        }
        return { account };
      } catch (e) {
        if (e instanceof IvasAuthError) return { ok: false, error: "ivas_auth" };
        if (e instanceof Error && /404/.test(e.message)) {
          return { ok: false, error: "ivas_no_account" };
        }
        return { ok: false, error: "ivas_error" };
      }
    }
    if (action === "stats" || action === "balance") {
      const days = action === "stats" ? 7 : 30;
      const today = new Date();
      const start = new Date(today.getTime() - days * 24 * 60 * 60 * 1000)
        .toISOString()
        .slice(0, 10);
      const stats = await ivasGetStatistics(key, start, today.toISOString().slice(0, 10));
      return { days, stats };
    }
  } catch (e) {
    if (e instanceof IvasAuthError) return { ok: false, error: "ivas_auth" };
    return { ok: false, error: "ivas_error" };
  }
  return { ok: false, error: "unknown_action" };
}

// ---------------------------------------------------------------------------
// HTTP entry point
// ---------------------------------------------------------------------------

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS_HEADERS },
  });
}

async function handler(req: Request): Promise<Response> {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  if (req.method === "GET") {
    // token_set / token_len only — never the token value. This lets
    // a deploy check prove the function can see TELEGRAM_BOT_TOKEN
    // at all (an empty token makes every initData fail with 401).
    return json(200, { ok: true, service: "webapp-api", token_set: TG_TOKEN.length > 0, token_len: TG_TOKEN.length });
  }
  if (req.method !== "POST") {
    return json(405, { ok: false, error: "method_not_allowed" });
  }
  let body: Row;
  try {
    body = (await req.json()) as Row;
  } catch {
    return json(400, { ok: false, error: "bad_json" });
  }
  const initData = String(body["initData"] ?? "");
  const validated = await validateInitData(initData, TG_TOKEN);
  if (!validated) {
    // Debug payload: field NAMES only (never values, never the token).
    // Lets a deploy check see exactly which fields Telegram Web sent.
    const dbg = inspectInitData(initData);
    return json(401, { ok: false, error: "invalid_init_data", debug: { fields: dbg.fields, has_hash: dbg.hasHash, has_user: dbg.hasUser, auth_date: dbg.authDate, variants_tried: 6 } });
  }
  const ctx: ApiCtx = {
    userId: validated.user.id,
    isAdmin: validated.user.id === ADMIN_ID,
  };
  const action = String(body["action"] ?? "");
  try {
    const result = await doAction(action, body["params"] as Row ?? {}, ctx);
    if (result["ok"] === false) {
      return json(200, { ok: false, error: result["error"] });
    }
    return json(200, { ok: true, action, data: result });
  } catch (e) {
    console.error("webapp-api failed:", e instanceof Error ? e.message : String(e));
    return json(200, { ok: false, error: "server_error" });
  }
}

Deno.serve(handler);

export { handler, doAction };
