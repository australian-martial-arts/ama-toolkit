-- 9 Dec 2026 (Tate): Cards to write shows every Black Belt Club invite, including students on the skip list
-- (cb_students hides them). Returns the invited, not-yet-written students that cb_students leaves out.
create or replace function public.cb_bbc_skipped_invites()
returns table (member_key text, full_name text, guardian_name text, location text, belt text, programme text, date_of_birth text,
               bbc_invited_at timestamptz, bbc_invited_by text, bbc_written_at timestamptz, bbc_written_by text, skip_reason text)
language sql stable security definer set search_path = public as $$
  select m.member_key, m.full_name, m.guardian_name,
         coalesce(nullif(btrim(m.location), ''), case split_part(m.efc_reference, '-', 2) when '023' then 'Marrickville' when '256' then 'Sydenham'
           when '257' then 'West' when '258' then 'Concord' when '3096' then 'Sylvania' end),
         g.belt, g.programme, m.date_of_birth, m.bbc_invited_at, m.bbc_invited_by, m.bbc_written_at, m.bbc_written_by,
         (select k.reason from cb_skip k where k.member_key = m.member_key limit 1)
  from efc_members m
  left join lateral (select g.belt, g.programme from efc_grades g where g.member_key = m.member_key order by (g.programme = 'Taekwondo') desc limit 1) g on true
  where public.app_any('cb') and m.bbc_invited_at is not null and m.bbc_written_at is null
    and exists (select 1 from cb_skip k where k.member_key = m.member_key and (k.until is null or k.until >= current_date));
$$;
revoke all on function public.cb_bbc_skipped_invites() from public, anon;
grant execute on function public.cb_bbc_skipped_invites() to authenticated;
