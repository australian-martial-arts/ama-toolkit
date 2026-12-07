-- Grading credits: a student who has paid but can't grade (sick, injured, away) keeps what they paid as a credit.
-- Staff press "Keep as credit" on their entry (cb action credit_hold): the entry comes off that day and a credit is made.
-- The next time they're put on a grading of the same kind (coloured belt, or black belt), the credit is used straight
-- away: the entry is marked paid ("credit") and the cb function books them in EFC (action credit_book).
-- An unpaid entry they already have on a future day uses the credit as soon as it's made.

create table if not exists public.cb_credits (
  credit_id     uuid primary key default gen_random_uuid(),
  member_key    text not null,
  full_name     text,
  bb            boolean not null default false,        -- black belt grading credit (used on black belt days only)
  programme     text,
  belt_from     text,
  belt_to       text,
  amount        numeric,                              -- what they paid
  paid_how      text,
  payment_id    uuid,                                 -- their card payment (cb_payments), moved to the entry that uses the credit
  from_day_id   uuid,
  from_date     date,
  from_location text,
  reason        text,
  note          text,
  created_at    timestamptz not null default now(),
  created_by    text,
  used_entry_id uuid,
  used_day_id   uuid,
  used_at       timestamptz,
  cancelled_at  timestamptz,                          -- refunded or no longer owed
  cancelled_by  text,
  cancel_note   text
);
create index if not exists cb_credits_open on public.cb_credits (member_key) where used_at is null and cancelled_at is null;

alter table public.cb_credits enable row level security;
drop policy if exists "read" on public.cb_credits;
create policy "read" on public.cb_credits for select to authenticated using (public.prep_has_role('instructor', 'grading', 'payments'));
-- written only by the cb function and the functions below

-- Use a member's open credit on an entry (if it's unpaid, on a grading still to come, of the same kind). True if used.
create or replace function public.cb_credit_try(p_entry uuid) returns boolean
language plpgsql security definer set search_path = public as $$
declare e record; c record;
begin
  select en.entry_id, en.member_key, en.paid, en.result, en.day_id, coalesce(d.bb, false) bb, d.grading_date, d.closed
    into e from cb_entries en join cb_days d on d.day_id = en.day_id where en.entry_id = p_entry;
  if not found or coalesce(e.paid, false) or e.result is not null or coalesce(e.closed, false) or e.member_key like 'test:%' then return false; end if;
  if e.grading_date < (now() at time zone 'Australia/Sydney')::date then return false; end if;
  select * into c from cb_credits where member_key = e.member_key and bb = e.bb and used_at is null and cancelled_at is null
    order by created_at limit 1 for update skip locked;
  if not found then return false; end if;
  update cb_credits set used_entry_id = e.entry_id, used_day_id = e.day_id, used_at = now() where credit_id = c.credit_id;
  update cb_entries set paid = true, paid_at = now(), paid_how = 'credit' where entry_id = e.entry_id;
  if c.payment_id is not null then update cb_payments set entry_id = e.entry_id where payment_id = c.payment_id; end if;
  -- book them in EFC (no payment text: they paid last time)
  perform net.http_post(url := 'https://ptdrcxngaptcgswfbjhg.supabase.co/functions/v1/cb',
    body := jsonb_build_object('action', 'credit_book', 'entry_id', e.entry_id),
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cb-cron', (select decrypted_secret from vault.decrypted_secrets where name = 'cb_cron_secret')));
  return true;
end $$;
revoke all on function public.cb_credit_try(uuid) from public, anon, authenticated;

create or replace function public.cb_credit_on_entry() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if not coalesce(new.paid, false) and exists (select 1 from cb_credits where member_key = new.member_key and used_at is null and cancelled_at is null) then
    perform public.cb_credit_try(new.entry_id);
  end if;
  return null;
end $$;
drop trigger if exists cb_credit_on_entry on public.cb_entries;
create trigger cb_credit_on_entry after insert or update of day_id on public.cb_entries for each row execute function public.cb_credit_on_entry();
