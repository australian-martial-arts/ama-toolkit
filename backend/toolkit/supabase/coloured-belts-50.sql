-- Congratulations text points families to the results email ({emailline}: only filled when that email will go).
update public.cb_settings set congrats_text = replace(congrats_text, '{photoline} AMA', '{photoline} {emailline} AMA') where id = 1 and congrats_text not like '%{emailline}%';
