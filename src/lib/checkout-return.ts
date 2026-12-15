import type { CartLine } from './cart';

const key = 'checkout:sign-in-cart';
let signInEmail = '';

export function rememberCheckout(lines: CartLine[], email: string) {
  signInEmail = email;
  try {
    sessionStorage.setItem(key, JSON.stringify({ lines, expires: Date.now() + 30 * 60_000 }));
  } catch {
    // The in-memory cart still works for same-tab client navigation.
  }
}

export function checkoutEmail() {
  return signInEmail;
}

export function takeCheckoutCart(): CartLine[] {
  signInEmail = '';
  try {
    const stored = sessionStorage.getItem(key);
    if (!stored) return [];
    sessionStorage.removeItem(key);
    const { lines, expires } = JSON.parse(stored);
    if (expires > Date.now() && Array.isArray(lines) &&
      lines.every(line => line?.kind === 'one_time' && line.display &&
        Number.isSafeInteger(line.quantity) && line.quantity > 0 &&
        Number.isSafeInteger(line.display.unitPriceCents))) return lines;
  } catch {
    // Ignore unavailable or malformed browser storage.
  }
  return [];
}
