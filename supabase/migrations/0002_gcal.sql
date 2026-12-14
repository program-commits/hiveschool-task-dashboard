-- Google Calendar sync. Only the gcal Edge Function (service role) reads or writes these tables.
create table if not exists public.gcal_tokens (
  user_key text primary key references public.people(key) on delete cascade,
  refresh_token text not null,
  google_email text,
  connected_at timestamptz not null default now(),
  last_sync timestamptz,
  last_error text
);
create table if not exists public.gcal_events (
  task_id text not null,
  user_key text not null references public.people(key) on delete cascade,
  ref text not null,
  event_id text not null,
  hash text,
  primary key (task_id, user_key, ref)
);
alter table public.gcal_tokens enable row level security;
alter table public.gcal_events enable row level security;
revoke all on public.gcal_tokens, public.gcal_events from anon, authenticated;
