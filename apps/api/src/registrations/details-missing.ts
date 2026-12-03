import { Prisma } from '@prisma/client';

/**
 * "Paid, details missing": the buyer uploaded a payment proof but the attendee details were never
 * saved (for example the order was paid inside the Facebook app and the buyer then switched
 * browsers, losing the order's private key). Such an order cannot be approved (tickets are issued
 * per attendee) and it never expires (the cleanup skips orders with a proof), so the organizer has
 * to see it and send the buyer an ownership link. One definition for every admin view.
 * Spec: docs/specs/in-app-lost-order.md (change 3).
 */
export const DETAILS_MISSING_STATUS = 'details_missing' as const;

/**
 * A buyer in the normal flow sits in this same state for a few minutes (proof uploaded, now typing
 * names). Only orders whose latest proof is older than this count as "details missing", so the
 * organizer is not prompted to chase someone who is about to finish. A new upload restarts the clock.
 */
export const DETAILS_MISSING_GRACE_MINUTES = 30;

export function detailsMissingCutoff(now: Date = new Date()): Date {
  return new Date(now.getTime() - DETAILS_MISSING_GRACE_MINUTES * 60_000);
}

export function detailsMissingWhere(now: Date = new Date()): Prisma.RegistrationWhereInput {
  const cutoff = detailsMissingCutoff(now);
  return {
    status: 'proof_submitted',
    attendeesCompletedAt: null,
    // At least one proof, and none newer than the cutoff (= the latest proof is older than the cutoff).
    proofs: { some: { createdAt: { lte: cutoff } }, none: { createdAt: { gt: cutoff } } },
  };
}

export function isDetailsMissing(
  registration: {
    status: string;
    attendeesCompletedAt: Date | null;
    /** When the most recent payment proof was uploaded (null = no proof). */
    latestProofAt: Date | null;
  },
  now: Date = new Date(),
): boolean {
  return (
    registration.status === 'proof_submitted' &&
    registration.attendeesCompletedAt === null &&
    registration.latestProofAt !== null &&
    registration.latestProofAt.getTime() <= detailsMissingCutoff(now).getTime()
  );
}

/** Status values the verification queue accepts (anything else is a 400, not a Prisma error). */
export const VERIFICATION_QUEUE_STATUSES = [
  'pending_approval',
  'proof_submitted',
  'pending_payment',
  'verified',
  'rejected',
  DETAILS_MISSING_STATUS,
] as const;

export type VerificationQueueStatus = (typeof VERIFICATION_QUEUE_STATUSES)[number];

export function isVerificationQueueStatus(value: string): value is VerificationQueueStatus {
  return (VERIFICATION_QUEUE_STATUSES as readonly string[]).includes(value);
}
