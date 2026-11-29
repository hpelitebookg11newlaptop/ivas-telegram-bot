-- iVAS Telegram Bot — Supabase schema
-- Project: ivas-telegram-bot (https://iypahipohifnfikdvojf.supabase.co)
-- Region: Singapore (ap-southeast-1), Free plan.
-- DO NOT run this in the RedLife-Rangpur project. Run it only in the
-- ivas-telegram-bot project: Supabase Dashboard > SQL Editor > New query.
--
-- Security model:
--   * The bot uses the SERVICE ROLE key (server side only) and bypasses RLS.
--   * No anon / authenticated (end-user) role gets any access to these
--     tables. There is deliberately NO policy for anon or authenticated.
--   * iVAS API keys are stored ENCRYPTED (Fernet, BOT_ENCRYPTION_KEY).
--     Never store them in plaintext, never print them in logs.

-- ---------------------------------------------------------------------------
-- bot_users: everyone who pressed /start on the public bot
-- ---------------------------------------------------------------------------
create table if not exists public.bot_users (
  telegram_id  bigint primary key,
  username     text,
  first_name   text,
  status       text not null default 'pending'
               check (status in ('pending', 'approved', 'blocked')),
  is_admin     boolean not null default false,
  requested_at timestamptz not null default now(),
  approved_by  bigint,
  approved_at  timestamptz
);

-- ---------------------------------------------------------------------------
-- user_ivas_keys: one encrypted iVAS API key per approved user
-- api_key_encrypted holds a Fernet token (base64 text), NOT the raw key.
-- ---------------------------------------------------------------------------
create table if not exists public.user_ivas_keys (
  telegram_id       bigint primary key
                    references public.bot_users (telegram_id) on delete cascade,
  api_key_encrypted text not null,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- messages: every SMS the poller / webhook saw, per user (isolated by
-- telegram_id). message_id is the iVAS message id; unique so a retry or a
-- second poll can never save the same SMS twice.
-- ---------------------------------------------------------------------------
create table if not exists public.messages (
  id          bigint generated always as identity primary key,
  telegram_id bigint not null
              references public.bot_users (telegram_id) on delete cascade,
  ivas_number text,
  sender      text,
  body        text,
  received_at timestamptz,
  otp         text,
  message_id  text unique
);

create index if not exists messages_telegram_id_idx
  on public.messages (telegram_id, received_at desc);
create index if not exists messages_search_idx
  on public.messages (telegram_id, ivas_number, otp);

-- ---------------------------------------------------------------------------
-- number_snapshots: daily copy of each user's numbers (from GET /numbers),
-- so /numbers works fast and ranges can be listed even if iVAS is slow.
-- ---------------------------------------------------------------------------
create table if not exists public.number_snapshots (
  id          bigint generated always as identity primary key,
  telegram_id bigint not null
              references public.bot_users (telegram_id) on delete cascade,
  ivas_number text not null,
  range_name  text,
  rate        numeric,
  snapshot_at timestamptz not null default now(),
  unique (telegram_id, ivas_number)
);

create index if not exists number_snapshots_user_range_idx
  on public.number_snapshots (telegram_id, range_name);

-- ---------------------------------------------------------------------------
-- webhook_tokens: one personal webhook URL token per approved user.
-- The Edge Function (supabase/functions/ivas-webhook) accepts
--   .../ivas-webhook?token=<token>
-- and routes the incoming iVAS event to that user only. The token is a
-- random secret (NOT the user's iVAS key, NOT the Telegram token). If a
-- token ever leaks, delete the row and ask the bot for a new one
-- (/webhook generates a fresh token). Never show a token to anyone
-- except its owner, inside Telegram.
-- ---------------------------------------------------------------------------
create table if not exists public.webhook_tokens (
  telegram_id bigint primary key
              references public.bot_users (telegram_id) on delete cascade,
  token       text not null unique,
  created_at  timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- bot_state: per-user transient state for the Supabase-only bot
-- (supabase/functions/telegram-bot). Edge Functions are stateless, so
-- "waiting for this user to send their iVAS key" cannot live in
-- memory the way the old Render bot did (bot/main.py context.user_data).
-- awaiting_key = true means the next plain-text message from that user
-- is treated as their iVAS API key (then deleted and encrypted).
-- ---------------------------------------------------------------------------
create table if not exists public.bot_state (
  telegram_id  bigint primary key
               references public.bot_users (telegram_id) on delete cascade,
  awaiting_key boolean not null default false,
  updated_at   timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- Row Level Security: ON for every table, service-role only.
-- Supabase service_role bypasses RLS by design; the policies below make
-- the intent explicit and leave anon / authenticated with zero access.
-- ---------------------------------------------------------------------------
alter table public.bot_users        enable row level security;
alter table public.user_ivas_keys   enable row level security;
alter table public.messages         enable row level security;
alter table public.number_snapshots enable row level security;
alter table public.webhook_tokens   enable row level security;
alter table public.bot_state        enable row level security;

drop policy if exists "service role only" on public.bot_users;
create policy "service role only" on public.bot_users
  for all to service_role using (true) with check (true);

drop policy if exists "service role only" on public.user_ivas_keys;
create policy "service role only" on public.user_ivas_keys
  for all to service_role using (true) with check (true);

drop policy if exists "service role only" on public.messages;
create policy "service role only" on public.messages
  for all to service_role using (true) with check (true);

drop policy if exists "service role only" on public.number_snapshots;
create policy "service role only" on public.number_snapshots
  for all to service_role using (true) with check (true);

drop policy if exists "service role only" on public.webhook_tokens;
create policy "service role only" on public.webhook_tokens
  for all to service_role using (true) with check (true);

drop policy if exists "service role only" on public.bot_state;
create policy "service role only" on public.bot_state
  for all to service_role using (true) with check (true);
