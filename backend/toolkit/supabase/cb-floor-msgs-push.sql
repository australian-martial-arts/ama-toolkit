-- Floor messages also go to the recipient's phone as a push notification (devices saved from the floor page).
create or replace function public.cb_floor_msg_push() returns trigger language plpgsql security definer set search_path = public as $$
declare hs text;
begin
  select hook_secret into hs from push_config where id = 1;
  if hs is null or new.to_email is null then return new; end if;
  perform net.http_post(
    url := 'https://ptdrcxngaptcgswfbjhg.supabase.co/functions/v1/notify',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-hook-secret', hs),
    body := jsonb_build_object('kind', 'checkin_fail', 'job', jsonb_build_object(
      'emails', jsonb_build_array(new.to_email),
      'title', (case when new.urgent then 'URGENT from ' else 'Message from ' end) || coalesce(new.from_name, 'the floor'),
      'body', new.body,
      'url', '/grading/floor/?day=' || new.day_id)),
    timeout_milliseconds := 10000);
  return new;
exception when others then return new;   -- a push problem must never stop the message
end $$;
drop trigger if exists cb_floor_msgs_push on public.cb_floor_msgs;
create trigger cb_floor_msgs_push after insert on public.cb_floor_msgs for each row execute function public.cb_floor_msg_push();
