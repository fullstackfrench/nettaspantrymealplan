'use server';

import { revalidatePath } from 'next/cache';
import { stripeClient } from '@/lib/account/server';
import { reconcileStripeSubscription } from '@/lib/account/stripe-subscriptions';
import { requireAdmin } from '@/lib/auth/require-admin';

export async function reconcileSubscriptions() {
  const admin = await requireAdmin();
  try {
    const stripe = stripeClient();
    for await (const subscription of stripe.subscriptions.list({
      status: 'all',
      limit: 100,
      expand: ['data.customer'],
    })) {
      await reconcileStripeSubscription(admin, stripe, subscription);
    }
    revalidatePath('/admin/subscriptions');
    return {};
  } catch (error) {
    console.error('Stripe subscription reconciliation failed', error);
    return { error: 'Stripe sync did not finish. Retry to check the remaining subscriptions.' };
  }
}
