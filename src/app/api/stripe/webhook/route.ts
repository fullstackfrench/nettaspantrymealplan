import { NextResponse } from 'next/server';
import Stripe from 'stripe';
import { revalidatePath } from 'next/cache';
import { createAdminClient } from '@/lib/supabase/server';
import { closeExpiredSubscriptionCheckout } from '@/lib/account/subscription-checkout';
import { reconcileStripeSubscription } from '@/lib/account/stripe-subscriptions';
import { orderTaxCents, salesTaxCents } from '@/lib/sales-tax';
import { stripeClient } from '@/lib/account/server';
export const runtime = 'nodejs';
function id(value: string | { id: string } | null | undefined) {
  return typeof value === 'string' ? value : value?.id || null;
}
function check(result: { error: { message: string } | null }) {
  if (result.error) throw new Error(result.error.message);
}
export async function POST(request: Request) {
  if (!process.env.STRIPE_WEBHOOK_SECRET)
    return NextResponse.json(
      { error: 'Webhook is not configured.' },
      { status: 503 },
    );
  const stripe = stripeClient();
  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(
      await request.text(),
      request.headers.get('stripe-signature') || '',
      process.env.STRIPE_WEBHOOK_SECRET,
    );
  } catch {
    return NextResponse.json({ error: 'Invalid signature.' }, { status: 400 });
  }
  const admin = createAdminClient();
  const prior = await admin
    .from('stripe_webhook_events')
    .select('processing_status')
    .eq('stripe_event_id', event.id)
    .maybeSingle();
  if (prior.error)
    return NextResponse.json(
      { error: 'Unable to record payment event.' },
      { status: 500 },
    );
  if (prior.data?.processing_status === 'processed')
    return NextResponse.json({ received: true });
  check(
    await admin.from('stripe_webhook_events').upsert(
      {
        stripe_event_id: event.id,
        event_type: event.type,
        processing_status: 'processing',
      },
      { onConflict: 'stripe_event_id' },
    ),
  );
  try {
    if (
      event.type === 'checkout.session.completed' ||
      event.type === 'checkout.session.async_payment_succeeded'
    ) {
      const session = event.data.object as Stripe.Checkout.Session;
      if (session.payment_status === 'paid') {
        if (session.metadata?.order_change_id) {
          const change = await admin
            .from('customer_order_changes')
            .select('*')
            .eq('id', session.metadata.order_change_id)
            .single();
          check(change);
          if (
            !change.data ||
            change.data.stripe_checkout_session_id !== session.id ||
            session.currency !== 'usd' ||
            session.amount_total !==
              change.data.new_total_cents - change.data.old_total_cents
          )
            throw new Error(
              'Adjustment payment does not match reserved order change.',
            );
          check(
            await admin.rpc('finish_customer_order_change', {
              p_change_id: change.data.id,
            }),
          );
        } else if (session.metadata?.order_id) {
          const order = await admin
            .from('orders')
            .select('id,total_cents,order_type,subtotal_cents,glass_fee_cents,deposit_cents,delivery_fee_cents,tax_rate_bps,stripe_checkout_session_id')
            .eq('id', session.metadata.order_id)
            .single();
          check(order);
          if (!order.data || session.currency !== 'usd')
            throw new Error('Payment amount does not match order.');
          const pendingStripeWrite = session.mode === 'subscription' &&
            order.data.order_type === 'subscription' && !order.data.stripe_checkout_session_id;
          if (pendingStripeWrite && session.amount_total !== order.data.total_cents) {
            const amounts = [order.data.subtotal_cents, order.data.glass_fee_cents ?? 0,
              order.data.deposit_cents ?? 0, order.data.delivery_fee_cents ?? 0];
            const base = amounts.reduce((total, amount) => total + amount, 0);
            const tax = session.total_details?.amount_tax;
            if (!order.data.tax_rate_bps || session.amount_subtotal !== base || tax == null ||
              ![salesTaxCents(base), orderTaxCents(amounts)].includes(tax) || session.amount_total !== base + tax) {
              throw new Error('Payment amount does not match order.');
            }
            check(await admin.from('orders').update({
              stripe_checkout_session_id: session.id,
              tax_cents: tax,
              total_cents: session.amount_total,
            }).eq('id', order.data.id).eq('status', 'pending').is('stripe_checkout_session_id', null));
          } else if (session.amount_total !== order.data.total_cents) {
            throw new Error('Payment amount does not match order.');
          }
          const subscription = session.subscription
            ? await stripe.subscriptions.retrieve(id(session.subscription)!)
            : null;
          const price = subscription?.items.data[0]?.price;
          let paymentIntent = id(session.payment_intent);
          if (!paymentIntent && session.invoice) {
            const invoice = await stripe.invoices.retrieve(
              id(session.invoice)!,
            );
            paymentIntent = id(invoice.payment_intent);
          }
          check(
            await admin.rpc('record_customer_checkout_payment', {
              p_order_id: order.data.id,
              p_session_id: session.id,
              p_payment_intent_id: paymentIntent,
              p_stripe_customer_id: id(session.customer),
              p_stripe_subscription_id: id(session.subscription),
              p_stripe_price_id: price?.id || null,
              p_recurring_amount: price?.unit_amount
                ? price.unit_amount *
                  (subscription?.items.data[0]?.quantity || 1)
                : null,
            }),
          );
          if (subscription) await reconcileStripeSubscription(admin, stripe, subscription);
        }
      }
    } else if (event.type === 'invoice.paid') {
      const payload = event.data.object as Stripe.Invoice;
      // Newer webhook versions nest the subscription under parent. Fetch
      // through our pinned Stripe API for consistent tax and payment fields.
      const invoice = payload.billing_reason?.startsWith('subscription_') &&
        payload.billing_reason !== 'subscription_create' && !payload.subscription
        ? await stripe.invoices.retrieve(payload.id)
        : payload;
      if (payload.billing_reason === 'subscription_cycle' && !invoice.subscription)
        throw new Error('Renewal invoice is missing its subscription.');
      if (invoice.currency !== 'usd')
        throw new Error('Unsupported invoice currency.');
      // A free trial or a zero-dollar plan change is not a meal delivery.
      const creditedCycle = invoice.billing_reason === 'subscription_cycle' &&
        invoice.status === 'paid' && invoice.amount_paid === 0 &&
        invoice.amount_remaining === 0 && invoice.subtotal > 0 &&
        ((invoice.total === 0 && invoice.total_discount_amounts?.some(d => d.amount > 0)) ||
          (invoice.total > 0 && invoice.starting_balance <= -invoice.total));
      if (
        (invoice.amount_paid > 0 || creditedCycle) &&
        invoice.subscription &&
        invoice.billing_reason !== 'subscription_create'
      ) {
        const remote = await stripe.subscriptions.retrieve(id(invoice.subscription)!);
        const local = await admin.from('subscriptions').select('stripe_discovered')
          .eq('stripe_subscription_id', remote.id).maybeSingle();
        check(local);
        if (local.data?.stripe_discovered && remote.metadata.order_id) {
          throw new Error('Subscription checkout is still being confirmed; retry invoice.');
        }
        // Stripe-only subscriptions have no storefront order or meal selection.
        if (!local.data?.stripe_discovered) {
          let deliveryCents = 0;
          const lines = await stripe.invoices.listLineItems(invoice.id, { limit: 100 });
          for (const line of lines.data) {
            const productRef = line.price?.product;
            const product = typeof productRef === 'string' ? await stripe.products.retrieve(productRef) : productRef;
            if (product && !product.deleted && product.metadata?.charge_type === 'delivery') deliveryCents += line.amount;
          }
          check(
            await admin.rpc('record_customer_subscription_invoice', {
              p_invoice_id: invoice.id,
              p_stripe_subscription_id: id(invoice.subscription),
              p_payment_intent_id: id(invoice.payment_intent),
              p_amount: invoice.amount_paid,
              ...(creditedCycle ? { p_credited_cycle: true } : {}),
              // Store net amounts consistently with amount_paid.
              p_tax_cents: creditedCycle ? 0 : invoice.total_tax_amounts.reduce((sum, tax) => sum + tax.amount, 0),
              p_delivery_cents: creditedCycle ? 0 : deliveryCents,
              p_tax_rate_bps: remote.metadata.sales_tax_bps === '825' ? 825 : 0,
            }),
          );
        }
      }
    } else if (
      event.type === 'customer.subscription.created' ||
      event.type === 'customer.subscription.updated' ||
      event.type === 'customer.subscription.deleted'
    ) {
      const incoming = event.data.object as Stripe.Subscription;
      const remote = event.type === 'customer.subscription.deleted'
        ? incoming : await stripe.subscriptions.retrieve(incoming.id);
      await reconcileStripeSubscription(admin, stripe, remote);
    } else if (
      event.type === 'checkout.session.expired' ||
      event.type === 'checkout.session.async_payment_failed'
    ) {
      const session = event.data.object as Stripe.Checkout.Session;
      if (session.metadata?.order_change_id) {
        // Let the customer retry with the same reserved payload and a fresh session.
        check(
          await admin
            .from('customer_order_changes')
            .update({ status: 'pending' })
            .eq('id', session.metadata.order_change_id)
            .eq('stripe_checkout_session_id', session.id),
        );
      } else if (session.metadata?.order_id && session.mode === 'subscription') {
        if (event.type === 'checkout.session.expired') {
          await closeExpiredSubscriptionCheckout(admin, session.metadata.order_id, session.id);
          await closeExpiredSubscriptionCheckout(admin, session.metadata.order_id, null);
        }
      } else if (session.metadata?.order_id) {
        check(await admin.from('orders').update({ status: 'canceled', fulfillment_status: 'canceled' })
          .eq('id', session.metadata.order_id).eq('stripe_checkout_session_id', session.id)
          .eq('status', 'pending').eq('payment_status', 'unpaid'));
      }
    }
    check(
      await admin
        .from('stripe_webhook_events')
        .update({
          processing_status: 'processed',
          processed_at: new Date().toISOString(),
          error_message: null,
        })
        .eq('stripe_event_id', event.id),
    );
    revalidatePath('/account');
    revalidatePath('/admin/orders');
    return NextResponse.json({ received: true });
  } catch (error) {
    console.error('Customer billing webhook failed', event.id, error);
    await admin
      .from('stripe_webhook_events')
      .update({
        processing_status: 'failed',
        error_message:
          error instanceof Error ? error.message : 'Processing failed',
      })
      .eq('stripe_event_id', event.id);
    return NextResponse.json(
      { error: 'Payment event processing failed. Please retry.' },
      { status: 500 },
    );
  }
}
