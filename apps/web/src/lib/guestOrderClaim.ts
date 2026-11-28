import api from '@/lib/api';
import { readApiFailure } from '@/lib/guestHold';

export type ClaimOutcome = 'claimed' | 'none' | 'failed';

/**
 * Guest order recovery: attach the signed-in account's guest orders (orders whose lead attendee
 * email is the account's verified, code-confirmed email) to the account. The server decides
 * everything; this only asks. A failure (network, rate limit) is reported as such, never as
 * "nothing found", so the page can offer "Try again" instead of a wrong "not your order".
 */
export async function claimGuestOrders(): Promise<{ ids: string[]; failed: boolean }> {
  try {
    const response = await api.post('/registrations/claim-guest-orders');
    const body = (response.data?.data ?? response.data) as { claimed?: Array<{ id?: unknown }> } | undefined;
    const ids = (body?.claimed ?? [])
      .map((item) => item?.id)
      .filter((id): id is string => typeof id === 'string');
    return { ids, failed: false };
  } catch (err) {
    // 404: the server has no such route (an older API during a deploy) — nothing to claim.
    // Anything else (network, rate limit, server error) is a failure the page must say so about.
    return { ids: [], failed: readApiFailure(err).status !== 404 };
  }
}

/** Whether this order was just attached to the signed-in account (it can now be read). */
export async function claimGuestOrder(registrationId: string): Promise<ClaimOutcome> {
  const { ids, failed } = await claimGuestOrders();
  if (ids.includes(registrationId)) return 'claimed';
  return failed ? 'failed' : 'none';
}
