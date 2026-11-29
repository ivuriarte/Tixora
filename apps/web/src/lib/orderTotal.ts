/**
 * What a buyer pays for an admission order, shown BEFORE checkout. The fee is NOT computed here:
 * it comes from the API per tier (`orderFee`, the same server rule checkout uses), so the page can
 * never show a smaller total than the payment page asks for. This only adds the server's numbers
 * for display. Without a server fee (an older API), no total is claimed.
 * Referral discounts are applied by the server later and are not shown here.
 */
export interface OrderTotalInput {
  unitPrice: number;
  qty: number;
  /** Server-computed service fee for one order of this tier, in pesos. */
  orderFee?: number | null;
}

export interface OrderTotal {
  subtotal: number;
  /** Null when the server did not say (then the page says the fee is shown on the next step). */
  fee: number | null;
  total: number | null;
}

export function orderTotal({ unitPrice, qty, orderFee }: OrderTotalInput): OrderTotal {
  const safeQty = Number.isFinite(qty) && qty > 0 ? Math.floor(qty) : 1;
  const price = Number.isFinite(unitPrice) && unitPrice > 0 ? unitPrice : 0;
  const subtotal = price * safeQty;
  const fee = typeof orderFee === 'number' && Number.isFinite(orderFee) && orderFee >= 0 ? orderFee : null;
  return { subtotal, fee, total: fee === null ? null : subtotal + fee };
}
