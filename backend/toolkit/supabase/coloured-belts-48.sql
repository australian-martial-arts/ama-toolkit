-- 8 Dec 2026 (Mark): one text per student on grading night. The congratulations text carries the photo link ({photoline});
-- the Black Belt Club invite goes by email that night (its SMS reminders still follow on later days), and the BBC texts
-- lose the long dash, which made each one a 3-part unicode SMS instead of a single text.
-- Run in Supabase SQL editor (Tate to review first). Safe to run twice.
update public.cb_bbc_steps set channel = 'email' where step = 1 and channel = 'both';
update public.cb_bbc_steps set sms_body = replace(replace(sms_body, ' — ', ' - '), '—', '-') where sms_body like '%—%';
