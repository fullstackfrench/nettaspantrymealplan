import type { CartLine, SelectedPlan } from './cart';

const key = 'checkout:sign-in-cart';
let signInEmail = '';

export function rememberCheckout(lines: CartLine[], email: string, plan: SelectedPlan | null = null) {
  signInEmail = email;
  try {
    sessionStorage.setItem(key, JSON.stringify({ lines, plan, expires: Date.now() + 30 * 60_000 }));
  } catch {
    // The in-memory cart still works for same-tab client navigation.
  }
}

export function checkoutEmail() {
  return signInEmail;
}

export function takeCheckoutCart(): { lines: CartLine[]; plan: SelectedPlan | null } | null {
  signInEmail = '';
  try {
    const stored = sessionStorage.getItem(key);
    if (!stored) return null;
    sessionStorage.removeItem(key);
    const { lines, plan = null, expires } = JSON.parse(stored);
    if (!(expires > Date.now()) || !Array.isArray(lines) || !lines.length ||
        !lines.every(line => line?.display && Number.isSafeInteger(line.quantity) && line.quantity > 0)) return null;
    if (plan === null) {
      if (lines.every(line => line.kind === 'one_time' && Number.isSafeInteger(line.display.unitPriceCents)))
        return { lines, plan };
    } else if (typeof plan.id === 'string' && typeof plan.name === 'string' &&
      Number.isSafeInteger(plan.priceCents) && plan.priceCents > 0 &&
      Number.isSafeInteger(plan.includedCredits) && plan.includedCredits > 0 &&
      lines.every(line => line.kind === 'subscription' && ['side', 'entree'].includes(line.subscriptionKind))) {
      return { lines, plan };
    }
  } catch {
    // Ignore unavailable or malformed browser storage.
  }
  return null;
}
