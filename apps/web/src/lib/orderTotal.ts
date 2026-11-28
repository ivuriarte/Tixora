/**
 * What a buyer pays for an admission order, shown BEFORE checkout. Mirrors the server rule in
 * RegistrationsService.createImpl so the event page never shows a smaller "Total" than the payment
 * page asks for (a buyer paid ₱500 against a ₱550 order because of exactly that).
 *  - free events: no fee
 *  - otherwise: one flat service fee per order (not per attendee), except a free ticket on an
 *    event whose fee is also zero
 * Referral discounts are applied by the server later and are not shown here.
 */
export interface OrderTotalInput {
  unitPrice: number;
  qty: number;
  isFree?: boolean;
  platformFee?: number | null;
}

export interface OrderTotal {
  subtotal: number;
  fee: number;
  total: number;
}

export function orderTotal({ unitPrice, qty, isFree = false, platformFee }: OrderTotalInput): OrderTotal {
  const safeQty = Number.isFinite(qty) && qty > 0 ? Math.floor(qty) : 1;
  const price = Number.isFinite(unitPrice) && unitPrice > 0 ? unitPrice : 0;
  const configuredFee = Number(platformFee ?? 50);
  const fee = isFree || (price === 0 && configuredFee === 0) ? 0 : Math.max(0, configuredFee);
  const subtotal = price * safeQty;
  return { subtotal, fee, total: subtotal + fee };
}
