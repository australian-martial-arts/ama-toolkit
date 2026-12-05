-- Masters Club uniforms can be picked up before the polo arrives: record when the uniform was handed out (and by whom).
alter table public.prep_polo_orders add column if not exists uniform_given_at timestamptz, add column if not exists uniform_given_by text;
