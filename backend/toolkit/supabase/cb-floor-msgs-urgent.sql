-- Floor messages: an urgent flag fills the recipient's whole screen (silent, gentle flash) until they tap Got it.
alter table public.cb_floor_msgs add column if not exists urgent boolean not null default false;
-- cb_floor_msg_send gains p_urgent boolean default false; cb_floor_msgs_get returns 'urgent'. (Applied via migration cb_floor_msgs_urgent.)
