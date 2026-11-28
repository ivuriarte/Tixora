import api from '@/lib/api';

/**
 * Guest order recovery: attach the signed-in account's guest orders (orders whose lead attendee
 * email is the account's verified email) to the account. The server decides everything; this
 * only asks. Never throws: a failure simply means "nothing was attached".
 */
export async function claimGuestOrders(): Promise<string[]> {
  try {
    const response = await api.post('/registrations/claim-guest-orders');
    const body = (response.data?.data ?? response.data) as { claimed?: Array<{ id?: unknown }> } | undefined;
    return (body?.claimed ?? [])
      .map((item) => item?.id)
      .filter((id): id is string => typeof id === 'string');
  } catch {
    return [];
  }
}

/** True when this order was just attached to the signed-in account (it can now be read). */
export async function claimGuestOrder(registrationId: string): Promise<boolean> {
  return (await claimGuestOrders()).includes(registrationId);
}
