-- Run after the subscription guard migration in an isolated fulfillment database.
do $$ begin
  if current_database() not like 'netta_fulfillment%' then
    raise exception 'Use an isolated fulfillment database.';
  end if;
end $$;

begin;
alter table auth.users add column if not exists email_confirmed_at timestamptz;

do $$
declare
  account_id uuid := gen_random_uuid();
  customer_key uuid := gen_random_uuid();
  guest_key uuid := gen_random_uuid();
  order_key uuid;
  attempt_status text;
begin
  insert into auth.users (id, email, email_confirmed_at)
    values (account_id, 'guard@example.test', now());
  insert into public.customers (id, email, auth_user_id, stripe_customer_id)
    values (customer_key, 'guard@example.test', account_id, 'cus_guard');
  insert into public.customers (id, email) values (guest_key, 'guest-guard@example.test');

  begin
    perform public.prepare_subscription_checkout(
      gen_random_uuid(), repeat('a',64), gen_random_uuid(), 'Guest', 'guest-guard@example.test',
      '27606', null, '[]', 0, 825, '{}'
    );
    raise exception 'Guest checkout passed';
  exception when raise_exception then
    if sqlerrm <> 'Sign in with a verified email to start a subscription.' then raise; end if;
  end;

  insert into public.orders (customer_id, order_type) values (guest_key, 'one_time');
  insert into public.orders (customer_id, order_type) values (customer_key, 'subscription')
    returning id into order_key;
  if not exists (select 1 from public.orders where id = order_key
    and subscription_checkout_customer_id = 'cus_guard' and subscription_checkout_guarded_at is not null) then
    raise exception 'Checkout did not reserve its Stripe identity';
  end if;

  begin
    insert into public.orders (customer_id, order_type) values (customer_key, 'subscription');
    raise exception 'Second checkout passed';
  exception when raise_exception then
    get stacked diagnostics attempt_status = pg_exception_detail;
    if attempt_status is distinct from 'subscription_checkout_reserved' then raise; end if;
  end;

  update public.orders set status = 'canceled', fulfillment_status = 'canceled' where id = order_key;
  foreach attempt_status in array array['active', 'paused', 'past_due', 'unpaid', 'incomplete'] loop
    insert into public.subscriptions (customer_id, plan_size, status, cancel_at_period_end)
      values (customer_key, 6, attempt_status, attempt_status = 'active');
    begin
      insert into public.orders (customer_id, order_type) values (customer_key, 'subscription');
      raise exception 'Checkout passed with an existing % subscription', attempt_status;
    exception when raise_exception then
      if sqlerrm <> 'Manage your existing subscription from your account.' then raise; end if;
    end;
    update public.subscriptions set status = 'canceled' where customer_id = customer_key;
  end loop;

  perform public.sync_stripe_subscription(customer_key, 'sub_guard_1', 'active', false, null,
    'price_1', 'prod_1', 8100, 'week', 1, now());
  perform public.sync_stripe_subscription(customer_key, 'sub_guard_2', 'paused', false, null,
    'price_2', 'prod_2', 8100, 'week', 1, now());
  perform public.sync_stripe_subscription(customer_key, 'sub_guard_2', 'past_due', false, null,
    'price_2', 'prod_2', 8100, 'week', 1, now());
  if (select count(*) from public.subscriptions
    where customer_id = customer_key and stripe_discovered and status <> 'canceled') <> 2 then
    raise exception 'Reconciliation did not retain both conflicting subscriptions';
  end if;

  update public.subscriptions set status = 'incomplete_expired' where customer_id = customer_key;
  insert into public.orders (customer_id, order_type, included_credits_snapshot, billing_interval_snapshot)
    values (customer_key, 'subscription', 6, 'week') returning id into order_key;
  perform public.sync_stripe_subscription(customer_key, 'sub_checkout_guard', 'active', false, null,
    'price_3', 'prod_3', 8100, 'week', 1, now());
  perform public.record_customer_checkout_payment(order_key, 'cs_checkout_guard', 'pi_checkout_guard',
    'cus_guard', 'sub_checkout_guard', 'price_3', 8100);
  if not exists (select 1 from public.subscriptions
    where stripe_subscription_id = 'sub_checkout_guard' and not stripe_discovered and plan_size = 6) then
    raise exception 'Settlement did not link the reconciled Stripe subscription to its order';
  end if;
end $$;

rollback;
