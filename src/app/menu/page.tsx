import MealPlanNotice from '@/components/MealPlanNotice';
import { ORDERING_PAUSED } from '@/lib/constants';
import { SUBSCRIPTIONS_PAUSED } from '@/lib/constants';
import MenuBrowser from '@/components/MenuBrowser';
import { getActiveSubscriptionPlans, getWeeklyMenuMeals } from '@/lib/catalog';
import { subscriptionAccess } from '@/lib/account/subscription-access';
import type { Meal, PublicSubscriptionPlan } from '@/lib/types';

// Re-fetch every 60s so the chef's edits show up without a redeploy.
export const revalidate = 60;

export default async function MenuPage() {
  if (ORDERING_PAUSED) return <MealPlanNotice />;
  let meals: Meal[] = [];
  let plans: PublicSubscriptionPlan[] = [];
  const access = SUBSCRIPTIONS_PAUSED ? null : await subscriptionAccess().catch(() => null);
  let loadFailed = false;
  try {
    [meals, plans] = await Promise.all([getWeeklyMenuMeals(), getActiveSubscriptionPlans()]);
  } catch {
    loadFailed = true;
  }

  return (
    <>
      <div className="relative overflow-hidden border-b border-brand-plum/10 bg-white">
        <div className="absolute -right-20 -top-28 h-72 w-72 rounded-full bg-brand-gold/10 blur-3xl" aria-hidden />
        <div className="relative mx-auto max-w-7xl px-4 py-10 sm:px-6 sm:py-14">
          <h1 className="font-display text-4xl font-bold tracking-tight text-brand-plum md:text-5xl">
            This week&apos;s menu
          </h1>
          <p className="mt-4 max-w-2xl leading-7 text-ink/65">
            Everything is cooked fresh, portioned into glass, and delivered across North
            Carolina. Send the empties back with your next delivery.
          </p>
        </div>
      </div>

      {loadFailed && (
        <div className="mx-auto max-w-7xl px-4 pt-8 sm:px-6">
          <p className="rounded-panel border border-brand-brick/20 bg-clay-100 p-4 text-sm text-ink/75">
            Could not load the menu. Check that your Supabase environment variables are set
            and that <code>schema.sql</code> has been run.
          </p>
        </div>
      )}

      <MenuBrowser meals={meals} plans={plans} subscriptionAction={access?.accountAction ?? null} />
    </>
  );
}
