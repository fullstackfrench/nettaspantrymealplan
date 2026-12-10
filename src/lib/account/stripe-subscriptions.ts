import 'server-only';
import type Stripe from 'stripe';
import { createAdminClient } from '@/lib/supabase/server';
import { holdsSubscriptionSlot, TERMINAL_SUBSCRIPTION_STATUSES } from './subscription-policy';

type Admin = ReturnType<typeof createAdminClient>;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

type CustomerIdentity = { id: string; email: string; stripe_customer_id: string | null };

export function stripeObjectId(value: string | { id: string }) {
  return typeof value === 'string' ? value : value.id;
}

export async function reconcileStripeSubscription(
  admin: Admin,
  stripe: Stripe,
  remote: Stripe.Subscription,
  account?: CustomerIdentity,
) {
  const stripeCustomerId = stripeObjectId(remote.customer);
  const existing = await admin.from('subscriptions').select('customer_id')
    .eq('stripe_subscription_id', remote.id).maybeSingle();
  if (existing.error) throw existing.error;
  let customerId = existing.data?.customer_id;

  if (!customerId && UUID.test(remote.metadata.order_id ?? '') && UUID.test(remote.metadata.customer_id ?? '')) {
    const order = await admin.from('orders').select('customer_id, order_type')
      .eq('id', remote.metadata.order_id).eq('customer_id', remote.metadata.customer_id).maybeSingle();
    if (order.error) throw order.error;
    if (order.data?.order_type === 'subscription') customerId = order.data.customer_id;
  }

  if (!customerId && !holdsSubscriptionSlot(remote.status)) return false;

  if (!customerId) {
    const linked = await admin.from('customers').select('id')
      .eq('stripe_customer_id', stripeCustomerId).limit(2);
    if (linked.error) throw linked.error;
    if (linked.data.length > 1) return false;
    customerId = linked.data[0]?.id;
  }

  if (!customerId && account?.stripe_customer_id === stripeCustomerId) customerId = account.id;

  if (!customerId) {
    const customer = typeof remote.customer === 'string'
      ? await stripe.customers.retrieve(stripeCustomerId)
      : remote.customer;
    if (customer.deleted || !customer.email) return false;
    const email = customer.email.trim().toLowerCase();
    if (account?.email.trim().toLowerCase() === email) {
      customerId = account.id;
    } else if (!account) {
      const literalEmail = email.replace(/[\\%_]/g, '\\$&');
      const matched = await admin.from('customers').select('id')
        .ilike('email', literalEmail).not('auth_user_id', 'is', null).limit(2);
      if (matched.error) throw matched.error;
      if (matched.data.length === 1) customerId = matched.data[0].id;
    }
  }

  if (!customerId || (account && customerId !== account.id)) return false;
  const price = remote.items.data[0]?.price;
  const terminal = !holdsSubscriptionSlot(remote.status);
  const status = terminal ? remote.status
    : remote.pause_collection ? 'paused'
      : remote.status === 'trialing' ? 'active' : remote.status;
  const result = await admin.rpc('sync_stripe_subscription', {
    p_customer_id: customerId,
    p_stripe_id: remote.id,
    p_status: status,
    p_ends: remote.cancel_at_period_end,
    p_resumes_at: remote.pause_collection?.resumes_at
      ? new Date(remote.pause_collection.resumes_at * 1000).toISOString() : null,
    p_price_id: price?.id ?? null,
    p_product_id: price ? stripeObjectId(price.product) : null,
    p_price_cents: price?.unit_amount == null ? null : price.unit_amount * (remote.items.data[0].quantity ?? 1),
    p_interval: price?.recurring?.interval ?? null,
    p_interval_count: price?.recurring?.interval_count ?? null,
    p_started_at: new Date(remote.created * 1000).toISOString(),
  });
  if (result.error) throw result.error;
  return true;
}

export async function reconcileCustomerSubscriptions(
  admin: Admin,
  stripe: Stripe,
  account: CustomerIdentity,
  verifiedEmail: string,
) {
  const customerIds = new Set<string>();
  if (account.stripe_customer_id) customerIds.add(account.stripe_customer_id);
  for await (const customer of stripe.customers.list({ email: verifiedEmail, limit: 100 })) {
    customerIds.add(customer.id);
  }
  const known = await admin.from('subscriptions').select('stripe_subscription_id')
    .eq('customer_id', account.id).not('stripe_subscription_id', 'is', null)
    .not('status', 'in', `(${TERMINAL_SUBSCRIPTION_STATUSES.join(',')})`);
  if (known.error) throw known.error;
  const seen = new Set<string>();
  let blocked = false;
  const reconcile = async (remote: Stripe.Subscription) => {
    seen.add(remote.id);
    if (holdsSubscriptionSlot(remote.status)) blocked = true;
    await reconcileStripeSubscription(admin, stripe, remote, { ...account, email: verifiedEmail });
  };
  for (const customer of Array.from(customerIds)) {
    for await (const remote of stripe.subscriptions.list({ customer, status: 'all', limit: 100 })) {
      await reconcile(remote);
    }
  }
  for (const { stripe_subscription_id: id } of known.data) {
    if (!seen.has(id)) await reconcile(await stripe.subscriptions.retrieve(id));
  }
  return blocked;
}
