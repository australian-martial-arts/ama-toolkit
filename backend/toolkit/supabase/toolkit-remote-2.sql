-- Toolkit remote control, part 2: follow me, lock a screen, see their screen (snapshot), keep awake, buzz.
alter table public.tk_screens add column if not exists flags jsonb not null default '{}';   -- { lock, follow, awake } as the screen reports them
alter table public.tk_cmds add column if not exists result text;                           -- a snapshot (JPEG data URL) for 'snap'

drop function if exists public.tk_beat(text, text, text, boolean, text);
create or replace function public.tk_beat(p_device text, p_path text, p_title text, p_hidden boolean, p_label text, p_flags jsonb default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare me text := lower(coalesce(auth.jwt()->>'email', '')); r jsonb;
begin
  if auth.uid() is null or coalesce(p_device, '') = '' or length(p_device) > 80 then return '[]'; end if;
  insert into tk_screens(device_id, user_id, email, label, path, title, hidden, flags, at)
  values (p_device, auth.uid(), me, left(p_label, 60), left(p_path, 300), left(p_title, 160), coalesce(p_hidden, false), coalesce(p_flags, '{}'), now())
  on conflict (device_id) do update set user_id = excluded.user_id, email = excluded.email, label = excluded.label, path = excluded.path,
    title = excluded.title, hidden = excluded.hidden, flags = case when p_flags is null then tk_screens.flags else excluded.flags end, at = now();
  with p as (update tk_cmds set shown_at = now() where device_id = p_device and shown_at is null and created_at > now() - interval '5 minutes' returning id, cmd)
  select coalesce(jsonb_agg(jsonb_build_object('id', id, 'cmd', cmd) order by id), '[]') into r from p;
  return r;
end $$;

create or replace function public.tk_send(p_devices text[], p_cmd jsonb) returns int
language plpgsql security definer set search_path = public as $$
declare d text; n int := 0; k text := p_cmd->>'do';
begin
  if not public.tk_is_boss() then raise exception 'Only Tate can control screens.' using errcode = '42501'; end if;
  if k not in ('reload', 'open', 'message', 'signout', 'follow', 'unfollow', 'lock', 'unlock', 'snap', 'awake', 'buzz') then raise exception 'Unknown command.'; end if;
  if k in ('open', 'lock') and coalesce(p_cmd->>'url', '') !~ '^/[^/]' and coalesce(p_cmd->>'url', '') <> '/' then raise exception 'Pages on the Toolkit only (start with /).'; end if;
  if k = 'message' and length(coalesce(p_cmd->>'text', '')) not between 1 and 500 then raise exception 'Write a message (up to 500 characters).'; end if;
  foreach d in array coalesce(p_devices, '{}') loop
    insert into tk_cmds(device_id, cmd, by_email) values (d, p_cmd, lower(auth.jwt()->>'email')); n := n + 1;
  end loop;
  return n;
end $$;

-- Follow me: where the leader (one of Tate's devices) is now
create or replace function public.tk_follow_get(p_leader text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if auth.uid() is null then return null; end if;
  return (select jsonb_build_object('path', path, 'at', extract(epoch from at)) from tk_screens
          where device_id = p_leader and email = 'theggatonklenner@gmail.com' and at > now() - interval '2 minutes');
end $$;

-- See their screen: the screen uploads its snapshot; Tate reads the latest one
create or replace function public.tk_snap_put(p_id bigint, p_img text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if length(coalesce(p_img, '')) > 1500000 or p_img !~ '^data:image/(jpeg|png);base64,' then return; end if;
  update tk_cmds c set result = p_img where c.id = p_id and c.cmd->>'do' = 'snap'
    and exists (select 1 from tk_screens s where s.device_id = c.device_id and s.user_id = auth.uid());
end $$;
create or replace function public.tk_snap_get(p_device text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.tk_is_boss() then raise exception 'not allowed' using errcode = '42501'; end if;
  return (select jsonb_build_object('img', result, 'at', extract(epoch from created_at)) from tk_cmds
          where device_id = p_device and cmd->>'do' = 'snap' and result is not null order by id desc limit 1);
end $$;

-- the list now carries each screen's flags (lock / follow / awake)
create or replace function public.tk_screens_list() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.tk_is_boss() then raise exception 'not allowed' using errcode = '42501'; end if;
  return coalesce((select jsonb_agg(x order by x->>'name', x->>'device_id') from (
    select jsonb_build_object('device_id', s.device_id, 'email', s.email, 'label', s.label, 'path', s.path, 'title', s.title, 'hidden', s.hidden,
      'at', extract(epoch from s.at), 'flags', s.flags,
      'name', coalesce((select st.name from cb_staff st where lower(st.email) = s.email or (st.hub_mobile9 is not null and s.email = 'hub-' || st.hub_mobile9 || '@staff.amatoolkit.local') limit 1),
                       case when s.email = 'theggatonklenner@gmail.com' then 'Tate' else split_part(s.email, '@', 1) end),
      'snap_at', (select extract(epoch from c.created_at) from tk_cmds c where c.device_id = s.device_id and c.cmd->>'do' = 'snap' and c.result is not null order by c.id desc limit 1),
      'last', (select jsonb_build_object('id', c.id, 'cmd', c.cmd, 'at', extract(epoch from c.created_at), 'shown', extract(epoch from c.shown_at), 'read', extract(epoch from c.read_at))
               from tk_cmds c where c.device_id = s.device_id order by c.id desc limit 1)) x
    from tk_screens s where s.at > now() - interval '12 hours') q), '[]');
end $$;

revoke all on function public.tk_beat(text, text, text, boolean, text, jsonb), public.tk_send(text[], jsonb), public.tk_follow_get(text), public.tk_snap_put(bigint, text), public.tk_snap_get(text), public.tk_screens_list() from public, anon;
grant execute on function public.tk_beat(text, text, text, boolean, text, jsonb), public.tk_send(text[], jsonb), public.tk_follow_get(text), public.tk_snap_put(bigint, text), public.tk_snap_get(text), public.tk_screens_list() to authenticated;
