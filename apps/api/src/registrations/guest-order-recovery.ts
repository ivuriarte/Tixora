/**
 * Guest order recovery (docs/specs/guest-order-recovery.md): small, pure rules shared by the
 * registrations service, the payment-proof service, the public event endpoint and the scheduler.
 * Nothing here reads a request value; every input comes from the database or configuration.
 */

/** Audit action written when the 5-minute cleanup (or a read) ends an unpaid hold by expiry. */
export const HOLD_EXPIRED_AUDIT_ACTION = 'REGISTRATION_AUTO_CANCELLED';
/**
 * The same audit action is also written when a tier's sale period ends. Only these reasons mean
 * "the hold ran out" (a late payment may still be accepted); "Sale period ended" never reopens.
 */
export const HOLD_EXPIRY_REASONS = ['Guest checkout hold expired', 'Registration abandoned', 'Hold expired'];

/** Statuses a signed-in buyer may claim when the order's lead email equals their account email. */
export const CLAIMABLE_BY_EMAIL_STATUSES = [
  'pending_payment',
  'proof_submitted',
  'pending_approval',
  'rejected',
  'verified',
] as const;

/** Statuses an organizer may send an ownership link for (a cancelled order is handled separately). */
export const OWNERSHIP_LINK_STATUSES = [
  'pending_payment',
  'proof_submitted',
  'pending_approval',
  'rejected',
  'verified',
] as const;

/** An organizer's ownership link stays usable for 72 hours. */
export const OWNERSHIP_LINK_TTL_SECONDS = 72 * 3600;
/** At most this many ownership links per order per day (abuse and mistake guard). */
export const OWNERSHIP_LINKS_PER_ORDER_PER_DAY = 5;
/**
 * Error codes the web app turns into plain instructions. ACCOUNT_HAS_ORDER: the account with the
 * link's email already has an active order for the event (one per account), so the buyer needs a
 * link to a different email. ORDER_TAKEN: another account already owns the order.
 */
export const OWNERSHIP_LINK_ACCOUNT_HAS_ORDER = 'OWNERSHIP_LINK_ACCOUNT_HAS_ORDER';
export const OWNERSHIP_LINK_ORDER_TAKEN = 'OWNERSHIP_LINK_ORDER_TAKEN';

/**
 * Whether guests give their details BEFORE paying for this event.
 * `raw` is the `GUEST_DETAILS_FIRST_EVENT_IDS` value: comma-separated ids, or `*` for all.
 */
export function isDetailsFirstEvent(raw: string | undefined | null, eventId: string | undefined | null): boolean {
  if (!raw || !eventId) return false;
  const ids = raw
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  return ids.includes('*') || ids.includes(eventId);
}

export interface LatePaymentFacts {
  status: string;
  holdExpiresAt: Date | null;
  /** True when the most recent cancel of this order was the hold-expiry cleanup. */
  cancelledByHoldExpiry: boolean;
  proofCount: number;
  attendeeCount: number;
  /** Add-on (inclusion) line items: their stock is not re-reserved, so late payment is not offered. */
  inclusionItemCount: number;
}

/**
 * A late payment can still be accepted when the hold ended by expiry (not by the buyer or the
 * organizer), within the retention window, before any proof, and the order has its details
 * (so the organizer can match it). Seat capacity is checked separately, under a lock.
 */
export function latePaymentWindowOpen(facts: LatePaymentFacts, retentionHours: number, now = new Date()): boolean {
  if (facts.status !== 'cancelled' || !facts.cancelledByHoldExpiry) return false;
  if (!facts.holdExpiresAt) return false;
  if (facts.proofCount > 0 || facts.attendeeCount === 0 || facts.inclusionItemCount > 0) return false;
  const windowEnd = facts.holdExpiresAt.getTime() + retentionHours * 3_600_000;
  return now.getTime() <= windowEnd;
}

/** The slice of the Prisma client (or a transaction client) `readLatePaymentFacts` needs. */
export interface LatePaymentFactsClient {
  registration: { findUnique: (args: any) => Promise<any> };
  auditLog: { findFirst: (args: any) => Promise<any> };
}

/** Loads everything `latePaymentWindowOpen` needs for one order. Null when the order is missing. */
export async function readLatePaymentFacts(
  client: LatePaymentFactsClient,
  registrationId: string,
): Promise<LatePaymentFacts | null> {
  const registration = await client.registration.findUnique({
    where: { id: registrationId },
    select: {
      status: true,
      holdExpiresAt: true,
      // Only attendees that still carry an email count: anonymised rows (72 h rule) do not.
      _count: { select: { proofs: true, attendees: { where: { email: { not: null } } } } },
      lineItems: { where: { kind: 'inclusion' }, select: { id: true } },
    },
  });
  if (!registration) return null;
  let cancelledByHoldExpiry = false;
  if (registration.status === 'cancelled') {
    // The most recent ending of this order decides: a buyer or organizer cancel is never reopened.
    const lastEnd = await client.auditLog.findFirst({
      where: {
        registrationId,
        action: { in: [HOLD_EXPIRED_AUDIT_ACTION, 'REGISTRATION_CANCELLED', 'REGISTRATION_HOLD_RELEASED'] },
      },
      orderBy: { createdAt: 'desc' },
      select: { action: true, metadata: true },
    });
    const reason = (lastEnd?.metadata as { reason?: unknown } | null | undefined)?.reason;
    cancelledByHoldExpiry =
      lastEnd?.action === HOLD_EXPIRED_AUDIT_ACTION &&
      typeof reason === 'string' &&
      HOLD_EXPIRY_REASONS.includes(reason);
  }
  return {
    status: registration.status,
    holdExpiresAt: registration.holdExpiresAt ?? null,
    cancelledByHoldExpiry,
    proofCount: registration._count?.proofs ?? 0,
    attendeeCount: registration._count?.attendees ?? 0,
    inclusionItemCount: registration.lineItems?.length ?? 0,
  };
}
