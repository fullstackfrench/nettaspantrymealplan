import 'server-only';
import { createAdminClient, createSessionClient } from '@/lib/supabase/server';
import { subscriptionAccountAction, TERMINAL_SUBSCRIPTION_STATUSES } from './subscription-policy';

export async function subscriptionAccess() {
  const { data: { user }, error } = await createSessionClient().auth.getUser();
  if (error && error.name !== 'AuthSessionMissingError') throw error;
  if (!user?.email_confirmed_at || !user.email) return { verified: false, accountAction: null };

  const admin = createAdminClient();
  const customer = await admin.from('customers').select('id').eq('auth_user_id', user.id).maybeSingle();
  if (customer.error) throw customer.error;
  if (!customer.data) return { verified: true, accountAction: null };

  const result = await admin.from('subscriptions').select('status, cancel_at_period_end, stripe_discovered')
    .eq('customer_id', customer.data.id)
    .not('status', 'in', `(${TERMINAL_SUBSCRIPTION_STATUSES.join(',')})`).limit(2);
  if (result.error) throw result.error;
  if (!result.data.length) return { verified: true, accountAction: null };
  const subscription = result.data[0];
  return { verified: true, accountAction: result.data.length > 1 || subscription.stripe_discovered
    ? 'Manage subscriptions'
    : subscriptionAccountAction(subscription.status, subscription.cancel_at_period_end) };
}
