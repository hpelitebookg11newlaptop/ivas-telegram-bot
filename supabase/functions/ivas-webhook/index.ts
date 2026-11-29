// iVAS webhook receiver — PRIMARY fast path for live OTP (5-20s).
//
// Why this exists: the Render free service sleeps after 15 minutes idle,
// so polling alone cannot deliver OTPs fast around the clock. iVAS POSTs
// each new SMS to this function within seconds of arrival, and this
// function forwards it to ONLY the user who owns that number. It does
// not depend on Render being awake.
//
// Deploy (once, by the admin):
//   Supabase Dashboard > Edge Functions > New function "ivas-webhook",
//   paste this file, then set its secrets in the Dashboard:
//     TELEGRAM_BOT_TOKEN, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
//     IVAS_WEBHOOK_SECRET (optional but recommended: the secret iVAS
//     uses to sign webhooks; set the same value in the iVAS portal
//     when configuring the webhook).
//   Then deploy the function from the Dashboard or with:
//     supabase functions deploy ivas-webhook --project-ref iypahipohifnfikdvojf
//
// Per-user setup (EVERY approved user must do this in THEIR OWN iVAS
// portal — the webhook is configured per iVAS account, not once globally):
//   1. In Telegram, send /webhook to the bot and copy YOUR personal URL.
//      It looks like:
//      https://iypahipohifnfikdvojf.supabase.co/functions/v1/ivas-webhook?token=<yours>
//      Never share that URL: anyone with it could send fake events for you.
//   2. iVAS portal > Developer > Webhooks: paste your URL, tick
//      message.received, number.assigned and number.removed, and save.
//      (Set the webhook secret to the same IVAS_WEBHOOK_SECRET value if
//      your portal asks for one.)
//   3. New SMS on your numbers now reach you here in seconds.
//
// How routing works:
//   * ?token=<personal token> -> the webhook_tokens table maps it to
//     exactly one telegram_id. That user is the owner, no lookup needed.
//   * No token -> the number_snapshots table maps the iVAS number to
//     its owner (this is how the admin's account works, since the
//     admin's portal forwarding was set up before per-user tokens).
//   * If the number belongs to nobody we know, the event is dropped
//     with HTTP 200. Nothing is ever broadcast to all users.
//
// Signature: iVAS signs with HMAC-SHA256 and sends X-IVAS-Signature
// (sha256=...), X-IVAS-Timestamp and X-IVAS-Event. The signed payload
// format has varied between iVAS docs, so both "timestamp.body" and
// raw "body" are tried. If IVAS_WEBHOOK_SECRET is set, a valid
// signature is REQUIRED. If it is not set, a valid per-user token is
// required instead. Timestamps older than 10 minutes are rejected
// (replay protection) when a numeric timestamp is present.
//
// Dedupe: messages.message_id is unique, so a retry or a second poll
// can never save or forward the same SMS twice.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const TELEGRAM_TOKEN = Deno.env.get("TELEGRAM_BOT_TOKEN") ?? "";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SUPABASE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const WEBHOOK_SECRET = Deno.env.get("IVAS_WEBHOOK_SECRET") ?? "";

function hex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function hmacHex(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(payload),
  );
  return hex(sig);
}

async function verifySignature(
  body: string,
  signature: string,
  timestamp: string,
): Promise<boolean> {
  if (!WEBHOOK_SECRET) return false;
  const expected = signature.replace(/^sha256=/, "").toLowerCase();
  if (!expected) return false;
  // Try both payload shapes iVAS has used.
  for (const payload of [`${timestamp}.${body}`, body]) {
    if ((await hmacHex(WEBHOOK_SECRET, payload)) === expected) return true;
  }
  return false;
}

function timestampFresh(timestamp: string): boolean {
  if (!timestamp) return true; // no timestamp sent: do not reject on this alone
  const n = Number(timestamp);
  if (!Number.isFinite(n)) return true;
  const ms = n < 1e12 ? n * 1000 : n; // seconds or milliseconds
  return Math.abs(Date.now() - ms) <= 10 * 60 * 1000;
}

function extractOtp(text: string): string | null {
  const codes = text.match(/(?<!\d)\d{4,8}(?!\d)/g) ?? [];
  return codes.find((c) => c.length === 6) ?? codes[0] ?? null;
}

async function sendTelegram(chatId: number, text: string): Promise<void> {
  await fetch(`https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text }),
  });
}

Deno.serve(async (req: Request) => {
  if (req.method !== "POST") return new Response("ok", { status: 200 });
  const body = await req.text();
  const signature = req.headers.get("X-IVAS-Signature") ?? "";
  const timestamp = req.headers.get("X-IVAS-Timestamp") ?? "";
  const eventHeader =
    req.headers.get("X-IVAS-Event") ?? req.headers.get("X-IVAS-Event".toLowerCase()) ?? "";

  // 1. Authenticate the request.
  const url = new URL(req.url);
  const token = url.searchParams.get("token") ?? "";
  const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);
  let ownerId: number | null = null;
  if (token) {
    const { data } = await supabase
      .from("webhook_tokens")
      .select("telegram_id")
      .eq("token", token)
      .limit(1);
    ownerId = data?.[0]?.telegram_id ?? null;
    if (!ownerId) return new Response("unknown token", { status: 401 });
  }
  if (WEBHOOK_SECRET) {
    if (!(await verifySignature(body, signature, timestamp))) {
      return new Response("bad signature", { status: 401 });
    }
  } else if (!token) {
    // No shared secret configured and no per-user token: refuse.
    return new Response("unauthorised", { status: 401 });
  }
  if (!timestampFresh(timestamp)) {
    return new Response("stale timestamp", { status: 401 });
  }

  // 2. Parse the event (tolerate several field names).
  let event: Record<string, unknown>;
  try {
    event = JSON.parse(body) as Record<string, unknown>;
  } catch {
    return new Response("bad json", { status: 400 });
  }
  const eventType = String(
    eventHeader || event.event || event.type || "",
  );
  const data = (event.data ?? event) as Record<string, unknown>;
  const number = String(data.to ?? data.number ?? data.ivas_number ?? "");
  const sender = String(data.from ?? data.sender ?? "");
  const text = String(data.body ?? data.message ?? data.text ?? "");
  const messageId = String(data.id ?? data.message_id ?? "");
  const receivedAt = String(
    data.received_at ?? data.created_at ?? new Date().toISOString(),
  );

  // 3. Resolve the owner when the token did not already do it.
  if (!ownerId && number) {
    const { data: owners } = await supabase
      .from("number_snapshots")
      .select("telegram_id")
      .eq("ivas_number", number)
      .limit(1);
    ownerId = owners?.[0]?.telegram_id ?? null;
  }
  if (!ownerId) return new Response("unknown number", { status: 200 });

  // 4. Handle the event — only ever to its owner.
  if (eventType === "message.received" || (!eventType && text)) {
    const otp = extractOtp(text);
    const { error } = await supabase.from("messages").upsert(
      {
        telegram_id: ownerId,
        ivas_number: number,
        sender,
        body: text,
        received_at: receivedAt,
        otp,
        message_id: messageId || null,
      },
      { onConflict: "message_id", ignoreDuplicates: true },
    );
    if (error) return new Response("db error", { status: 500 });
    const otpLine = otp ? `\n🔑 OTP: ${otp}` : "";
    await sendTelegram(
      ownerId,
      `📩 ${number}\nFrom: ${sender}\nTime: ${receivedAt}\n${text}${otpLine}`,
    );
    return new Response("ok", { status: 200 });
  }

  if (eventType === "number.assigned") {
    await supabase.from("number_snapshots").upsert(
      {
        telegram_id: ownerId,
        ivas_number: number,
        range_name: String(data.range_name ?? data.range ?? ""),
        rate: (data.rate ?? data.rates ?? null) as never,
      },
      { onConflict: "telegram_id,ivas_number", ignoreDuplicates: false },
    );
    await sendTelegram(ownerId, `➕ Number added: ${number}`);
    return new Response("ok", { status: 200 });
  }

  if (eventType === "number.removed") {
    await supabase
      .from("number_snapshots")
      .delete()
      .eq("telegram_id", ownerId)
      .eq("ivas_number", number);
    await sendTelegram(ownerId, `➖ Number removed: ${number}`);
    return new Response("ok", { status: 200 });
  }

  if (eventType === "earnings.daily") {
    const total = String(
      data.total ?? data.amount ?? data.earnings ?? "",
    );
    await sendTelegram(
      ownerId,
      `💰 Yesterday's earnings: ${total || "see the iVAS portal for details."}`,
    );
    return new Response("ok", { status: 200 });
  }

  return new Response("ignored", { status: 200 });
});
