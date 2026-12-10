import ResetOnSuccessForm from '@/components/admin/ResetOnSuccessForm';
import { TERMINAL_SUBSCRIPTION_STATUSES } from '@/lib/account/subscription-policy';
import { reconcileSubscriptions } from './actions';
import { formatOrderDate } from '@/lib/admin/order-details';
import { requireAdmin } from '@/lib/auth/require-admin';
import { formatCents } from '@/lib/constants';
import type { Customer, Subscription } from '@/lib/types';

export const dynamic = 'force-dynamic';

const PAGE_SIZE = 500;

type BillingSubscription = Pick<Subscription,
  'id' | 'customer_id' | 'plan_size' | 'plan_name_snapshot' |
  'included_credits_snapshot' | 'price_cents_snapshot' |
  'billing_interval_snapshot' | 'billing_interval_count_snapshot' |
  'stripe_subscription_id' | 'created_at' | 'status'
> & {
  cancel_at_period_end: boolean;
  stripe_discovered: boolean;
  customer: Pick<Customer, 'full_name' | 'email'> | null;
};

function billingFrequency(interval: string | null, count: number | null) {
  if (!interval) return 'Not recorded';
  return count && count > 1 ? `Every ${count} ${interval}s` : `Every ${interval}`;
}

export default async function SubscriptionsAdmin() {
  const supabase = await requireAdmin();
  const query = supabase
    .from('subscriptions')
    .select(`
      id, customer_id, plan_size, plan_name_snapshot, included_credits_snapshot,
      price_cents_snapshot, billing_interval_snapshot, billing_interval_count_snapshot,
      status, cancel_at_period_end, stripe_discovered, stripe_subscription_id, created_at,
      customer:customers!subscriptions_customer_id_fkey(full_name, email)
    `)
    .not('status', 'in', `(${TERMINAL_SUBSCRIPTION_STATUSES.join(',')})`)
    .order('created_at', { ascending: false })
    .order('id')
    .returns<BillingSubscription[]>();

  const first = await query.range(0, PAGE_SIZE - 1);
  if (first.error) throw first.error;
  const subscriptions = first.data;
  for (let offset = PAGE_SIZE; subscriptions.length === offset; offset += PAGE_SIZE) {
    const result = await query.range(offset, offset + PAGE_SIZE - 1);
    if (result.error) throw result.error;
    subscriptions.push(...result.data);
  }

  const byCustomer = new Map<string, typeof subscriptions>();
  for (const subscription of subscriptions) {
    const group = byCustomer.get(subscription.customer_id) ?? [];
    group.push(subscription);
    byCustomer.set(subscription.customer_id, group);
  }

  const customers = Array.from(byCustomer.values()).sort(([a], [b]) =>
    (a.customer?.full_name || a.customer?.email || '').localeCompare(
      b.customer?.full_name || b.customer?.email || '',
    ),
  );

  const conflicts = customers.filter((group) => group.length > 1).length;
  const activeCustomers = customers.filter((group) => group.some((sub) => sub.status === 'active')).length;
  const activeSubscriptions = subscriptions.filter((sub) => sub.status === 'active').length;

  return (
    <section aria-labelledby="subscriptions-heading">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="subscriptions-heading" className="font-display text-2xl font-bold text-brand-plum">
            Subscriptions
          </h2>
          <p className="mt-2 text-sm leading-6 text-ink/65">
            {activeCustomers} active {activeCustomers === 1 ? 'subscriber' : 'subscribers'} ·{' '}
            {activeSubscriptions} active {activeSubscriptions === 1 ? 'subscription' : 'subscriptions'}
            {conflicts > 0 && ` · ${conflicts} ${conflicts === 1 ? 'customer needs' : 'customers need'} review`}
          </p>
        </div>
        <ResetOnSuccessForm action={reconcileSubscriptions}>
          <button className="admin-secondary-button">Sync from Stripe</button>
        </ResetOnSuccessForm>
      </div>

      {customers.length === 0 ? (
        <p className="admin-empty-state mt-5">No subscriptions that can still bill or resume.</p>
      ) : (
        <div className="mt-5 space-y-4">
          {customers.map((group) => {
            const { customer, customer_id } = group[0];
            return (
              <article key={customer_id} className="admin-card p-5 sm:p-6">
                <header className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h3 className="break-words font-bold text-brand-plum">
                      {customer?.full_name || customer?.email || 'Customer unavailable'}
                    </h3>
                    {customer?.full_name && <p className="break-all text-sm text-ink/65">{customer.email}</p>}
                  </div>
                  {group.length > 1 && (
                    <p className="rounded-full bg-amber-100 px-3 py-1 text-sm font-semibold text-amber-900">
                      {group.length} subscriptions can bill or resume
                    </p>
                  )}
                </header>

                <ul className="mt-4 divide-y divide-brand-plum/10 border-t border-brand-plum/10">
                  {group.map((subscription) => {
                    const meals = subscription.included_credits_snapshot ?? subscription.plan_size;
                    return (
                      <li key={subscription.id} className="py-4 last:pb-0">
                        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                          <h4 className="font-semibold text-brand-plum">
                            {subscription.plan_name_snapshot || (meals ? `${meals}-meal plan` : 'Stripe subscription')}
                          </h4>
                          <span className={subscription.status === 'active' && !subscription.cancel_at_period_end ? 'text-sm font-medium text-moss-700' : 'text-sm font-medium text-amber-900'}>
                            {subscription.cancel_at_period_end ? 'Cancels at period end' : subscription.status.replaceAll('_', ' ')}
                          </span>
                        </div>
                        {subscription.stripe_discovered && (
                          <p className="mt-2 text-sm text-ink/65">Found in Stripe without a completed storefront checkout.</p>
                        )}
                        <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-3 text-sm sm:grid-cols-4">
                          <div><dt className="text-ink/65">Meals per cycle</dt><dd>{meals || 'Not recorded'}</dd></div>
                          <div>
                            <dt className="text-ink/65">Plan price</dt>
                            <dd>{subscription.price_cents_snapshot === null ? 'Not recorded' : formatCents(subscription.price_cents_snapshot)}</dd>
                          </div>
                          <div>
                            <dt className="text-ink/65">Billing frequency</dt>
                            <dd>{billingFrequency(subscription.billing_interval_snapshot, subscription.billing_interval_count_snapshot)}</dd>
                          </div>
                          <div>
                            <dt className="text-ink/65">Started</dt>
                            <dd><time dateTime={subscription.created_at}>{formatOrderDate(subscription.created_at)}</time></dd>
                          </div>
                          <div className="col-span-full min-w-0">
                            <dt className="text-ink/65">Stripe subscription ID</dt>
                            <dd className="break-all">{subscription.stripe_subscription_id ?? 'Not recorded'}</dd>
                          </div>
                        </dl>
                      </li>
                    );
                  })}
                </ul>
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
