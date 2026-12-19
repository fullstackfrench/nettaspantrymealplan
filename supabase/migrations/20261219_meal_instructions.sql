begin;

-- Array indices follow the order in which portions were added to the cart.
alter table public.order_items add column special_instructions text[]
  check (special_instructions is null or cardinality(special_instructions) = quantity);

-- Preserve the existing checkout and order change permissions and signatures.
create or replace function prepare_checkout_order(
  p_checkout_key uuid,
  p_request_fingerprint text,
  p_mode text,
  p_subscription_plan_id uuid,
  p_contact_name text,
  p_contact_email text,
  p_delivery_zip text,
  p_auth_user_id uuid,
  p_account_email text,
  p_items jsonb,
  p_deposit_per_container_cents integer,
  p_delivery_fee_cents integer,
  p_tax_rate_bps integer default 0
) returns table (
  order_id uuid,
  subtotal_cents integer,
  deposit_cents integer,
  delivery_fee_cents integer,
  total_cents integer,
  containers integer,
  payment_status text,
  fulfillment_status text
)
language plpgsql
security invoker
set search_path = public
as $$
declare
  v_tax integer;
  v_existing orders%rowtype;
  v_customer customers%rowtype;
  v_plan subscription_plans%rowtype;
  v_order orders%rowtype;
  v_total_units integer;
  v_subtotal integer;
  v_deposit integer;
  v_invalid_count integer;
  v_menu_id uuid;
  v_menu_week date;
  v_glass_fee integer;
begin
  if p_tax_rate_bps not in (0,825) or p_tax_rate_bps is null then raise exception 'Invalid tax rate.'; end if;
  perform pg_advisory_xact_lock(hashtextextended(p_checkout_key::text, 0));
  select * into v_existing from orders where checkout_preparation_key = p_checkout_key;
  if found then
    if v_existing.tax_rate_bps <> p_tax_rate_bps then raise exception 'Tax changed. Start a new checkout.'; end if;
    if v_existing.checkout_request_fingerprint is distinct from p_request_fingerprint then
      raise exception 'Checkout preparation key was already used for different details.';
    end if;
    return query select v_existing.id, v_existing.subtotal_cents, v_existing.deposit_cents,
      v_existing.delivery_fee_cents, v_existing.total_cents, v_existing.containers_issued,
      v_existing.payment_status, v_existing.fulfillment_status;
    return;
  end if;

  if not coalesce((select checkout_enabled from public.meal_ordering_settings where id=1),false) then raise exception 'Ordering is being updated. Please try again shortly.'; end if;
  if p_mode not in ('one_time', 'subscription') then raise exception 'Invalid order mode.'; end if;
  if p_request_fingerprint is null or length(p_request_fingerprint) <> 64 then raise exception 'Invalid checkout request.'; end if;
  if coalesce(trim(p_contact_name), '') = '' or coalesce(trim(p_contact_email), '') = '' then raise exception 'Customer contact details are required.'; end if;
  if not public.is_nc_delivery_zip(p_delivery_zip) then raise exception 'Delivery is available only within North Carolina.'; end if;
  if p_deposit_per_container_cents < 0 or p_delivery_fee_cents < 0 then raise exception 'Invalid order fees.'; end if;
  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then raise exception 'Your order is empty.'; end if;

  select count(*) into v_invalid_count
  from jsonb_to_recordset(p_items) as i(meal_id uuid, meal_size_id uuid, quantity integer)
  where i.meal_id is null or i.meal_size_id is null or i.quantity is null
    or i.quantity <= 0 or i.quantity > 1000;
  if v_invalid_count > 0 then raise exception 'Invalid order item.'; end if;

  select count(*) into v_invalid_count from (
    select meal_id, meal_size_id
    from jsonb_to_recordset(p_items) as i(meal_id uuid, meal_size_id uuid, quantity integer)
    group by meal_id, meal_size_id having count(*) > 1
  ) duplicates;
  if v_invalid_count > 0 then raise exception 'Duplicate order item.'; end if;

  select coalesce(sum(quantity), 0)::integer into v_total_units
  from jsonb_to_recordset(p_items) as i(meal_id uuid, meal_size_id uuid, quantity integer);

  perform 1
  from jsonb_to_recordset(p_items) as i(meal_id uuid, meal_size_id uuid, quantity integer)
  join meals m on m.id = i.meal_id
  join meal_sizes s on s.id = i.meal_size_id and s.meal_id = i.meal_id
  for share of m, s;

  select id,week_start into v_menu_id,v_menu_week from weekly_menus where is_published order by week_start desc limit 1;
  if not public.weekly_menu_accepts_orders(v_menu_week) then raise exception 'New weekly orders close Monday at 8:00 p.m. Eastern. Please wait for the next published menu.'; end if;
  select count(*) into v_invalid_count
  from jsonb_to_recordset(p_items) as i(meal_id uuid, meal_size_id uuid, quantity integer)
  left join meals m on m.id = i.meal_id
  left join meal_sizes s on s.id = i.meal_size_id and s.meal_id = i.meal_id
  where m.id is null or not m.is_active or s.id is null or not s.is_active
    or s.servings is null or s.servings <= 0
    or not exists(select 1 from weekly_menu_items mi where mi.menu_id=v_menu_id and mi.meal_id=m.id and not mi.sold_out);
  if v_invalid_count > 0 then raise exception 'One or more selected meals or sizes are unavailable.'; end if;

  if p_mode = 'one_time' then
    if p_subscription_plan_id is not null then raise exception 'One-time orders cannot include a subscription plan.'; end if;
    select count(*) into v_invalid_count
    from jsonb_to_recordset(p_items) as i(meal_id uuid, meal_size_id uuid, quantity integer)
    join meals m on m.id = i.meal_id
    join meal_sizes s on s.id = i.meal_size_id and s.meal_id = i.meal_id
    where not m.is_available_for_one_time or not s.is_available_for_one_time or s.price_cents <= 0;
    if v_invalid_count > 0 then raise exception 'One or more sizes are not available for one-time purchase.'; end if;

    select sum(s.price_cents::bigint * i.quantity)::integer into v_subtotal
    from jsonb_to_recordset(p_items) as i(meal_id uuid, meal_size_id uuid, quantity integer)
    join meal_sizes s on s.id = i.meal_size_id and s.meal_id = i.meal_id;
  else
    if p_subscription_plan_id is null then raise exception 'A subscription plan is required.'; end if;
    select * into v_plan from subscription_plans
    where id = p_subscription_plan_id and is_active = true
    for share;
    if not found or v_plan.included_credits <= 0 or v_plan.price_cents <= 0
      or v_plan.billing_interval not in ('day','week','month','year') or v_plan.billing_interval_count <= 0
    then raise exception 'The selected subscription plan is unavailable.'; end if;
    if v_total_units <> v_plan.included_credits then raise exception 'The selected meals do not fill this subscription plan.'; end if;

    select count(*) into v_invalid_count
    from jsonb_to_recordset(p_items) as i(meal_id uuid, meal_size_id uuid, quantity integer)
    join meals m on m.id = i.meal_id
    join meal_sizes s on s.id = i.meal_size_id and s.meal_id = i.meal_id
    where not m.is_available_for_subscription or not s.is_available_for_subscription;
    if v_invalid_count > 0 then raise exception 'One or more meals are not available for this subscription.'; end if;
    perform assert_subscription_mix(p_items,v_plan.included_credits);
    v_subtotal := v_plan.price_cents;
  end if;

  if p_auth_user_id is not null then
    select * into v_customer from customers where auth_user_id = p_auth_user_id;
    if not found then
      if coalesce(trim(p_account_email), '') = '' then raise exception 'The signed-in account has no email address.'; end if;
      insert into customers (auth_user_id, email, full_name, zip, state)
      values (p_auth_user_id, lower(trim(p_account_email)), trim(p_contact_name), p_delivery_zip, 'NC')
      returning * into v_customer;
    end if;
  else
    select * into v_customer from customers where lower(email)=lower(trim(p_contact_email));
    if not found then
      insert into customers (email, full_name, zip, state)
      values (lower(trim(p_contact_email)), trim(p_contact_name), p_delivery_zip, 'NC')
      returning * into v_customer;
    end if;
  end if;

  -- Serialize all checkouts for this customer before deciding whether the fee is due.
  select * into v_customer from customers where id=v_customer.id for update;
  if v_customer.glass_fee_paid_at is not null or exists(select 1 from public.glass_deposit_credits where email=lower(v_customer.email)) then
    if p_auth_user_id is null or v_customer.auth_user_id is distinct from p_auth_user_id then
      raise exception 'Sign in to continue checkout with your existing customer account.';
    end if;
    v_glass_fee:=0;
  else
    if exists(select 1 from orders pending_order where pending_order.customer_id=v_customer.id and pending_order.glass_fee_cents>0 and pending_order.payment_status='unpaid' and pending_order.status='pending') then
      raise exception 'An unpaid order already includes your one-time glass deposit. Complete or cancel that order before placing another.';
    end if;
    v_glass_fee:=5000;
  end if;
  v_deposit:=0;


  v_tax:=round(v_subtotal::numeric*p_tax_rate_bps/10000)::integer+round(v_glass_fee::numeric*p_tax_rate_bps/10000)::integer+round(p_delivery_fee_cents::numeric*p_tax_rate_bps/10000)::integer;
  insert into orders (
    customer_id, subscription_id, order_type, status, subtotal_cents, deposit_cents,
    tax_cents, tax_rate_bps, delivery_fee_cents, total_cents, containers_issued, stripe_checkout_session_id,
    stripe_payment_intent_id, payment_status, fulfillment_status, paid_at,
    checkout_preparation_key, checkout_request_fingerprint, contact_name, contact_email,
    delivery_zip, subscription_plan_id, plan_code_snapshot, plan_name_snapshot,
    included_credits_snapshot, plan_price_cents_snapshot, billing_interval_snapshot,
    billing_interval_count_snapshot, deposit_rate_cents, glass_fee_cents, week_start
  ) values (
    v_customer.id, null, p_mode, 'pending', v_subtotal, v_deposit,
    v_tax, p_tax_rate_bps, p_delivery_fee_cents, v_subtotal + v_deposit + v_glass_fee + p_delivery_fee_cents + v_tax, v_total_units,
    null, null, 'unpaid', 'unfulfilled', null, p_checkout_key, p_request_fingerprint,
    trim(p_contact_name), lower(trim(p_contact_email)), p_delivery_zip,
    case when p_mode = 'subscription' then v_plan.id else null end,
    case when p_mode = 'subscription' then v_plan.code else null end,
    case when p_mode = 'subscription' then v_plan.name else null end,
    case when p_mode = 'subscription' then v_plan.included_credits else null end,
    case when p_mode = 'subscription' then v_plan.price_cents else null end,
    case when p_mode = 'subscription' then v_plan.billing_interval else null end,
    case when p_mode = 'subscription' then v_plan.billing_interval_count else null end, 0, v_glass_fee, v_menu_week
  ) returning * into v_order;

  insert into order_items (
    order_id, meal_id, meal_size_id, meal_name_snapshot, size_label_snapshot,
    servings_snapshot, unit_price_cents, quantity, special_instructions
  )
  select v_order.id, m.id, s.id, m.name, s.label, s.servings,
    case when p_mode = 'one_time' then s.price_cents else 0 end,
    i.quantity, i.special_instructions
  from jsonb_to_recordset(p_items) as i(meal_id uuid, meal_size_id uuid, quantity integer, special_instructions text[])
  join meals m on m.id = i.meal_id
  join meal_sizes s on s.id = i.meal_size_id and s.meal_id = i.meal_id;

  return query select v_order.id, v_order.subtotal_cents, v_order.deposit_cents,
    v_order.delivery_fee_cents, v_order.total_cents, v_order.containers_issued,
    v_order.payment_status, v_order.fulfillment_status;
end;
$$;

create or replace function finish_customer_order_change(p_change_id uuid) returns void
language plpgsql security invoker set search_path=public as $$
declare previous_notes jsonb; ch customer_order_changes%rowtype; o orders%rowtype;
begin
 select * into ch from customer_order_changes where id=p_change_id for update;
 if not found then raise exception 'Order change not found.'; end if;
 if ch.status='applied' then return; end if;
 select * into o from orders where id=ch.order_id for update;
 if o.customer_change_id is distinct from ch.id then raise exception 'This order change is no longer current.'; end if;
 if ch.status not in ('pending','waiting_payment') then raise exception 'This change cannot be applied.'; end if;
 if ch.operation='cancel' then
  update orders set status='canceled',fulfillment_status='canceled',payment_status=case when ch.paid and o.glass_fee_cents>0 then 'partially_refunded' when ch.paid then 'refunded' else payment_status end,customer_change_id=null where id=o.id;
 else
  -- Account edits replace the rows. Keep notes on surviving portions of the same size.
  select jsonb_object_agg(meal_size_id::text, special_instructions) into previous_notes
    from order_items where order_id=o.id and meal_size_id is not null and special_instructions is not null;
  delete from order_items where order_id=o.id;
  insert into order_items(order_id,meal_id,meal_size_id,meal_name_snapshot,size_label_snapshot,servings_snapshot,quantity,unit_price_cents,special_instructions)
   select o.id,i.meal_id,i.meal_size_id,i.meal_name_snapshot,i.size_label_snapshot,i.servings_snapshot,i.quantity,i.unit_price_cents,
     case when previous_notes ? i.meal_size_id::text then
       array(select coalesce(previous_notes -> i.meal_size_id::text ->> n, '')
             from generate_series(0, i.quantity - 1) n order by n)
     end
   from jsonb_to_recordset(ch.payload->'items') as i(meal_id uuid,meal_size_id uuid,meal_name_snapshot text,size_label_snapshot text,servings_snapshot integer,quantity integer,unit_price_cents integer);
  update orders set total_cents=ch.new_total_cents,deposit_cents=(ch.payload->>'deposit_cents')::integer,
   tax_cents=coalesce((ch.payload->>'tax_cents')::integer,0),
   subtotal_cents=ch.new_total_cents-coalesce((ch.payload->>'tax_cents')::integer,0)-(ch.payload->>'deposit_cents')::integer-delivery_fee_cents-glass_fee_cents,
   needs_meal_selection=false,containers_issued=(ch.payload->>'units')::integer,
   delivery_address_line1=ch.payload#>>'{address,address_line1}',delivery_address_line2=ch.payload#>>'{address,address_line2}',delivery_city=ch.payload#>>'{address,city}',delivery_zip=ch.payload#>>'{address,zip}',delivery_notes=ch.payload#>>'{address,delivery_notes}',customer_change_id=null where id=o.id;
 end if;
 update customer_order_changes set status='applied',applied_at=now() where id=ch.id;
end $$;

commit;
