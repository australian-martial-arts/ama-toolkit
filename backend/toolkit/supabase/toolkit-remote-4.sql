-- Control for Mark too (8 Dec). Mark can't see, control or snapshot Tate's screens.
-- Commands carry who sent them ("from"), set here so it can't be faked. Follow me follows whoever sent it.
create or replace function public.tk_is_boss() returns boolean language sql stable as $$
  select lower(coalesce(auth.jwt()->>'email', '')) in ('theggatonklenner@gmail.com', 'hub-432917313@staff.amatoolkit.local') $$;
create or replace function public.tk_me_tate() returns boolean language sql stable as $$
  select lower(coalesce(auth.jwt()->>'email', '')) = 'theggatonklenner@gmail.com' $$;

create or replace function public.tk_send(p_devices text[], p_cmd jsonb) returns int
language plpgsql security definer set search_path = public as $$
declare d text; n int := 0; k text := p_cmd->>'do'; me text := lower(coalesce(auth.jwt()->>'email', ''));
begin
  if not public.tk_is_boss() then raise exception 'Only Tate and Mark can control screens.' using errcode = '42501'; end if;
  if k not in ('reload', 'open', 'message', 'signout', 'follow', 'unfollow', 'lock', 'unlock', 'snap', 'awake', 'buzz') then raise exception 'Unknown command.'; end if;
  if k in ('open', 'lock') and coalesce(p_cmd->>'url', '') !~ '^/[^/]' and coalesce(p_cmd->>'url', '') <> '/' then raise exception 'Pages on the Toolkit only (start with /).'; end if;
  if k = 'message' and length(coalesce(p_cmd->>'text', '')) not between 1 and 500 then raise exception 'Write a message (up to 500 characters).'; end if;
  if not public.tk_me_tate() and exists (select 1 from tk_screens where device_id = any(p_devices) and email = 'theggatonklenner@gmail.com') then
    raise exception 'That screen is not yours to control.' using errcode = '42501'; end if;
  p_cmd := p_cmd || jsonb_build_object('from', case when public.tk_me_tate() then 'Tate' else 'Mark' end);
  foreach d in array coalesce(p_devices, '{}') loop
    insert into tk_cmds(device_id, cmd, by_email) values (d, p_cmd, me); n := n + 1;
  end loop;
  return n;
end $$;

create or replace function public.tk_snap_get(p_device text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.tk_is_boss() then raise exception 'not allowed' using errcode = '42501'; end if;
  if not public.tk_me_tate() and exists (select 1 from tk_screens where device_id = p_device and email = 'theggatonklenner@gmail.com') then return null; end if;
  return (select jsonb_build_object('img', result, 'at', extract(epoch from created_at)) from tk_cmds
          where device_id = p_device and cmd->>'do' = 'snap' and result is not null order by id desc limit 1);
end $$;

-- Follow me: the leader device's owner; go to the last real page they opened on any of their devices
create or replace function public.tk_follow_get(p_leader text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare who text;
begin
  if auth.uid() is null then return null; end if;
  select email into who from tk_screens where device_id = p_leader;
  if who is null or who not in ('theggatonklenner@gmail.com', 'hub-432917313@staff.amatoolkit.local') then return null; end if;
  return (select jsonb_build_object('path', lead_path, 'at', extract(epoch from lead_at)) from tk_screens
          where email = who and lead_path is not null and lead_at > now() - interval '30 minutes'
          order by lead_at desc limit 1);
end $$;
grant execute on function public.tk_me_tate() to authenticated;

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
    from tk_screens s where s.at > now() - interval '12 hours'
      and (public.tk_me_tate() or s.email <> 'theggatonklenner@gmail.com')) q), '[]');
end $$;
