import 'server-only';
import type Stripe from 'stripe';
import { createAdminClient } from '@/lib/supabase/server';

type Admin = ReturnType<typeof createAdminClient>;
const HOUR = 3600;
const CREATION_WINDOW = HOUR;
const CHECKOUT_LIFETIME = 2 * HOUR;

export class SubscriptionCheckoutExpired extends Error {
  constructor() {
    super('Your previous checkout expired. Please start a new checkout.');
  }
}

export function subscriptionCheckoutTiming(createdAt: string) {
  const created = Math.floor(Date.parse(createdAt) / 1000);
  return { created, createUntil: created + CREATION_WINDOW, expiresAt: created + CHECKOUT_LIFETIME };
}

export async function closeExpiredSubscriptionCheckout(
  admin: Admin,
  orderId: string,
  sessionId: string | null,
) {
  let query = admin.from('orders')
    .update({ status: 'canceled', fulfillment_status: 'canceled' })
    .eq('id', orderId)
    .eq('order_type', 'subscription')
    .eq('status', 'pending')
    .eq('payment_status', 'unpaid');
  query = sessionId ? query.eq('stripe_checkout_session_id', sessionId) : query.is('stripe_checkout_session_id', null);
  const result = await query;
  if (result.error) throw result.error;
}

export async function recoverSubscriptionCheckout(
  stripe: Stripe,
  order: { id: string; created_at: string; subscription_checkout_guarded_at?: string | null; subscription_checkout_customer_id?: string | null },
) {
  const { created, expiresAt } = subscriptionCheckoutTiming(order.subscription_checkout_guarded_at ?? order.created_at);
  const sessions = stripe.checkout.sessions.list({
    ...(order.subscription_checkout_customer_id ? { customer: order.subscription_checkout_customer_id } : {}),
    created: { gte: created, ...(order.subscription_checkout_guarded_at ? { lte: expiresAt } : {}) },
    limit: 100,
  });
  for await (const session of sessions) {
    if (session.mode === 'subscription' && session.metadata?.order_id === order.id) return session;
  }
  return null;
}
