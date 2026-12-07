-- Floor plan, coloured belt days:
--  1. Curriculum ticks shared by everyone on the day (Present and the side panel), so a tick shows on every screen and
--     survives a reload. Keys are "<belt>|<component>|<item index>".
--  2. Control: an admin (Tate) sends a command to other people's floor screens (Sarah, Mark, Hakan): reload, which
--     screen to show, which group, open Present at a group/move, certificates, close. Each screen polls for its own.

create table if not exists public.cb_floor_said (
  day_id uuid not null, key text not null, at timestamptz not null default now(),
  primary key (day_id, key));
alter table public.cb_floor_said enable row level security;   -- read and written only through the functions below

create or replace function public.cb_said_set(p_day uuid, p_key text, p_on boolean) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.cb_has_cb(array['view','days','readiness','results','calls','texts','payments']) then raise exception 'not allowed' using errcode = '42501'; end if;
  if p_key is null or length(p_key) > 200 then raise exception 'bad tick'; end if;
  if p_on then insert into cb_floor_said(day_id, key) values (p_day, p_key) on conflict do nothing;
  else delete from cb_floor_said where day_id = p_day and key = p_key; end if;
end $$;

create or replace function public.cb_said_get(p_day uuid) returns text[]
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.cb_has_cb(array['view','days','readiness','results','calls','texts','payments']) then raise exception 'not allowed' using errcode = '42501'; end if;
  return coalesce((select array_agg(key) from cb_floor_said where day_id = p_day), '{}');
end $$;

create table if not exists public.cb_floor_control (
  day_id uuid not null, email text not null, cmd jsonb not null, at timestamptz not null default now(), by_email text,
  primary key (day_id, email));
alter table public.cb_floor_control enable row level security;

create or replace function public.cb_floor_control_set(p_day uuid, p_emails text[], p_cmd jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare me text := lower(coalesce(auth.jwt()->>'email', '')); e text;
begin
  if not (public.cb_has_cb(array['admin']) or me = 'theggatonklenner@gmail.com') then raise exception 'Only an admin can control other screens.' using errcode = '42501'; end if;
  if p_emails is null or array_length(p_emails, 1) is null or array_length(p_emails, 1) > 10 then raise exception 'Pick who to control.'; end if;
  foreach e in array p_emails loop
    insert into cb_floor_control(day_id, email, cmd, at, by_email) values (p_day, lower(e), p_cmd, now(), me)
    on conflict (day_id, email) do update set cmd = excluded.cmd, at = now(), by_email = me;
  end loop;
end $$;

create or replace function public.cb_floor_control_get(p_day uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare me text := lower(coalesce(auth.jwt()->>'email', ''));
begin
  if not public.cb_has_cb(array['view','days','readiness','results','calls','texts','payments']) then raise exception 'not allowed' using errcode = '42501'; end if;
  return (select jsonb_build_object('at', extract(epoch from at), 'cmd', cmd, 'by', by_email) from cb_floor_control where day_id = p_day and email = me);
end $$;

revoke all on function public.cb_said_set(uuid, text, boolean), public.cb_said_get(uuid), public.cb_floor_control_set(uuid, text[], jsonb), public.cb_floor_control_get(uuid) from public, anon;
grant execute on function public.cb_said_set(uuid, text, boolean), public.cb_said_get(uuid), public.cb_floor_control_set(uuid, text[], jsonb), public.cb_floor_control_get(uuid) to authenticated;

-- 3. What each floor screen is showing (for the Control panel): each screen reports its view / group / Present step.
create table if not exists public.cb_floor_seen (
  day_id uuid not null, email text not null, state jsonb not null default '{}', at timestamptz not null default now(),
  primary key (day_id, email));
alter table public.cb_floor_seen enable row level security;
create or replace function public.cb_floor_seen_set(p_day uuid, p_state jsonb) returns void
language plpgsql security definer set search_path = public as $$
declare me text := lower(coalesce(auth.jwt()->>'email', ''));
begin
  if me = '' or not public.cb_has_cb(array['view','days','readiness','results','calls','texts','payments']) then return; end if;
  if length(p_state::text) > 2000 then return; end if;
  insert into cb_floor_seen(day_id, email, state, at) values (p_day, me, coalesce(p_state, '{}'), now())
  on conflict (day_id, email) do update set state = excluded.state, at = now();
end $$;
create or replace function public.cb_floor_seen_get(p_day uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare me text := lower(coalesce(auth.jwt()->>'email', ''));
begin
  if not (public.cb_has_cb(array['admin']) or me = 'theggatonklenner@gmail.com') then raise exception 'not allowed' using errcode = '42501'; end if;
  return coalesce((select jsonb_object_agg(s.email, jsonb_build_object('state', s.state, 'at', extract(epoch from s.at),
      'cmd_at', (select extract(epoch from c.at) from cb_floor_control c where c.day_id = s.day_id and c.email = s.email)))
    from cb_floor_seen s where s.day_id = p_day), '{}');
end $$;
revoke all on function public.cb_floor_seen_set(uuid, jsonb), public.cb_floor_seen_get(uuid) from public, anon;
grant execute on function public.cb_floor_seen_set(uuid, jsonb), public.cb_floor_seen_get(uuid) to authenticated;
