-- coloured-belts-49 (was 48 on the one-grading-text branch). 8 Dec 2026 (Mark): one text per student after a grading. Run in the Supabase SQL editor (Tate). Safe to run twice.

-- 1. The congratulations text (Settings > Congratulations) carries the photo link. {photoline} is "Photo: <link>" only when a photo was taken.
update public.cb_settings set congrats_text =
  'Hi {parent}, {first} passed their grading{distinction} and earned their {next}. Congratulations! {photoline} AMA {school}'
 where id = 1;

-- 2. Black Belt Club follow-ups: one text in total, the rest by email. No long dashes (they made each text a 3-part unicode SMS).
-- Step 1 (grading night): email only.
update public.cb_bbc_steps set channel = 'email' where step = 1;
-- Step 2 (day 3): email instead of a text.
update public.cb_bbc_steps set channel = 'email',
  email_subject = 'Did you see Grandmaster Ridvan''s message?',
  email_body = E'Hi {{name}},\n\nDid you get a chance to watch Grandmaster Ridvan''s message about the Black Belt Club? It''s a big step towards your black belt.\n\nHave a look when you get a moment: {{link}}\n\nThe AMA Team'
 where step = 2;
-- Step 3 (day 7): the one Black Belt Club text (the half-price uniform), plus the email.
update public.cb_bbc_steps set channel = 'both',
  sms_body = '{{name}}, your half-price Black Belt Club uniform ($65) is still reserved. Join here: {{link}}'
 where step = 3;
-- Step 4 (day 14): email instead of a text.
update public.cb_bbc_steps set channel = 'email',
  email_subject = 'Whenever you''re ready',
  email_body = E'Hi {{name}},\n\nNot ready to join the Black Belt Club right now? That''s ok. We''ll keep helping you progress in your regular program, and we''re here to help you take your training up a level whenever the time suits.\n\nIf you''d like to join: {{link}}\n\nThe AMA Team'
 where step = 4;
-- Any other BBC text: plain dashes.
update public.cb_bbc_steps set sms_body = replace(replace(sms_body, ' — ', ' - '), '—', '-') where sms_body like '%—%';
