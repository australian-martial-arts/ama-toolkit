-- 8 Dec 2026 (Tate): see whether families open their grading photo links.
alter table public.cb_entries add column if not exists photo_opened_at timestamptz;      -- first open
alter table public.cb_entries add column if not exists photo_last_opened_at timestamptz;
alter table public.cb_entries add column if not exists photo_open_count int not null default 0;

create or replace function public.cb_photo_opened(p_entry uuid)
returns void language sql security definer set search_path = public as $$
  update cb_entries set photo_open_count = photo_open_count + 1,
    photo_opened_at = coalesce(photo_opened_at, now()), photo_last_opened_at = now()
  where entry_id = p_entry;
$$;
revoke execute on function public.cb_photo_opened(uuid) from public, anon, authenticated;
