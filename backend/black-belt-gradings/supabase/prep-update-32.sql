-- Black belt polos: more than one size in an order, and ordering more after paying.
--   items      the sizes in the order, e.g. [{"size":"M","qty":3},{"size":"L","qty":1}] (size/qty stay as the summary)
--   parent_id  an extra order a family started from their paid link ("Order more polos")
alter table prep_polo_orders add column if not exists items jsonb;
alter table prep_polo_orders add column if not exists parent_id uuid references prep_polo_orders(order_id) on delete set null;
create index if not exists prep_polo_orders_parent_idx on prep_polo_orders (parent_id) where parent_id is not null;
