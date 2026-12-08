-- Security check (8 Dec): close what anon (no sign-in) could reach.
-- 1) prep views: already security_invoker (anon saw 0 rows); drop anon select anyway.
revoke select on public.prep_overview, public.prep_attendance_summary, public.prep_payment_summary,
  public.prep_score_summary, public.prep_id_card_status, public.prep_possible_duplicates from anon;

-- 2) Internal helpers with no caller check: only the server (service role / other definer functions) may run them.
revoke execute on function public.force_signout(text), public.app_sync_prep_roles(text),
  public.prep_link_cards(), public.prep_student_for_card_name(text) from public, anon, authenticated;

-- 3) Staff-only (floor runsheets, school lookup): signed-in only.
revoke execute on function public.cb_day_runsheet_set(uuid, text, uuid), public.cb_runsheet_delete(uuid),
  public.cb_runsheet_live_save(uuid, text, integer, integer, jsonb), public.cb_runsheet_get(uuid),
  public.cb_runsheets_list(), public.cb_runsheet_for_slot(uuid, text), public.ge_floor_steps(uuid, text),
  public.cb_bb_time_groups(), public.efc_school(text) from public, anon;
grant execute on function public.cb_day_runsheet_set(uuid, text, uuid), public.cb_runsheet_delete(uuid),
  public.cb_runsheet_live_save(uuid, text, integer, integer, jsonb), public.cb_runsheet_get(uuid),
  public.cb_runsheets_list(), public.cb_runsheet_for_slot(uuid, text), public.ge_floor_steps(uuid, text),
  public.cb_bb_time_groups(), public.efc_school(text) to authenticated;
