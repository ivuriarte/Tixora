/**
 * The service fee an admission order pays, in pesos. ONE rule, used both when an order is created
 * (RegistrationsService.createImpl) and when the public event page shows the total, so the page
 * can never show a smaller "Total" than the payment page asks for.
 *  - free events: no fee
 *  - otherwise: the event's flat platform fee, once per order (not per attendee), except a free
 *    ticket on an event whose fee is also zero
 */
export function admissionOrderFee(input: {
  isFree: boolean;
  unitPrice: number;
  platformFee: unknown;
}): number {
  const fee = Number(input.platformFee ?? 50);
  if (input.isFree || (input.unitPrice === 0 && fee === 0)) return 0;
  return fee;
}
