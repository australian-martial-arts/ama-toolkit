-- amaos-grading-1: read access for AMA OS (ama_os_app login) to the grading data the hub reads today:
-- grading pace, grading money, grading numbers and the grading days for "Today & coming up".
-- Read only. Same data the hub gets through its keys (cb_settings.skip_key / hook_key), without AMA OS needing a key.
-- Granted to ama_os_app only (not anon or authenticated).

-- Grading pace: one row per PAID coloured-belt grading this round (same as public.cb_paid_summary)
create or replace function ama_os.grading_pace()
returns table (school text, belt_from text, amount numeric, paid_on date)
language sql stable security definer set search_path = public as $$
  select * from public.cb_paid_summary((select skip_key from public.cb_settings where id = 1));
$$;

-- Grading money (and per-student numbers behind it): same jsonb as public.hub_grading_money
create or replace function ama_os.grading_money()
returns jsonb language sql stable security definer set search_path = public as $$
  select public.hub_grading_money((select skip_key from public.cb_settings where id = 1));
$$;

-- Grading days from today on, with numbers per day (same days as cb { action: 'grading_days' })
create or replace view ama_os.grading_days as
select d.day_id,
       d.grading_date                                   as date,
       case when d.location ilike '%auburn%' or d.location = 'West' then 'Auburn' else d.location end as school,
       d.location                                       as venue,
       d.start_time,
       d.programme,
       coalesce(d.bb, false)                            as black_belt,
       coalesce(d.private, false)                       as private,
       case when coalesce(d.closed, false) then 'finished'
            when d.grading_date = (now() at time zone 'Australia/Sydney')::date then 'on'
            else 'scheduled' end                        as status,
       count(e.entry_id)                                as entries,
       count(e.entry_id) filter (where e.booked_at is not null or coalesce(e.paid, false)) as booked,
       count(e.entry_id) filter (where coalesce(e.paid, false))      as paid,
       count(e.entry_id) filter (where e.checked_in_at is not null)   as checked_in,
       'https://app.train-ama.com/grading/floor/?day=' || d.day_id     as floor_url
  from public.cb_days d
  left join public.cb_entries e on e.day_id = d.day_id
 where d.grading_date >= (now() at time zone 'Australia/Sydney')::date - 1
 group by d.day_id;
comment on view ama_os.grading_days is 'Grading days from yesterday on, with entry/booked/paid/checked-in counts. status: on | finished | scheduled.';

revoke all on function ama_os.grading_pace() from public, anon, authenticated;
revoke all on function ama_os.grading_money() from public, anon, authenticated;
revoke all on ama_os.grading_days from public, anon, authenticated;
grant execute on function ama_os.grading_pace() to ama_os_app;
grant execute on function ama_os.grading_money() to ama_os_app;
grant select on ama_os.grading_days to ama_os_app;
