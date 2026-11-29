"""DEPRECATED — kept as a fallback only. The live bot is now the
Supabase Edge Function (supabase/functions/telegram-bot), deployed
per DEPLOY-SUPABASE-ONLY.md. Do not start this file while the
Supabase bot is live: long-polling and the Telegram webhook fight
over updates (409 Conflict) and users can get double or lost replies.
Rollback only: delete the Telegram webhook, then resume the Render
service that runs this file. Its button labels are the OLD ones
("My numbers" / "Live SMS" / ...); the Supabase bot uses the premium
labels (GET NUMBER / 2FA ONLINE / ...).

Public multi-user iVAS Telegram bot.

Main admin: Abirul Islam Abir (Telegram ID from ADMIN_TELEGRAM_ID,
default 7052377724 — the owner's chat ID, verified 2026-11-29).

How it works
------------
* A new user presses /start. They become "pending" and CANNOT see
  anything yet. An approval request goes to the admin with
  Approve / Reject buttons. Only the admin can press them.
* On approval the bot asks the user for THEIR OWN iVAS API key.
  The key message is deleted after saving, the key is stored
  encrypted (Fernet, BOT_ENCRYPTION_KEY) and is never echoed back.
* Every user only ever sees their own numbers / messages / earnings.
  All data is isolated by telegram_id in Supabase.
* FAST PATH (primary): the Supabase Edge Function
  (supabase/functions/ivas-webhook) receives iVAS webhooks
  (message.received, 5-20s) and forwards the SMS/OTP to ONLY the
  user who owns that number. Each approved user enables it in
  THEIR OWN iVAS portal (Developer > Webhooks) with their personal
  webhook URL from /webhook. The webhook does not depend on Render
  being awake. iVAS's own Telegram forwarding (already ON for the
  admin account, verified 2026-11-29: 15 number-assigned deliveries
  Sent / HTTP 200) is a second, independent fast path for the admin.
* FALLBACK: a background poller checks GET /messages per approved
  user every POLL_INTERVAL_SECONDS (default 10s = 6 req/min per
  user, inside the portal limit of 60 req/min per account, users
  staggered 6s apart). It is OFF by default on Render free
  (ENABLE_POLLER=1 turns it on, local dev only), because Render
  free spins a web service down after 15 minutes idle, has no free
  background worker, and only 750 instance hours/month. A 24h
  poller alone would sleep and miss OTPs, and keeping it awake
  with 5-minute pings would use ~720h/month, near the cap. POST
  /poll-now (header X-Cron-Secret) triggers exactly one poll cycle.
* ON-DEMAND still works when both fast paths are off: /numbers,
  /live, /search and /stats each fetch fresh data from iVAS when the
  user asks, and the answer is saved to Supabase for search.
* The bot CANNOT add or remove numbers: the iVAS API is read-only
  (GET only) and the portal has no Add control. Removing a number
  is done in the iVAS portal with the Return button.

Run modes
---------
* Long polling (default, local dev and Render free): no WEBHOOK_URL.
  Render wakes the service on each incoming Telegram update, the
  command runs one fresh iVAS check, and the service may sleep
  again afterwards. Nothing is lost: history lives in Supabase.
* Webhook: set WEBHOOK_URL to https://<your-render-url>/<secret-path>
  and the bot runs as a webhook instead.
* A tiny HTTP server also runs on $PORT with /health and /poll-now
  (POST, header X-Cron-Secret must equal CRON_SECRET) so an
  external cron can trigger a single poll cycle on demand.

Secrets come ONLY from environment variables. Nothing secret is
printed in logs. Do not paste any key in chat.
"""
import asyncio
import html
import json
import logging
import os
import threading
from datetime import date, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from telegram import InlineKeyboardButton, InlineKeyboardMarkup, Update
from telegram.ext import (
    Application,
    CallbackQueryHandler,
    CommandHandler,
    ContextTypes,
    MessageHandler,
    filters,
)

from bot.crypto import decrypt_api_key, encrypt_api_key
from bot.db import STATUS_APPROVED, STATUS_BLOCKED, STATUS_PENDING, Store
from bot.ivas_client import IvasClient, _body_of, _message_key, _number_of, _sender_of, _time_of
from bot.otp import extract_otp

logging.basicConfig(
    format="%(asctime)s %(levelname)s %(name)s: %(message)s", level=logging.INFO
)

# Some hosts set NO_PROXY with bracketed IPv6 entries ("[::1]") that
# httpx / the Supabase client cannot parse. Drop those entries at
# startup; plain hostnames are kept. Harmless on Render (no proxy).
for _var in ("NO_PROXY", "no_proxy"):
    _val = os.environ.get(_var, "")
    if "[" in _val:
        os.environ[_var] = ",".join(
            part for part in _val.split(",") if "[" not in part
        )
log = logging.getLogger("ivas_bot")
# Never log message bodies or keys at INFO level; OTPs are only shown to
# the message owner inside Telegram, never in a log line.

ADMIN_ID = int(os.environ.get("ADMIN_TELEGRAM_ID", "7052377724"))
# 10s per user = 6 requests/min per user, inside the portal limit of
# 60 requests/min per iVAS account (and inside the older 10/min limit
# seen in earlier docs). Users are staggered 6s apart in each cycle.
POLL_INTERVAL = int(os.environ.get("POLL_INTERVAL_SECONDS", "10"))
WEBHOOK_BASE_URL = os.environ.get(
    "WEBHOOK_BASE_URL",
    "https://iypahipohifnfikdvojf.supabase.co/functions/v1/ivas-webhook",
)
ENABLE_POLLER = os.environ.get("ENABLE_POLLER", "0") == "1"
PAGE_SIZE = 10

# ---------------------------------------------------------------------------
# Welcome messages — warm, clear, and beautiful
# ---------------------------------------------------------------------------
WELCOME_NEW = (
    "✨ <b>Welcome to Fast Forward!</b> ✨\n\n"
    "⚡ <i>Your SMS, delivered at the speed of light.</i>\n\n"
    "👋 Hello, and welcome! This bot connects to <b>your own iVAS account</b> "
    "and brings your numbers and SMS straight to Telegram.\n\n"
    "💬 <b>What you can do here:</b>\n"
    "📱 See your numbers, grouped by range\n"
    "📩 Get new SMS and OTPs forwarded to you live\n"
    "🔍 Search your SMS history any time\n"
    "📊 Check your stats and earnings\n\n"
    "🔐 <b>Your data stays yours.</b> You only ever see your own numbers, "
    "your own SMS and your own earnings — never anyone else's.\n\n"
    "⏳ <b>One small step first:</b> this bot is private, so the admin has "
    "to approve you before you can start. Your request has just been sent "
    "to the admin. You will get a message here the moment you are approved.\n\n"
    "💛 Thank you for joining Fast Forward!"
)

WELCOME_BACK = (
    "✨ <b>Welcome back to Fast Forward!</b> ✨\n\n"
    "⚡ Your SMS, delivered at the speed of light.\n\n"
    "👋 Good to see you again! Your numbers, live SMS and stats are "
    "waiting below. Tap a button or use /help."
)

WELCOME_ADMIN = (
    "👑 <b>Welcome back, Admin!</b> ✨\n\n"
    "⚡ <b>Fast Forward</b> is ready.\n\n"
    "You are the main admin of this bot. New users need your approval "
    "before they can use it, and each approved user only ever sees "
    "their own iVAS account.\n\n"
    "💬 <b>Your tools:</b>\n"
    "📱 /numbers — your ranges and numbers\n"
    "💬 /live — your latest SMS\n"
    "🔍 /search — search your SMS history\n"
    "📊 /stats — your earnings and top numbers\n"
    "⚡ /webhook — your personal fast-OTP webhook URL\n\n"
    "If your own iVAS API key is not saved yet, send it now as a "
    "message — I will delete it after saving."
)

store: Store | None = None
_poll_now = threading.Event()


# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------
def esc(text) -> str:
    return html.escape(str(text or ""))


def _user_status(telegram_id: int) -> dict | None:
    return store.get_user(telegram_id)  # type: ignore[union-attr]


def _is_admin(telegram_id: int) -> bool:
    return telegram_id == ADMIN_ID


def _is_approved(telegram_id: int) -> bool:
    if _is_admin(telegram_id):
        return True
    user = _user_status(telegram_id)
    return bool(user and user.get("status") == STATUS_APPROVED)


async def _get_client(telegram_id: int) -> IvasClient | None:
    """Build the iVAS client for one user from their encrypted key."""
    token = store.get_ivas_key_encrypted(telegram_id)  # type: ignore[union-attr]
    if not token:
        return None
    try:
        return IvasClient(decrypt_api_key(token))
    except ValueError:
        log.warning("Stored iVAS key for user %s cannot be decrypted.", telegram_id)
        return None


def _main_menu_keyboard() -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        [
            [InlineKeyboardButton("📱 My numbers", callback_data="menu:numbers"),
             InlineKeyboardButton("💬 Live SMS", callback_data="menu:live")],
            [InlineKeyboardButton("🔍 Search", callback_data="menu:search"),
             InlineKeyboardButton("📊 Stats", callback_data="menu:stats")],
            [InlineKeyboardButton("💰 Balance", callback_data="menu:balance"),
             InlineKeyboardButton("❓ Help", callback_data="menu:help")],
        ]
    )


async def _send_pending_notice(update: Update) -> None:
    await update.effective_message.reply_text(WELCOME_NEW, parse_mode="HTML")


# ---------------------------------------------------------------------------
# /start — approval flow
# ---------------------------------------------------------------------------
async def cmd_start(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    user = update.effective_user
    assert user is not None
    is_admin = _is_admin(user.id)
    existing = store.upsert_user(user.id, user.username, user.first_name)  # type: ignore[union-attr]
    if is_admin:
        store.set_status(user.id, STATUS_APPROVED, approved_by=user.id)  # type: ignore[union-attr]
        await update.effective_message.reply_text(
            WELCOME_ADMIN,
            parse_mode="HTML",
            reply_markup=_main_menu_keyboard(),
        )
        context.user_data["awaiting_key"] = True
        return

    status = existing.get("status")
    if status == STATUS_APPROVED:
        await update.effective_message.reply_text(
            WELCOME_BACK,
            parse_mode="HTML",
            reply_markup=_main_menu_keyboard(),
        )
    elif status == STATUS_BLOCKED:
        await update.effective_message.reply_text(
            "🚫 Your access to this bot has been blocked by the admin."
        )
    else:
        await _send_pending_notice(update)
        # Notify the admin (only once per request — the row already exists,
        # so a repeated /start does not spam the admin).
        if not context.user_data.get("approval_sent"):
            context.user_data["approval_sent"] = True
            name = esc(user.first_name or user.username or str(user.id))
            keyboard = InlineKeyboardMarkup(
                [[
                    InlineKeyboardButton("✅ Approve", callback_data=f"approve:{user.id}"),
                    InlineKeyboardButton("❌ Reject", callback_data=f"reject:{user.id}"),
                ]]
            )
            try:
                await context.bot.send_message(
                    chat_id=ADMIN_ID,
                    text=(
                        "🔔 <b>New bot user needs approval</b>\n\n"
                        f"Name: {name}\n"
                        f"Username: @{esc(user.username or '-')}\n"
                        f"Telegram ID: <code>{user.id}</code>"
                    ),
                    parse_mode="HTML",
                    reply_markup=keyboard,
                )
            except Exception as exc:
                log.warning("Could not notify admin: %s", type(exc).__name__)


async def on_approval_button(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    """Admin presses Approve / Reject on a pending user."""
    query = update.callback_query
    assert query is not None
    await query.answer()
    if not _is_admin(query.from_user.id):
        await query.edit_message_text("🚫 Only the main admin can approve users.")
        return
    action, _, user_id_s = query.data.partition(":")
    target_id = int(user_id_s)
    if action == "approve":
        store.set_status(target_id, STATUS_APPROVED, approved_by=query.from_user.id)  # type: ignore[union-attr]
        await query.edit_message_text(f"✅ Approved user <code>{target_id}</code>.")
        try:
            await context.bot.send_message(
                chat_id=target_id,
                text=(
                    "🎉 <b>You are approved — welcome to Fast Forward!</b> ✨\n\n"
                    "⚡ You are in! Now let us connect <b>your own iVAS account</b>.\n\n"
                    "🔑 Send me your own iVAS API key as a message.\n"
                    "How to get it: iVAS portal &gt; Developer API &gt; "
                    "Generate key (it is shown only once — save it).\n\n"
                    "🔐 I will delete your message after saving the key, "
                    "and I will never show the key back to anyone.\n"
                    "Send /cancel if you change your mind."
                ),
                parse_mode="HTML",
            )
        except Exception as exc:
            log.warning("Could not message approved user %s: %s", target_id, type(exc).__name__)
    else:
        store.set_status(target_id, STATUS_BLOCKED)  # type: ignore[union-attr]
        await query.edit_message_text(f"❌ Rejected user <code>{target_id}</code>.")
        try:
            await context.bot.send_message(chat_id=target_id, text="🚫 Your request was not approved by the admin.")
        except Exception:
            pass


# ---------------------------------------------------------------------------
# Receiving an API key (plain text message while awaiting_key)
# ---------------------------------------------------------------------------
async def on_text_message(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    user = update.effective_user
    message = update.effective_message
    assert user is not None and message is not None
    if not context.user_data.get("awaiting_key"):
        await message.reply_text(
            "I did not understand that. Use /help to see what I can do, "
            "or /start to begin."
        )
        return
    if not _is_approved(user.id):
        context.user_data["awaiting_key"] = False
        await _send_pending_notice(update)
        return
    key = (message.text or "").strip()
    context.user_data["awaiting_key"] = False
    # Delete the message that contains the key, so it is not left in chat.
    try:
        await message.delete()
    except Exception:
        pass
    if len(key) < 20:
        await context.bot.send_message(
            chat_id=user.id,
            text="⚠️ That does not look like an iVAS API key (too short). "
            "Please try again: send your key as a message.",
        )
        context.user_data["awaiting_key"] = True
        return
    try:
        store.save_ivas_key(user.id, encrypt_api_key(key))  # type: ignore[union-attr]
    except Exception as exc:
        log.warning("Could not save iVAS key: %s", type(exc).__name__)
        await context.bot.send_message(chat_id=user.id, text="⚠️ I could not save the key. Please try again later.")
        return
    await context.bot.send_message(
        chat_id=user.id,
        text="✅ Your iVAS API key is saved (encrypted).\n\n"
        "Now try /numbers to see your ranges, or /live to see your latest SMS.",
        reply_markup=_main_menu_keyboard(),
    )


async def cmd_cancel(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    context.user_data["awaiting_key"] = False
    await update.effective_message.reply_text("Cancelled. Use /help to see the commands.")


async def cmd_help(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    await update.effective_message.reply_text(
        "🤖 <b>iVAS Bot — help</b>\n\n"
        "/numbers — your numbers, grouped by range. Tap a range to list it.\n"
        "/live — your latest SMS.\n"
        "/search &lt;number or text or OTP&gt; — search your saved SMS.\n"
        "/stats — message counts and top-earning numbers (last 7 days).\n"
        "/balance — your earnings total (from statistics).\n"
        "/webhook — your personal fast-OTP webhook URL (5-20s).\n"
        "/cancel — stop waiting for an API key.\n"
        "/help — this help.\n\n"
        "Limits: the bot cannot add or remove numbers. Adding is done by "
        "iVAS, removing is done in the iVAS portal (Return button). "
        "Fast OTPs arrive through the webhook (/webhook) and through "
        "iVAS forwarding; /live and /search also fetch fresh data "
        "from iVAS when you ask.",
        parse_mode="HTML",
        reply_markup=_main_menu_keyboard(),
    )


# ---------------------------------------------------------------------------
# Commands that need an approved user + a saved key
# ---------------------------------------------------------------------------
async def _require_key(update: Update) -> IvasClient | None:
    user = update.effective_user
    assert user is not None
    if not _is_approved(user.id):
        await update.effective_message.reply_text("⏳ Please wait for admin approval first. Use /start.")
        return None
    client = await _get_client(user.id)
    if client is None:
        await update.effective_message.reply_text(
            "🔑 I do not have your iVAS API key yet.\n\n"
            "Send it as a message now (I will delete it after saving). "
            "Get it from: iVAS portal > Developer API > Generate key."
        )
        return None
    return client


def _format_message_row(msg: dict) -> str:
    number = _number_of(msg)
    sender = _sender_of(msg)
    body = _body_of(msg)
    when = _time_of(msg)
    otp = extract_otp(body)
    otp_line = f"\n🔑 <b>OTP: <code>{esc(otp)}</code></b>" if otp else ""
    return (
        f"📩 <b>{esc(number)}</b>\n"
        f"From: {esc(sender)}\n"
        f"Time: {esc(when)}\n"
        f"{esc(body)}{otp_line}"
    )


async def cmd_numbers(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    user = update.effective_user
    assert user is not None
    client = await _require_key(update)
    if client is None:
        return
    await update.effective_message.reply_text("📱 Fetching your numbers…")
    try:
        numbers = await client.get_all_numbers()
    except PermissionError:
        await update.effective_message.reply_text("⚠️ iVAS rejected your API key (401/403). Please send a new key.")
        context.user_data["awaiting_key"] = True
        return
    except Exception as exc:
        log.warning("get_all_numbers failed: %s", type(exc).__name__)
        await update.effective_message.reply_text("⚠️ iVAS did not answer. Please try again in a minute.")
        return
    if not numbers:
        await update.effective_message.reply_text("You have no numbers allocated yet. iVAS allocates numbers.")
        return
    store.save_number_snapshot(user.id, numbers)  # type: ignore[union-attr]
    ranges: dict[str, list[dict]] = {}
    for n in numbers:
        ranges.setdefault(str(n.get("range_name") or "Unknown"), []).append(n)
    buttons = [
        [InlineKeyboardButton(f"{esc(name)} ({len(items)})", callback_data=f"rng:{name}:0")]
        for name, items in sorted(ranges.items())
    ]
    await update.effective_message.reply_text(
        f"📱 You have <b>{len(numbers)}</b> numbers in <b>{len(ranges)}</b> ranges.\nTap a range to see its numbers:",
        parse_mode="HTML",
        reply_markup=InlineKeyboardMarkup(buttons),
    )


async def on_range_button(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    query = update.callback_query
    assert query is not None
    await query.answer()
    user = query.from_user
    if not _is_approved(user.id):
        await query.edit_message_text("⏳ Please wait for admin approval first.")
        return
    _, range_name, page_s = query.data.split(":", 2)
    page = int(page_s)
    rows = store.get_numbers_in_range(user.id, range_name)  # type: ignore[union-attr]
    if not rows:
        await query.edit_message_text("No numbers saved for that range yet. Run /numbers first.")
        return
    total_pages = max(1, (len(rows) + PAGE_SIZE - 1) // PAGE_SIZE)
    page = max(0, min(page, total_pages - 1))
    chunk = rows[page * PAGE_SIZE:(page + 1) * PAGE_SIZE]
    lines = [f"📱 <b>{esc(range_name)}</b> — page {page + 1}/{total_pages}"]
    lines += [f"<code>{esc(r['ivas_number'])}</code>" for r in chunk]
    nav: list[InlineKeyboardButton] = []
    if page > 0:
        nav.append(InlineKeyboardButton("⬅️ Prev", callback_data=f"rng:{range_name}:{page - 1}"))
    if page < total_pages - 1:
        nav.append(InlineKeyboardButton("Next ➡️", callback_data=f"rng:{range_name}:{page + 1}"))
    keyboard = [nav] if nav else []
    keyboard.append([InlineKeyboardButton("⬅️ All ranges", callback_data="menu:numbers")])
    await query.edit_message_text("\n".join(lines), parse_mode="HTML", reply_markup=InlineKeyboardMarkup(keyboard))


async def cmd_live(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    user = update.effective_user
    assert user is not None
    client = await _require_key(update)
    if client is None:
        return
    try:
        msgs = await client.get_messages(per_page=10)
    except PermissionError:
        await update.effective_message.reply_text("⚠️ iVAS rejected your API key (401/403). Please send a new key.")
        context.user_data["awaiting_key"] = True
        return
    except Exception:
        await update.effective_message.reply_text("⚠️ iVAS did not answer. Please try again in a minute.")
        return
    if not msgs:
        await update.effective_message.reply_text("No SMS yet today. New SMS will appear here.")
        return
    # On-demand mode: save what we just fetched so /search works even
    # though there is no 24h poller running.
    for m in msgs:
        store.save_message(user.id, _number_of(m), _sender_of(m), _body_of(m), _time_of(m) or None, extract_otp(_body_of(m)), _message_key(m))  # type: ignore[union-attr]
    text = "💬 <b>Latest SMS</b>\n\n" + "\n\n".join(_format_message_row(m) for m in msgs[:10])
    await update.effective_message.reply_text(text, parse_mode="HTML")


async def cmd_search(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    user = update.effective_user
    assert user is not None
    if not _is_approved(user.id):
        await update.effective_message.reply_text("⏳ Please wait for admin approval first. Use /start.")
        return
    query_text = " ".join(context.args).strip()
    if not query_text:
        await update.effective_message.reply_text("Usage: /search <number or text or OTP>\nExample: /search 213777800001")
        return
    rows = store.search_messages(user.id, query_text, limit=10)  # type: ignore[union-attr]
    if not rows:
        await update.effective_message.reply_text(f"No saved SMS found for “{esc(query_text)}” yet.")
        return
    lines = [f"🔍 <b>Results for {esc(query_text)}</b>"]
    for r in rows:
        otp_line = f" | OTP: <code>{esc(r['otp'])}</code>" if r.get("otp") else ""
        lines.append(
            f"\n📩 <code>{esc(r.get('ivas_number') or '')}</code> from {esc(r.get('sender') or '')}"
            f"{otp_line}\n{esc(r.get('body') or '')}"
        )
    await update.effective_message.reply_text("\n".join(lines), parse_mode="HTML")


async def cmd_stats(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    user = update.effective_user
    assert user is not None
    client = await _require_key(update)
    if client is None:
        return
    today = date.today()
    start = (today - timedelta(days=7)).isoformat()
    try:
        stats = await client.get_statistics(start_date=start, end_date=today.isoformat())
    except PermissionError:
        await update.effective_message.reply_text("⚠️ iVAS rejected your API key (401/403). Please send a new key.")
        context.user_data["awaiting_key"] = True
        return
    except Exception:
        await update.effective_message.reply_text("⚠️ iVAS did not answer. Please try again in a minute.")
        return
    lines = ["📊 <b>Stats — last 7 days</b>"]
    for key in ("total_messages", "messages", "total", "count"):
        if key in stats:
            lines.append(f"Messages: <b>{esc(stats[key])}</b>")
            break
    for key in ("total_earnings", "earnings", "total_amount", "amount"):
        if key in stats:
            lines.append(f"Earnings: <b>{esc(stats[key])}</b>")
            break
    top = stats.get("top_numbers") or stats.get("best_earning_numbers") or stats.get("top") or []
    if isinstance(top, list) and top:
        lines.append("\n🏆 <b>Top earning numbers:</b>")
        for item in top[:10]:
            if isinstance(item, dict):
                lines.append(f"• <code>{esc(item.get('number') or item.get('to') or '')}</code> — {esc(item.get('earnings') or item.get('amount') or item.get('count') or '')}")
            else:
                lines.append(f"• {esc(item)}")
    if len(lines) == 1:
        lines.append("No statistics returned for this period yet.")
    lines.append("\n(Data comes from GET /statistics. Full detail is in the iVAS portal.)")
    await update.effective_message.reply_text("\n".join(lines), parse_mode="HTML")


async def cmd_balance(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    user = update.effective_user
    assert user is not None
    client = await _require_key(update)
    if client is None:
        return
    today = date.today()
    start = (today - timedelta(days=30)).isoformat()
    try:
        stats = await client.get_statistics(start_date=start, end_date=today.isoformat())
    except PermissionError:
        await update.effective_message.reply_text("⚠️ iVAS rejected your API key (401/403). Please send a new key.")
        context.user_data["awaiting_key"] = True
        return
    except Exception:
        await update.effective_message.reply_text("⚠️ iVAS did not answer. Please try again in a minute.")
        return
    lines = ["💰 <b>Balance / earnings — last 30 days</b>"]
    found = False
    for key in ("total_earnings", "earnings", "total_amount", "amount"):
        if key in stats:
            lines.append(f"Earnings: <b>{esc(stats[key])}</b>")
            found = True
            break
    if not found:
        lines.append("iVAS did not return an earnings total for this period.")
    lines.append(
        "\nNote: the current iVAS API docs have no /account endpoint, "
        "so there is no live wallet-balance field to show. The exact "
        "balance is in the iVAS portal dashboard."
    )
    await update.effective_message.reply_text("\n".join(lines), parse_mode="HTML")


async def cmd_webhook(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    """Give the user their personal webhook URL for the fast OTP path.

    Each approved user enables the webhook in THEIR OWN iVAS portal.
    The URL carries a random per-user token, so iVAS events posted to
    it can only ever reach that one user. The token is shown ONLY to
    its owner, here in Telegram, and never in a log.
    """
    user = update.effective_user
    assert user is not None
    if not _is_approved(user.id):
        await update.effective_message.reply_text("⏳ Please wait for admin approval first. Use /start.")
        return
    try:
        token = store.get_or_create_webhook_token(user.id)  # type: ignore[union-attr]
    except Exception as exc:
        log.warning("Could not create webhook token: %s", type(exc).__name__)
        await update.effective_message.reply_text("⚠️ Could not create your webhook URL right now. Try again later.")
        return
    url = f"{WEBHOOK_BASE_URL}?token={token}"
    await update.effective_message.reply_text(
        "⚡ <b>Fast OTP — your personal webhook</b>\n\n"
        "This is the fastest way to get OTPs (about 5-20 seconds). "
        "Set it up once in <b>your own</b> iVAS portal:\n\n"
        "1️⃣ iVAS portal &gt; Developer &gt; Webhooks\n"
        "2️⃣ Webhook URL — paste this (it is yours alone, do not share it):\n"
        f"<code>{esc(url)}</code>\n\n"
        "3️⃣ Tick these events: <b>message.received</b>, "
        "<b>number.assigned</b>, <b>number.removed</b>\n"
        "4️⃣ Save. New SMS on your numbers will now reach you here "
        "in seconds, even when the bot service is asleep.\n\n"
        "🔐 If this URL ever leaks, send /webhook again after asking "
        "the admin to delete the old token — a fresh one will be made.\n\n"
        "Without the webhook, OTPs still arrive through the poller "
        "(about 10 seconds when the service is awake) and through "
        "iVAS's own forwarding.",
        parse_mode="HTML",
    )


async def on_menu_button(update: Update, context: ContextTypes.DEFAULT_TYPE) -> None:
    query = update.callback_query
    assert query is not None
    await query.answer()
    action = query.data.split(":", 1)[1]
    # Reuse the command handlers by faking a command update is fragile;
    # instead call the shared logic through a small dispatch.
    if action == "numbers":
        await cmd_numbers(update, context)  # type: ignore[arg-type]
    elif action == "live":
        await cmd_live(update, context)  # type: ignore[arg-type]
    elif action == "stats":
        await cmd_stats(update, context)  # type: ignore[arg-type]
    elif action == "balance":
        await cmd_balance(update, context)  # type: ignore[arg-type]
    elif action == "help":
        await cmd_help(update, context)  # type: ignore[arg-type]
    elif action == "search":
        await query.edit_message_text("Send: /search <number or text or OTP>\nExample: /search 213777800001")


# ---------------------------------------------------------------------------
# Background poller: one iVAS account per user, staggered, rate-limited
# ---------------------------------------------------------------------------
async def poll_one_user(app: Application, telegram_id: int) -> None:
    client = await _get_client(telegram_id)
    if client is None:
        return
    try:
        msgs = await client.get_messages(per_page=50)
    except PermissionError:
        log.warning("Poll: key rejected for user %s; skipping until they send a new key.", telegram_id)
        return
    except Exception as exc:
        log.warning("Poll failed for user %s: %s", telegram_id, type(exc).__name__)
        return
    for msg in msgs:
        key = _message_key(msg)
        number, sender, body = _number_of(msg), _sender_of(msg), _body_of(msg)
        otp = extract_otp(body)
        saved = store.save_message(telegram_id, number, sender, body, _time_of(msg) or None, otp, key)  # type: ignore[union-attr]
        if not saved:
            continue  # already seen — do not forward twice
        try:
            await app.bot.send_message(
                chat_id=telegram_id, text=_format_message_row(msg), parse_mode="HTML"
            )
        except Exception as exc:
            log.warning("Could not forward SMS to %s: %s", telegram_id, type(exc).__name__)


async def _poll_all_once(app: Application) -> None:
    """One poll cycle over every approved user, staggered 6s apart."""
    try:
        users = store.list_approved_users()  # type: ignore[union-attr]
        for user in users:
            await poll_one_user(app, int(user["telegram_id"]))
            await asyncio.sleep(6)  # stagger between accounts
    except Exception as exc:
        log.warning("Poll cycle error: %s", type(exc).__name__)


async def poller_loop(app: Application) -> None:
    """Fallback poller (the webhook is the primary fast path).

    OFF by default (ENABLE_POLLER=1 turns it on, local dev only).
    When off, the loop sleeps until POST /poll-now sets _poll_now,
    runs exactly one cycle, then sleeps again. When on, it runs one
    cycle every POLL_INTERVAL (default 10s = 6 requests/min per
    user, inside the portal limit of 60/min per account; users are
    staggered 6s apart inside each cycle). Render free cannot run a
    24h poller (15-minute idle sleep, no free background worker),
    so fast OTPs must come from the webhook / iVAS forwarding,
    not from polling alone.
    """
    await asyncio.sleep(10)  # let the bot start first
    while True:
        if ENABLE_POLLER:
            await _poll_all_once(app)
            await asyncio.sleep(max(POLL_INTERVAL, 10))
            continue
        # Wait for a /poll-now trigger, checking every 30s so the
        # loop can notice the event without busy-waiting.
        for _ in range(60):
            if _poll_now.is_set():
                _poll_now.clear()
                await _poll_all_once(app)
                break
            await asyncio.sleep(30)


async def post_init(app: Application) -> None:
    asyncio.create_task(poller_loop(app))


# ---------------------------------------------------------------------------
# Tiny HTTP server: /health for Render, /poll-now for cron-job.org
# ---------------------------------------------------------------------------
class _Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):  # keep logs quiet
        pass

    def _send(self, code: int, body: dict) -> None:
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path in ("/", "/health"):
            self._send(200, {"ok": True, "service": "ivas-telegram-bot"})
        else:
            self._send(404, {"ok": False})

    def do_POST(self):
        if self.path != "/poll-now":
            self._send(404, {"ok": False})
            return
        secret = os.environ.get("CRON_SECRET", "")
        if not secret or self.headers.get("X-Cron-Secret") != secret:
            self._send(401, {"ok": False, "error": "unauthorised"})
            return
        _poll_now.set()
        self._send(202, {"ok": True, "message": "poll triggered"})


def _start_health_server() -> None:
    port = int(os.environ.get("PORT", "10000"))
    server = ThreadingHTTPServer(("0.0.0.0", port), _Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    log.info("Health server listening on port %d", port)


# ---------------------------------------------------------------------------
# Entry point
# ---------------------------------------------------------------------------
def build_app() -> Application:
    global store
    token = os.environ.get("TELEGRAM_BOT_TOKEN", "")
    if not token:
        raise RuntimeError("TELEGRAM_BOT_TOKEN is not set.")
    store = Store()
    app = Application.builder().token(token).post_init(post_init).build()
    app.add_handler(CommandHandler("start", cmd_start))
    app.add_handler(CommandHandler("help", cmd_help))
    app.add_handler(CommandHandler("cancel", cmd_cancel))
    app.add_handler(CommandHandler("numbers", cmd_numbers))
    app.add_handler(CommandHandler("live", cmd_live))
    app.add_handler(CommandHandler("search", cmd_search))
    app.add_handler(CommandHandler("stats", cmd_stats))
    app.add_handler(CommandHandler("balance", cmd_balance))
    app.add_handler(CommandHandler("webhook", cmd_webhook))
    app.add_handler(CallbackQueryHandler(on_approval_button, pattern=r"^(approve|reject):"))
    app.add_handler(CallbackQueryHandler(on_range_button, pattern=r"^rng:"))
    app.add_handler(CallbackQueryHandler(on_menu_button, pattern=r"^menu:"))
    # Plain text: either an API key being sent, or a stray message.
    app.add_handler(MessageHandler(filters.TEXT & ~filters.COMMAND, on_text_message))
    return app


def main() -> None:
    _start_health_server()
    app = build_app()
    webhook_url = os.environ.get("WEBHOOK_URL", "")
    if webhook_url:
        port = int(os.environ.get("PORT", "10000"))
        log.info("Starting in webhook mode.")
        app.run_webhook(listen="0.0.0.0", port=port, webhook_url=webhook_url)
    else:
        log.info("Starting in long-polling mode.")
        app.run_polling(allowed_updates=Update.ALL_TYPES)


if __name__ == "__main__":
    main()
