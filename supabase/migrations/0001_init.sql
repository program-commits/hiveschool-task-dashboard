-- Company task dashboard: schema, row level security and realtime.

create table public.departments (
  name text primary key,
  sort int not null default 0
);

create table public.people (
  key text primary key,
  name text not null,
  role text not null default '',
  slack_id text not null default '',
  depts text[] not null default '{}',
  gone boolean not null default false,
  was text[] not null default '{}',
  email text unique,
  user_id uuid unique references auth.users(id) on delete set null,
  phone text,
  is_admin boolean not null default false,
  must_change boolean not null default true,
  sort int not null default 0,
  created_at timestamptz not null default now()
);

create table public.tasks (
  id text primary key,
  data jsonb not null,
  by_key text generated always as (data->>'by') stored,
  owner_key text generated always as (data->>'owner') stored,
  co_key text generated always as (data->>'co') stored,
  grp text generated always as (data->>'group') stored,
  updated_at timestamptz not null default now()
);
create index tasks_by on public.tasks(by_key);
create index tasks_owner on public.tasks(owner_key);
create index tasks_co on public.tasks(co_key);
create index tasks_grp on public.tasks(grp);

-- Non-secret settings, such as the Google OAuth client id.
create table public.settings (
  key text primary key,
  value jsonb not null
);

-- Who is signed in, as a team member key. Null for anyone not on the team.
create function public.me_key() returns text
language sql stable security definer set search_path = public as $$
  select key from people where user_id = auth.uid() and not gone
$$;

create function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce((select is_admin from people where user_id = auth.uid() and not gone), false)
$$;

-- Team-task groups the signed-in person takes part in, so they can see the other copies.
create function public.my_groups() returns text[]
language sql stable security definer set search_path = public as $$
  select coalesce(array_agg(distinct grp), '{}') from tasks
  where grp is not null and public.me_key() in (by_key, owner_key, co_key)
$$;

create function public.touch() returns trigger language plpgsql set search_path = public as $$
begin new.updated_at = now(); return new; end $$;
create trigger tasks_touch before update on public.tasks for each row execute function public.touch();

-- Self-service: store my mobile number flag and clear the "must change password" flag.
create function public.password_changed() returns void
language sql security definer set search_path = public as $$
  update people set must_change = false where user_id = auth.uid()
$$;

alter table public.departments enable row level security;
alter table public.people enable row level security;
alter table public.tasks enable row level security;
alter table public.settings enable row level security;

create policy "team reads departments" on public.departments for select to authenticated using (public.me_key() is not null);
create policy "admin writes departments" on public.departments for all to authenticated using (public.is_admin()) with check (public.is_admin());

create policy "team reads people" on public.people for select to authenticated using (public.me_key() is not null);
create policy "admin updates people" on public.people for update to authenticated using (public.is_admin()) with check (public.is_admin());

create policy "team reads settings" on public.settings for select to authenticated using (public.me_key() is not null);
create policy "admin writes settings" on public.settings for all to authenticated using (public.is_admin()) with check (public.is_admin());

create policy "read own tasks" on public.tasks for select to authenticated using (
  public.is_admin()
  or public.me_key() in (by_key, owner_key, co_key)
  or (grp is not null and grp = any(public.my_groups()))
);
create policy "allocate as myself" on public.tasks for insert to authenticated with check (
  public.me_key() is not null and (by_key = public.me_key() or public.is_admin())
);
create policy "update own tasks" on public.tasks for update to authenticated
  using (public.is_admin() or public.me_key() in (by_key, owner_key, co_key))
  with check (public.is_admin() or public.me_key() in (by_key, owner_key, co_key));
create policy "allocator deletes" on public.tasks for delete to authenticated using (
  public.is_admin() or by_key = public.me_key()
);

revoke execute on function public.me_key() from anon, public;
revoke execute on function public.is_admin() from anon, public;
revoke execute on function public.my_groups() from anon, public;
revoke execute on function public.password_changed() from anon, public;
grant execute on function public.me_key() to authenticated;
grant execute on function public.is_admin() to authenticated;
grant execute on function public.my_groups() to authenticated;
grant execute on function public.password_changed() to authenticated;

alter publication supabase_realtime add table public.tasks, public.people, public.departments, public.settings;
