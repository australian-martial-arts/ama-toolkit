-- Toolkit remote control (Tate only): every staff page that loads idle-logout.js also loads remote.js, which reports
-- what the screen is showing (tk_screens) and runs commands Tate sends from /control/ (tk_cmds): open a page, reload,
-- show a message (with a read receipt), sign out. Every command is kept in tk_cmds as the log.

create table if not exists public.tk_screens (
  device_id text primary key, user_id uuid, email text, label text, path text, title text, hidden boolean not null default false,
  at timestamptz not null default now());
create index if not exists tk_screens_at on public.tk_screens (at desc);
alter table public.tk_screens enable row level security;

create table if not exists public.tk_cmds (
  id bigserial primary key, device_id text not null, cmd jsonb not null, created_at timestamptz not null default now(),
  by_email text, shown_at timestamptz, read_at timestamptz);
create index if not exists tk_cmds_pending on public.tk_cmds (device_id) where shown_at is null;
alter table public.tk_cmds enable row level security;

create or replace function public.tk_is_boss() returns boolean language sql stable security definer set search_path = public as $$
  select lower(coalesce(auth.jwt()->>'email', '')) = 'theggatonklenner@gmail.com' $$;

-- A screen reports in; gets back any commands waiting for it (marked shown as they're handed over)
create or replace function public.tk_beat(p_device text, p_path text, p_title text, p_hidden boolean, p_label text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me text := lower(coalesce(auth.jwt()->>'email', '')); r jsonb;
begin
  if auth.uid() is null or coalesce(p_device, '') = '' or length(p_device) > 80 then return '[]'; end if;
  insert into tk_screens(device_id, user_id, email, label, path, title, hidden, at)
  values (p_device, auth.uid(), me, left(p_label, 60), left(p_path, 300), left(p_title, 160), coalesce(p_hidden, false), now())
  on conflict (device_id) do update set user_id = excluded.user_id, email = excluded.email, label = excluded.label, path = excluded.path,
    title = excluded.title, hidden = excluded.hidden, at = now();
  with p as (update tk_cmds set shown_at = now() where device_id = p_device and shown_at is null and created_at > now() - interval '5 minutes' returning id, cmd)
  select coalesce(jsonb_agg(jsonb_build_object('id', id, 'cmd', cmd) order by id), '[]') into r from p;
  return r;
end $$;

create or replace function public.tk_cmd_read(p_id bigint) returns void
language plpgsql security definer set search_path = public as $$
begin
  update tk_cmds c set read_at = now() where c.id = p_id and c.read_at is null
    and exists (select 1 from tk_screens s where s.device_id = c.device_id and s.user_id = auth.uid());
end $$;

create or replace function public.tk_send(p_devices text[], p_cmd jsonb) returns int
language plpgsql security definer set search_path = public as $$
declare d text; n int := 0; k text := p_cmd->>'do';
begin
  if not public.tk_is_boss() then raise exception 'Only Tate can control screens.' using errcode = '42501'; end if;
  if k not in ('reload', 'open', 'message', 'signout') then raise exception 'Unknown command.'; end if;
  if k = 'open' and coalesce(p_cmd->>'url', '') !~ '^/[^/]' and coalesce(p_cmd->>'url', '') <> '/' then raise exception 'Pages on the Toolkit only (start with /).'; end if;
  if k = 'message' and length(coalesce(p_cmd->>'text', '')) not between 1 and 500 then raise exception 'Write a message (up to 500 characters).'; end if;
  foreach d in array coalesce(p_devices, '{}') loop
    insert into tk_cmds(device_id, cmd, by_email) values (d, p_cmd, lower(auth.jwt()->>'email')); n := n + 1;
  end loop;
  return n;
end $$;

-- Screens seen in the last 12 hours, with who's on them (cb_staff name by email or hub mobile) and the last command sent
create or replace function public.tk_screens_list() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.tk_is_boss() then raise exception 'not allowed' using errcode = '42501'; end if;
  return coalesce((select jsonb_agg(x order by x->>'name', x->>'device_id') from (
    select jsonb_build_object('device_id', s.device_id, 'email', s.email, 'label', s.label, 'path', s.path, 'title', s.title, 'hidden', s.hidden,
      'at', extract(epoch from s.at),
      'name', coalesce((select st.name from cb_staff st where lower(st.email) = s.email or (st.hub_mobile9 is not null and s.email = 'hub-' || st.hub_mobile9 || '@staff.amatoolkit.local') limit 1),
                       case when s.email = 'theggatonklenner@gmail.com' then 'Tate' else split_part(s.email, '@', 1) end),
      'last', (select jsonb_build_object('id', c.id, 'cmd', c.cmd, 'at', extract(epoch from c.created_at), 'shown', extract(epoch from c.shown_at), 'read', extract(epoch from c.read_at))
               from tk_cmds c where c.device_id = s.device_id order by c.id desc limit 1)) x
    from tk_screens s where s.at > now() - interval '12 hours') q), '[]');
end $$;

revoke all on function public.tk_beat(text, text, text, boolean, text), public.tk_cmd_read(bigint), public.tk_send(text[], jsonb), public.tk_screens_list(), public.tk_is_boss() from public, anon;
grant execute on function public.tk_beat(text, text, text, boolean, text), public.tk_cmd_read(bigint), public.tk_send(text[], jsonb), public.tk_screens_list(), public.tk_is_boss() to authenticated;
