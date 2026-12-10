begin;

alter table public.orders add column if not exists subscription_checkout_customer_id text,
  add column if not exists subscription_checkout_guarded_at timestamptz;

alter table public.subscriptions add column if not exists stripe_discovered boolean not null default false;

create index if not exists orders_pending_subscription_customer_idx
  on public.orders (customer_id, created_at)
  where order_type = 'subscription' and status = 'pending';

create unique index if not exists orders_one_guarded_subscription_checkout_idx
  on public.orders (customer_id)
  where order_type = 'subscription' and status = 'pending' and subscription_checkout_guarded_at is not null;

create index if not exists subscriptions_customer_status_idx
  on public.subscriptions (customer_id, status);

create or replace function public.guard_subscription_checkout()
returns trigger language plpgsql security invoker set search_path = public as $$
declare
  owner public.customers%rowtype;
begin
  if new.order_type <> 'subscription' or new.status <> 'pending' then
    return new;
  end if;

  -- The customer lock serializes different checkout keys for the same account.
  select * into owner from public.customers where id = new.customer_id for update;
  if owner.auth_user_id is null then
    raise exception 'Sign in with a verified email to start a subscription.';
  end if;

  if exists (
    select 1 from public.subscriptions
    where customer_id = new.customer_id and status not in ('canceled', 'incomplete_expired')
  ) then
    raise exception using errcode = 'P0001', message = 'Manage your existing subscription from your account.', detail = 'subscription_exists';
  end if;

  if exists (
    select 1 from public.orders
    where customer_id = new.customer_id and order_type = 'subscription' and status = 'pending'
  ) then
    raise exception using errcode = 'P0001', message = 'A subscription checkout is already in progress. Please retry to continue it.', detail = 'subscription_checkout_reserved';
  end if;

  new.subscription_checkout_customer_id := owner.stripe_customer_id;
  new.subscription_checkout_guarded_at := clock_timestamp();
  return new;
end;
$$;

drop trigger if exists guard_subscription_checkout on public.orders;
create trigger guard_subscription_checkout before insert on public.orders
  for each row execute function public.guard_subscription_checkout();

create or replace function public.prepare_subscription_checkout(
  p_checkout_key uuid, p_request_fingerprint text, p_subscription_plan_id uuid,
  p_contact_name text, p_contact_email text, p_delivery_zip text, p_auth_user_id uuid,
  p_items jsonb, p_delivery_fee_cents integer, p_tax_rate_bps integer, p_address jsonb
) returns uuid language plpgsql security definer set search_path = public as $$
declare
  prepared_order uuid;
begin
  if not exists (
    select 1 from auth.users where id = p_auth_user_id and email_confirmed_at is not null
      and lower(email) = lower(p_contact_email)
  ) then
    raise exception 'Sign in with a verified email to start a subscription.';
  end if;

  select prepared.order_id into strict prepared_order
  from public.prepare_checkout_order(
    p_checkout_key, p_request_fingerprint, 'subscription', p_subscription_plan_id,
    p_contact_name, p_contact_email, p_delivery_zip, p_auth_user_id, p_contact_email,
    p_items, 0, p_delivery_fee_cents, p_tax_rate_bps
  ) prepared;

  update public.orders set
    delivery_address_line1 = p_address->>'address_line1',
    delivery_address_line2 = p_address->>'address_line2',
    delivery_city = p_address->>'city',
    delivery_zip = p_delivery_zip,
    delivery_notes = p_address->>'delivery_notes'
  where id = prepared_order and status = 'pending';
  return prepared_order;
end;
$$;

revoke all on function public.prepare_subscription_checkout(uuid,text,uuid,text,text,text,uuid,jsonb,integer,integer,jsonb) from public, anon, authenticated;
grant execute on function public.prepare_subscription_checkout(uuid,text,uuid,text,text,text,uuid,jsonb,integer,integer,jsonb) to service_role;

-- Preserve externally created subscriptions for review, including conflicts.
-- Checkout settlement continues to own storefront order and fulfillment data.
create or replace function public.sync_stripe_subscription(
  p_customer_id uuid, p_stripe_id text, p_status text, p_ends boolean,
  p_resumes_at timestamptz, p_price_id text, p_product_id text,
  p_price_cents integer, p_interval text, p_interval_count integer,
  p_started_at timestamptz
) returns void language plpgsql security invoker set search_path = public as $$
declare
  plan subscription_plans%rowtype;
begin
  perform 1 from public.customers where id = p_customer_id for update;
  if not found then raise exception 'Subscription customer not found.'; end if;

  select * into plan from public.subscription_plans
    where current_stripe_price_id = p_price_id or stripe_product_id = p_product_id
    order by (current_stripe_price_id = p_price_id) desc nulls last limit 1;

  insert into public.subscriptions (
    customer_id, stripe_subscription_id, status, cancel_at_period_end, resumes_at,
    subscription_plan_id, plan_size, plan_code_snapshot, plan_name_snapshot,
    included_credits_snapshot, price_cents_snapshot, billing_interval_snapshot,
    billing_interval_count_snapshot, stripe_price_id, created_at, stripe_discovered
  ) values (
    p_customer_id, p_stripe_id, p_status, p_ends, p_resumes_at,
    plan.id, coalesce(plan.included_credits, 0), plan.code, plan.name,
    plan.included_credits, p_price_cents, p_interval, p_interval_count,
    p_price_id, p_started_at, true
  )
  on conflict (stripe_subscription_id) where stripe_subscription_id is not null do update set
    status = excluded.status, cancel_at_period_end = excluded.cancel_at_period_end,
    resumes_at = excluded.resumes_at, stripe_price_id = excluded.stripe_price_id,
    price_cents_snapshot = coalesce(excluded.price_cents_snapshot, subscriptions.price_cents_snapshot),
    billing_interval_snapshot = coalesce(excluded.billing_interval_snapshot, subscriptions.billing_interval_snapshot),
    billing_interval_count_snapshot = coalesce(excluded.billing_interval_count_snapshot, subscriptions.billing_interval_count_snapshot),
    subscription_plan_id = coalesce(excluded.subscription_plan_id, subscriptions.subscription_plan_id),
    plan_size = coalesce(excluded.included_credits_snapshot, subscriptions.plan_size),
    plan_code_snapshot = coalesce(excluded.plan_code_snapshot, subscriptions.plan_code_snapshot),
    plan_name_snapshot = coalesce(excluded.plan_name_snapshot, subscriptions.plan_name_snapshot),
    included_credits_snapshot = coalesce(excluded.included_credits_snapshot, subscriptions.included_credits_snapshot)
  where subscriptions.customer_id = excluded.customer_id;
  if not found then raise exception 'Subscription belongs to another customer.'; end if;
end;
$$;

revoke all on function public.sync_stripe_subscription(uuid,text,text,boolean,timestamptz,text,text,integer,text,integer,timestamptz) from public, anon, authenticated;
grant execute on function public.sync_stripe_subscription(uuid,text,text,boolean,timestamptz,text,text,integer,text,integer,timestamptz) to service_role;

-- A subscription discovered before its Checkout webhook becomes a storefront
-- subscription once the corresponding order has actually been settled.
create or replace function public.mark_storefront_subscription()
returns trigger language plpgsql security invoker set search_path = public as $$
begin
  if not exists (
    select 1 from public.subscriptions where id = new.subscription_id and customer_id = new.customer_id
  ) then
    raise exception 'Subscription belongs to another customer.';
  end if;

  update public.subscriptions set
    stripe_discovered = false,
    subscription_plan_id = coalesce(new.subscription_plan_id, subscription_plan_id),
    plan_size = coalesce(new.included_credits_snapshot,
      (select sum(quantity)::integer from public.order_items where order_id = new.id), plan_size),
    plan_code_snapshot = coalesce(new.plan_code_snapshot, plan_code_snapshot),
    plan_name_snapshot = coalesce(new.plan_name_snapshot, plan_name_snapshot),
    included_credits_snapshot = coalesce(new.included_credits_snapshot, included_credits_snapshot),
    price_cents_snapshot = coalesce(price_cents_snapshot, new.plan_price_cents_snapshot),
    billing_interval_snapshot = coalesce(new.billing_interval_snapshot, billing_interval_snapshot),
    billing_interval_count_snapshot = coalesce(new.billing_interval_count_snapshot, billing_interval_count_snapshot)
  where id = new.subscription_id and customer_id = new.customer_id and stripe_discovered;
  return new;
end;
$$;

drop trigger if exists mark_storefront_subscription on public.orders;
create trigger mark_storefront_subscription after update of subscription_id on public.orders
  for each row when (new.subscription_id is not null and new.payment_status = 'paid')
  execute function public.mark_storefront_subscription();

commit;
