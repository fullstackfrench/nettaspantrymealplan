import { ORDERING_PAUSED, ORDERING_NOTICE, SUBSCRIPTIONS_PAUSED, PLAN_NOTICE } from '@/lib/constants';
import 'server-only';
import { ensurePlanPrice } from './plan-prices';
import { createAdminClient } from '@/lib/supabase/server';
import { siteOrigin, stripeClient } from './server';
import { assertWeeklyOrderingOpen } from './ordering-policy';
import { assertOrderMinimum } from '@/lib/minimum-order';
import { ensureSalesTaxRate } from '@/lib/stripe-sales-tax';
import {
  closeExpiredSubscriptionCheckout,
  recoverSubscriptionCheckout,
  subscriptionCheckoutTiming,
  SubscriptionCheckoutExpired,
} from './subscription-checkout';
import { EXISTING_SUBSCRIPTION_MESSAGE, holdsSubscriptionSlot, TERMINAL_SUBSCRIPTION_STATUSES } from './subscription-policy';
import { orderTaxCents, salesTaxCents } from '@/lib/sales-tax';

export async function createOrderCheckout(
  orderId: string,
  customerId: string,
  successPath = '/account?notice=payment',
  reuseCustomer = true,
) {
  if (ORDERING_PAUSED) throw new Error(ORDERING_NOTICE);
  const admin = createAdminClient();
  const { data: order, error } = await admin
    .from('orders')
    .select('*')
    .eq('id', orderId)
    .eq('customer_id', customerId)
    .single();
  if (error || !order || order.status !== 'pending' || order.customer_change_id)
    throw new Error('This order is not available for payment.');
  assertOrderMinimum(order.subtotal_cents);
  const recurring = order.order_type === 'subscription';
  if (recurring && SUBSCRIPTIONS_PAUSED) throw new Error(PLAN_NOTICE);
  if (!recurring) await assertWeeklyOrderingOpen(admin, order.week_start);
  const stripe = stripeClient();
  if (recurring) {
    const [subscriptions, pending] = await Promise.all([
      admin.from('subscriptions').select('id').eq('customer_id', customerId)
        .not('status', 'in', `(${TERMINAL_SUBSCRIPTION_STATUSES.join(',')})`).limit(1),
      admin.from('orders').select('id').eq('customer_id', customerId)
        .eq('order_type', 'subscription').eq('status', 'pending').limit(2),
    ]);
    if (subscriptions.error || pending.error) throw subscriptions.error ?? pending.error;
    if (subscriptions.data.length) throw new Error(EXISTING_SUBSCRIPTION_MESSAGE);
    if (pending.data.length !== 1 || pending.data[0].id !== order.id) {
      throw new Error('Your subscription checkout needs review. Please contact Chef Netta.');
    }
  }
  const timing = recurring && order.subscription_checkout_guarded_at
    ? subscriptionCheckoutTiming(order.subscription_checkout_guarded_at) : null;
  const existingId = order.stripe_checkout_session_id ||
    (order.stripe_payment_intent_id?.startsWith('cs_') ? order.stripe_payment_intent_id : null);
  if (existingId) {
    const existing = await stripe.checkout.sessions.retrieve(
      existingId,
    );
    if (existing.status === 'open' && existing.url) {
      if (recurring) await assertWeeklyOrderingOpen(admin, order.week_start);
      return existing.url;
    }
    if (existing.status === 'complete') {
      const subscriptionId = typeof existing.subscription === 'string' ? existing.subscription : existing.subscription?.id;
      if (recurring && existing.payment_status === 'unpaid' && subscriptionId) {
        const remote = await stripe.subscriptions.retrieve(subscriptionId);
        if (!holdsSubscriptionSlot(remote.status)) {
          await closeExpiredSubscriptionCheckout(admin, order.id, order.stripe_checkout_session_id);
          throw new SubscriptionCheckoutExpired();
        }
      }
      throw new Error('Payment is being confirmed. Please refresh your account shortly.');
    }
    if (recurring && existing.status === 'expired') {
      await closeExpiredSubscriptionCheckout(admin, order.id, order.stripe_checkout_session_id);
      throw new SubscriptionCheckoutExpired();
    }
  }
  const pastCreationWindow = recurring && (!timing || Date.now() / 1000 >= timing.createUntil);
  const recovered = pastCreationWindow
    ? await recoverSubscriptionCheckout(stripe, order)
    : null;
  if (pastCreationWindow && !recovered) {
    if (timing && Date.now() / 1000 < timing.expiresAt) {
      throw new Error('Checkout is still being confirmed. Please try again shortly.');
    }
    await closeExpiredSubscriptionCheckout(admin, order.id, null);
    throw new SubscriptionCheckoutExpired();
  }
  if (recovered?.status === 'expired') {
    await closeExpiredSubscriptionCheckout(admin, order.id, null);
    throw new SubscriptionCheckoutExpired();
  }
  if (recurring && recovered?.status !== 'complete') await assertWeeklyOrderingOpen(admin, order.week_start);
  const taxRate = order.tax_rate_bps ? await ensureSalesTaxRate(stripe) : null;
  const { data: customer, error: customerError } = await admin
    .from('customers')
    .select('*')
    .eq('id', customerId)
    .single();
  if (customerError || !customer) throw new Error('Customer not found.');
  if (recurring && !customer.auth_user_id) throw new Error('Verify your email before starting a subscription.');
  const checkoutCustomerId = recurring ? order.subscription_checkout_customer_id : reuseCustomer && customer.stripe_customer_id;
  let planPrice: string | null = null;
  if (!recovered && recurring && order.subscription_plan_id) {
    const configured = await ensurePlanPrice(order.subscription_plan_id);
    if (configured.plan.price_cents === order.subtotal_cents)
      planPrice = configured.priceId;
  }
  if (timing && !recovered && Date.now() / 1000 >= timing.createUntil) {
    throw new Error('Checkout is still being confirmed. Please try again shortly.');
  }
  const session = recovered ?? await stripe.checkout.sessions.create(
    {
      mode: recurring ? 'subscription' : 'payment',
      ...(checkoutCustomerId
        ? { customer: checkoutCustomerId }
        : {
            customer_email: recurring ? order.contact_email : customer.email,
            ...(recurring ? {} : { customer_creation: 'always' as const }),
          }),
      line_items: [
        {
          quantity: 1,
          ...(taxRate ? { tax_rates: [taxRate] } : {}),
          ...(planPrice
            ? { price: planPrice }
            : {
                price_data: {
                  currency: 'usd',
                  unit_amount: order.subtotal_cents,
                  tax_behavior: 'exclusive' as const,
                  product_data: {
                    name: recurring
                      ? "Netta's Pantry weekly meal plan"
                      : "Netta's Pantry meal order",
                  },
                  ...(recurring
                    ? {
                        recurring: {
                          interval: order.billing_interval_snapshot || 'week',
                          interval_count:
                            order.billing_interval_count_snapshot || 1,
                        },
                      }
                    : {}),
                },
              }),
        },
        ...[
          { amount: order.glass_fee_cents ?? 0, name: 'One-time non-refundable glass-container deposit' },
          { amount: order.deposit_cents ?? 0, name: 'Legacy refundable glass-container deposit' },
          { amount: order.delivery_fee_cents ?? 0, name: 'Delivery' },
        ].filter((charge) => charge.amount > 0).map((charge) => ({
          quantity: 1, ...(taxRate ? { tax_rates: [taxRate] } : {}), price_data: { currency: 'usd', unit_amount: charge.amount, tax_behavior: 'exclusive' as const, product_data: { name: charge.name, metadata: { charge_type: charge.name === 'Delivery' ? 'delivery' : 'glass' } },
            ...(recurring && charge.name === 'Delivery' ? { recurring: {
              interval: order.billing_interval_snapshot || 'week',
              interval_count: order.billing_interval_count_snapshot || 1,
            } } : {}),
          },
        })),
      ],
      metadata: { order_id: order.id, customer_id: customerId },
      ...(recurring
        ? {
            subscription_data: {
              ...(taxRate ? { default_tax_rates: [taxRate] } : {}),
              metadata: { order_id: order.id, customer_id: customerId, sales_tax_bps: String(order.tax_rate_bps ?? 0) },
            },
          }
        : {}),
      ...(timing ? { expires_at: timing.expiresAt } : {}),
      success_url: `${siteOrigin()}${recurring ? `/checkout/success?order=${order.id}` : successPath}`,
      cancel_url: `${siteOrigin()}/checkout`,
    },
    {
      idempotencyKey: recurring
        ? `subscription-checkout:${order.id}`
        : `order-checkout:${order.id}:${order.total_cents}:${order.stripe_checkout_session_id || 'initial'}`,
    },
  );
  const base = order.subtotal_cents + (order.glass_fee_cents ?? 0) + (order.deposit_cents ?? 0) + (order.delivery_fee_cents ?? 0);
  const taxes = [salesTaxCents(base), orderTaxCents([order.subtotal_cents, order.glass_fee_cents ?? 0, order.deposit_cents ?? 0, order.delivery_fee_cents ?? 0])];
  if (taxRate && (session.amount_subtotal !== base || session.amount_total == null || session.total_details?.amount_tax == null ||
      !taxes.includes(session.total_details.amount_tax) || session.amount_total !== base + session.total_details.amount_tax)) throw new Error('Stripe tax total could not be verified.');
  const update = await admin
    .from('orders')
    .update({
      stripe_checkout_session_id: session.id,
      checkout_expires_at: new Date(session.expires_at * 1000).toISOString(),
      ...(taxRate ? { tax_cents: session.total_details!.amount_tax, total_cents: session.amount_total } : {}),
    })
    .eq('id', order.id)
    .eq('status', 'pending');
  if (update.error) throw update.error;
  if (session.status === 'complete')
    throw new Error('Payment was received. Please refresh your account shortly.');
  if (!session.url) throw new Error('Unable to open payment checkout.');
  return session.url;
}

export async function settleOrderChange(changeId: string) {
  const admin = createAdminClient();
  const { data: change, error } = await admin
    .from('customer_order_changes')
    .select('*, orders(*)')
    .eq('id', changeId)
    .single();
  if (error || !change) throw new Error('Order change not found.');
  if (change.status === 'applied')
    return { message: 'Your changes have been saved.' };
  if (!['pending', 'waiting_payment'].includes(change.status))
    throw new Error('This order change is no longer available.');
  if (change.operation === 'edit') {
    assertOrderMinimum(change.new_total_cents - Number(change.payload?.tax_cents ?? 0) - Number(change.payload?.deposit_cents) - Number(change.orders.delivery_fee_cents ?? 0) - Number(change.orders.glass_fee_cents ?? 0));
  }
  const difference = change.new_total_cents - change.old_total_cents;
  if (change.paid && difference > 0) {
    const stripe = stripeClient();
    const adjustmentTaxRate = change.orders.tax_rate_bps ? await ensureSalesTaxRate(stripe, true) : null;
    if (change.stripe_checkout_session_id) {
      const existing = await stripe.checkout.sessions.retrieve(
        change.stripe_checkout_session_id,
      );
      if (existing.status === 'open' && existing.url)
        return {
          url: existing.url,
          message: 'Complete payment to save your changes.',
        };
      if (existing.status === 'complete')
        return {
          message:
            'Payment received. Your changes are processing; refresh shortly.',
        };
    }
    const session = await stripe.checkout.sessions.create(
      {
        mode: 'payment',
        line_items: [
          {
            quantity: 1,
            price_data: {
              currency: 'usd',
              unit_amount: difference,
              ...(adjustmentTaxRate ? { tax_behavior: 'inclusive' as const } : {}),
              product_data: { name: 'Meal order adjustment' },
            },
            ...(adjustmentTaxRate ? { tax_rates: [adjustmentTaxRate] } : {}),
          },
        ],
        metadata: { order_change_id: change.id },
        success_url: `${siteOrigin()}/account?notice=payment`,
        cancel_url: `${siteOrigin()}/account`,
      },
      {
        idempotencyKey: `change-payment:${change.id}:${change.stripe_checkout_session_id || 'initial'}`,
      },
    );
    const update = await admin
      .from('customer_order_changes')
      .update({
        status: 'waiting_payment',
        stripe_checkout_session_id: session.id,
      })
      .eq('id', change.id);
    if (update.error) throw update.error;
    return {
      url: session.url!,
      message: 'Complete payment to save your changes.',
    };
  }
  if (change.paid && difference < 0) {
    const stripe = stripeClient();
    const order = change.orders;
    const ids: string[] = [];
    if (order.stripe_payment_intent_id?.startsWith('pi_'))
      ids.push(order.stripe_payment_intent_id);
    const initialSession =
      order.stripe_checkout_session_id ||
      (order.stripe_payment_intent_id?.startsWith('cs_')
        ? order.stripe_payment_intent_id
        : null);
    if (initialSession) {
      const session = await stripe.checkout.sessions.retrieve(initialSession, {
        expand: ['invoice'],
      });
      if (typeof session.payment_intent === 'string')
        ids.push(session.payment_intent);
      if (session.invoice && typeof session.invoice !== 'string') {
        const pi = session.invoice.payment_intent;
        if (typeof pi === 'string') ids.push(pi);
      }
    }
    const previous = await admin
      .from('customer_order_changes')
      .select('stripe_checkout_session_id')
      .eq('order_id', order.id)
      .eq('status', 'applied');
    if (previous.error) throw previous.error;
    for (const adjustment of previous.data ?? []) {
      if (adjustment.stripe_checkout_session_id) {
        const session = await stripe.checkout.sessions.retrieve(
          adjustment.stripe_checkout_session_id,
        );
        if (typeof session.payment_intent === 'string')
          ids.push(session.payment_intent);
      }
    }
    let remaining = -difference;
    for (const piId of Array.from(new Set(ids)).reverse()) {
      // Reuse each refund on retry before computing the outstanding balance.
      const refunds = await stripe.refunds.list({
        payment_intent: piId,
        limit: 100,
      });
      const prior = refunds.data.find(
        (refund) => refund.metadata?.order_change_id === change.id,
      );
      if (prior) {
        if (prior.status === 'failed' || prior.status === 'canceled')
          throw new Error(
            'The refund needs assistance. Please contact Chef Netta.',
          );
        remaining -= prior.amount;
        continue;
      }
      const pi = await stripe.paymentIntents.retrieve(piId, {
        expand: ['latest_charge'],
      });
      const charge =
        typeof pi.latest_charge === 'object' ? pi.latest_charge : null;
      const available = charge ? charge.amount - charge.amount_refunded : 0;
      const amount = Math.min(remaining, available);
      if (amount <= 0) continue;
      const refund = await stripe.refunds.create(
        {
          payment_intent: piId,
          amount,
          metadata: { order_change_id: change.id },
        },
        { idempotencyKey: `order-refund:${change.id}:${piId}` },
      );
      if (refund.status === 'failed' || refund.status === 'canceled')
        throw new Error(
          'The refund needs assistance. Please contact Chef Netta.',
        );
      remaining -= amount;
      const result = await admin
        .from('customer_order_changes')
        .update({ stripe_refund_id: refund.id })
        .eq('id', change.id);
      if (result.error) throw result.error;
      if (remaining === 0) break;
    }
    if (remaining > 0)
      throw new Error(
        'We could not complete the refund. Your change is reserved; please contact Chef Netta.',
      );
  }
  const result = await admin.rpc('finish_customer_order_change', {
    p_change_id: change.id,
  });
  if (result.error) throw result.error;
  return {
    message:
      change.operation === 'cancel'
        ? 'Your order has been canceled. Any refund has been submitted to your original payment method.'
        : 'Your order changes have been saved.',
  };
}
