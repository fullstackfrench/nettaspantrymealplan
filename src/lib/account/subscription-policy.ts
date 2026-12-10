export const TERMINAL_SUBSCRIPTION_STATUSES = ['canceled', 'incomplete_expired'];

export function holdsSubscriptionSlot(status: string) {
  return !TERMINAL_SUBSCRIPTION_STATUSES.includes(status);
}

export const SUBSCRIPTIONS_PATH = '/account#subscriptions';
export const EXISTING_SUBSCRIPTION_MESSAGE = 'Manage your existing subscription from your account.';

export function subscriptionAccountAction(status: string, endsAtPeriodEnd: boolean) {
  if (status === 'active' && !endsAtPeriodEnd) return 'Choose this week’s meals';
  if (status === 'paused' || endsAtPeriodEnd) return 'Resume or manage subscription';
  return 'Manage subscription';
}
