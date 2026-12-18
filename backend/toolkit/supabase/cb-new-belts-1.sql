-- cb-new-belts-1 (19 Dec 2026, Tate): a kept copy of every new belt earned at a coloured-belt grading, and AMA OS read access.
-- Applied in Supabase as migration cb_new_belts. Same day: everyone who attended a grading (1 Nov - 19 Dec) with no result
-- was marked passed (result_by 'Tate (attended = passed, 19 Dec)'), plus Coco and Atlas Dodds (private grading 15 Dec).
create table if not exists public.cb_new_belts (
  entry_id uuid primary key, member_key text, full_name text not null, school text, programme text, belt_from text,
  new_belt text not null, grading_date date, grading_location text, passed_at timestamptz, recorded_at timestamptz not null default now()
);
alter table public.cb_new_belts enable row level security;
create policy "read" on public.cb_new_belts for select to authenticated using (app_any('cb'));
create or replace function public.cb_new_belt_keep() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.result = 'pass' and new.belt_to is not null then
    insert into cb_new_belts (entry_id, member_key, full_name, school, programme, belt_from, new_belt, grading_date, grading_location, passed_at)
    select new.entry_id, new.member_key, new.full_name, new.school, coalesce(new.to_programme, d.programme), new.belt_from, new.belt_to, d.grading_date, d.location, coalesce(new.result_at, now())
      from cb_days d where d.day_id = new.day_id
    on conflict (entry_id) do update set new_belt = excluded.new_belt, belt_from = excluded.belt_from, full_name = excluded.full_name, passed_at = excluded.passed_at;
  end if;
  return new;
end $$;
drop trigger if exists cb_new_belt_keep on public.cb_entries;
create trigger cb_new_belt_keep after insert or update of result, belt_to on public.cb_entries for each row execute function public.cb_new_belt_keep();
create or replace view ama_os.grading_new_belts as
select n.full_name, n.member_key, case when n.member_key like 'efc:%' then substr(n.member_key, 5) end as efc_member_id,
       case when n.school = 'West' then 'Auburn' else n.school end as school, n.programme, n.belt_from, n.new_belt,
       n.grading_date, case when n.grading_location = 'West' then 'Auburn' else n.grading_location end as grading_location, n.passed_at
  from public.cb_new_belts n;
revoke all on ama_os.grading_new_belts from public, anon, authenticated;
grant select on ama_os.grading_new_belts to ama_os_app;
