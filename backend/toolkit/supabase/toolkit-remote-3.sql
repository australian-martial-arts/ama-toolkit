-- Follow me fix: followers go to the last real page Tate looked at on ANY of his devices
-- (skips the Control page and hidden tabs, so staying on Control no longer blocks it).
alter table public.tk_screens add column if not exists lead_path text, add column if not exists lead_at timestamptz;

create or replace function public.tk_beat(p_device text, p_path text, p_title text, p_hidden boolean, p_label text, p_flags jsonb default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare me text := lower(coalesce(auth.jwt()->>'email', '')); r jsonb; lead boolean := not coalesce(p_hidden, false) and coalesce(p_path, '') !~ '^/control/';
begin
  if auth.uid() is null or coalesce(p_device, '') = '' or length(p_device) > 80 then return '[]'; end if;
  insert into tk_screens(device_id, user_id, email, label, path, title, hidden, flags, at, lead_path, lead_at)
  values (p_device, auth.uid(), me, left(p_label, 60), left(p_path, 300), left(p_title, 160), coalesce(p_hidden, false), coalesce(p_flags, '{}'), now(),
          case when lead then left(p_path, 300) end, case when lead then now() end)
  on conflict (device_id) do update set user_id = excluded.user_id, email = excluded.email, label = excluded.label, path = excluded.path,
    title = excluded.title, hidden = excluded.hidden, flags = case when p_flags is null then tk_screens.flags else excluded.flags end, at = now(),
    lead_path = case when lead then excluded.path else tk_screens.lead_path end,
    lead_at = case when lead then now() else tk_screens.lead_at end;
  with p as (update tk_cmds set shown_at = now() where device_id = p_device and shown_at is null and created_at > now() - interval '5 minutes' returning id, cmd)
  select coalesce(jsonb_agg(jsonb_build_object('id', id, 'cmd', cmd) order by id), '[]') into r from p;
  return r;
end $$;

create or replace function public.tk_follow_get(p_leader text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if auth.uid() is null then return null; end if;
  return (select jsonb_build_object('path', lead_path, 'at', extract(epoch from lead_at)) from tk_screens
          where email = 'theggatonklenner@gmail.com' and lead_path is not null and lead_at > now() - interval '30 minutes'
          order by lead_at desc limit 1);
end $$;
