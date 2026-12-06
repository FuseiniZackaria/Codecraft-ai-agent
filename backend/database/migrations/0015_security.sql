-- 0015 - Security alerts and account locks (backend/core/security).
-- Run in the Supabase SQL editor, in this order. Safe to run more than once.
-- Back up first:  node backend/scripts/backup-db.js --label=before-0015

-- 1. One row per alert-worthy security event (never one per request).
--    Rows older than 90 days are deleted by the backend once a day.
create table if not exists security_events (
  id               bigint generated always as identity primary key,
  type             text not null,          -- e.g. failed_login_ip, probe, scanner, account_locked
  severity         text not null,          -- HIGH | MEDIUM | LOW
  ip               text,
  email_attempted  text,                   -- cleaned, max ~100 chars
  path             text,                   -- cleaned, max ~100 chars
  method           text,
  user_agent       text,                   -- cleaned, max ~100 chars
  count            integer,
  details          jsonb not null default '{}',
  alerted          boolean not null default false,
  created_at       timestamptz not null default now()
);
create index if not exists security_events_created on security_events (created_at);
create index if not exists security_events_ip_created on security_events (ip, created_at);

-- 2. Locks of REAL accounts after too many failed sign-ins (only the owner unlocks).
--    locked_until null = locked until the owner unlocks it.
create table if not exists account_locks (
  email         text primary key,          -- lowercased, trimmed
  locked_at     timestamptz not null default now(),
  locked_until  timestamptz,
  failed_count  integer not null default 0,
  last_ip       text,
  cleared_by    text,
  cleared_at    timestamptz
);

-- Row level security ON with NO policies: only the backend (service key) can read
-- or write these - never the public anon key.
alter table security_events enable row level security;
alter table account_locks enable row level security;
