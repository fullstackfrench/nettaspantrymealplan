/** Food subtotal only; delivery fees and container deposits do not qualify. */
export const MINIMUM_ORDER_CENTS = 4500;
export const MINIMUM_ORDER_MESSAGE = 'The minimum food order is $45, before delivery fees and glass-container deposits.';

export function meetsOrderMinimum(subtotalCents: number) {
  return Number.isSafeInteger(subtotalCents) && subtotalCents >= MINIMUM_ORDER_CENTS;
}

export function assertOrderMinimum(subtotalCents: number) {
  if (!meetsOrderMinimum(subtotalCents)) throw new Error(MINIMUM_ORDER_MESSAGE);
}
