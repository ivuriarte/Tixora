/**
 * Guest order recovery on proof upload:
 *  - a rejected order coming back into review takes its seats again (it no longer counted), and
 *    is refused with SEATS_UNAVAILABLE when the tier filled up meanwhile
 *  - a hold that EXPIRED can still take a late proof inside the window, if seats are free
 *  - a guest who gave details before paying gets the "transaction submitted" email on upload
 */
import { BadRequestException } from '@nestjs/common';
import { createHash } from 'crypto';
import { PaymentProofsService } from './payment-proofs.service';

const NOW = new Date('2026-11-29T10:00:00.000Z');
const TOKEN = 'valid-scoped-token';

function fixture(options: {
  status: string;
  attendeesCompletedAt?: Date | null;
  totalQuantity?: number;
  occupied?: number;
  lastEnd?: { action: string; metadata: unknown } | null;
  holdExpiredHoursAgo?: number;
  attendees?: number;
  /** Late-payment re-check under the lock: the sale window, event and newer orders. */
  saleEndsAt?: Date | null;
  eventStatus?: string;
  newerOrder?: boolean;
  /** Late-payment facts as seen INSIDE the transaction (the cleanup may have just run). */
  factsInsideTx?: { attendees: number };
}) {
  const registration = {
    id: 'registration-1',
    userId: null,
    guestAccessTokenHash: createHash('sha256').update(TOKEN).digest('hex'),
    status: options.status,
    eventId: 'event-1',
    total: 550,
    attendeeCount: 2,
    attendeesCompletedAt: options.attendeesCompletedAt ?? null,
    tierId: 'tier-1',
    referenceNumber: 'AXN-2026-TEST1',
    event: { title: 'Sample Event' },
  };
  const lateFacts = {
    status: options.status,
    holdExpiresAt: new Date(NOW.getTime() - (options.holdExpiredHoursAgo ?? 2) * 3_600_000),
    _count: { proofs: 0, attendees: options.attendees ?? 2 },
    lineItems: [],
  };
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([{ total_quantity: options.totalQuantity ?? 10 }]),
    paymentProof: {
      create: jest.fn().mockResolvedValue({
        id: 'proof-1',
        registrationId: 'registration-1',
        imageUrl: 'https://cdn.example.com/proof.webp',
        status: 'pending',
        createdAt: NOW,
      }),
    },
    registration: {
      update: jest.fn().mockResolvedValue({}),
      findUnique: jest.fn().mockImplementation(async (args: { select?: Record<string, unknown> }) => {
        if (args.select && '_count' in args.select) {
          return options.factsInsideTx
            ? { ...lateFacts, _count: { proofs: 0, attendees: options.factsInsideTx.attendees } }
            : lateFacts;
        }
        if (args.select && 'tier' in args.select) {
          return {
            eventId: 'event-1',
            tier: { saleEndsAt: options.saleEndsAt ?? null },
            event: { status: options.eventStatus ?? 'on_sale', startsAt: new Date(NOW.getTime() + 30 * 86_400_000) },
            attendees: [{ email: 'lead@example.com' }],
          };
        }
        return { status: options.status, attendeesCompletedAt: options.attendeesCompletedAt ?? null };
      }),
      findFirst: jest.fn().mockResolvedValue(options.newerOrder ? { id: 'newer' } : null),
      aggregate: jest.fn().mockResolvedValue({ _sum: { attendeeCount: options.occupied ?? 0 } }),
    },
    auditLog: { findFirst: jest.fn().mockResolvedValue(options.lastEnd ?? null) },
    ticket: { count: jest.fn().mockResolvedValue(0) },
    ticketTier: { update: jest.fn().mockResolvedValue({}) },
  };
  const prisma = {
    registration: {
      findUnique: jest.fn().mockImplementation(async (args: { select?: Record<string, unknown> }) =>
        args.select && '_count' in args.select ? lateFacts : registration,
      ),
    },
    auditLog: { findFirst: jest.fn().mockResolvedValue(options.lastEnd ?? null) },
    attendee: {
      findMany: jest.fn().mockResolvedValue([
        { email: 'Lead@Example.com', firstName: 'Pat', lastName: 'Lee' },
        { email: 'lead@example.com', firstName: 'Pat', lastName: 'Lee' },
        { email: 'friend@example.com', firstName: 'Sam', lastName: 'Cruz' },
      ]),
    },
    $transaction: jest.fn((callback: (client: typeof tx) => Promise<unknown>) => callback(tx)),
  };
  const upload = {
    uploadPaymentProof: jest.fn().mockResolvedValue({
      imageUrl: 'https://cdn.example.com/proof.webp',
      cloudinaryPublicId: 'proofs/proof-1',
    }),
    deleteStoredImage: jest.fn().mockResolvedValue(undefined),
  };
  const audit = { log: jest.fn().mockResolvedValue(undefined), logWith: jest.fn().mockResolvedValue(undefined) };
  const funnel = { track: jest.fn().mockResolvedValue(undefined) };
  const email = { sendRegistrationSubmittedEmail: jest.fn().mockResolvedValue(undefined) };
  const config = { get: jest.fn((key: string) => (key === 'guestHold.unpaidRetentionHours' ? 72 : undefined)) };
  const service = new PaymentProofsService(
    prisma as any,
    upload as any,
    audit as any,
    funnel as any,
    undefined,
    email as any,
    config as any,
  );
  const upload1 = () =>
    service.createForGuest('registration-1', TOKEN, Buffer.from('image'), 'image/webp');
  return { service, prisma, upload, tx, audit, email, upload1 };
}

const EXPIRED = { action: 'REGISTRATION_AUTO_CANCELLED', metadata: { reason: 'Guest checkout hold expired' } };

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout'] });
  jest.setSystemTime(NOW);
});
afterEach(() => jest.useRealTimers());

describe('re-upload after a rejection takes the seats again', () => {
  it('locks the tier, counts seats in use and refreshes sold_quantity', async () => {
    const { tx, upload1 } = fixture({ status: 'rejected', totalQuantity: 10, occupied: 6, attendeesCompletedAt: NOW });
    await upload1();
    expect(tx.$queryRaw).toHaveBeenCalled();
    expect(tx.ticketTier.update).toHaveBeenCalledWith({ where: { id: 'tier-1' }, data: { soldQuantity: 8 } });
    expect(tx.registration.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'pending_approval' }) }),
    );
  });

  it('refuses with SEATS_UNAVAILABLE when the tier filled up meanwhile, and removes the stored file', async () => {
    const { tx, upload, upload1 } = fixture({ status: 'rejected', totalQuantity: 10, occupied: 9, attendeesCompletedAt: NOW });
    await expect(upload1()).rejects.toMatchObject({ response: expect.objectContaining({ code: 'SEATS_UNAVAILABLE' }) });
    expect(tx.paymentProof.create).not.toHaveBeenCalled();
    expect(upload.deleteStoredImage).toHaveBeenCalledWith('proofs/proof-1');
  });

  it('never sends the guest "submitted" email for a rejected re-upload (the order was submitted before)', async () => {
    const { email, upload1 } = fixture({ status: 'rejected', attendeesCompletedAt: NOW });
    await upload1();
    expect(email.sendRegistrationSubmittedEmail).not.toHaveBeenCalled();
  });
});

describe('late proof after the hold expired', () => {
  it('accepts it inside the window when seats are free, back into review, and audits it', async () => {
    const { tx, audit, upload1 } = fixture({ status: 'cancelled', lastEnd: EXPIRED, attendeesCompletedAt: NOW });
    await upload1();
    expect(tx.ticketTier.update).toHaveBeenCalledWith({ where: { id: 'tier-1' }, data: { soldQuantity: 2 } });
    expect(tx.registration.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'pending_approval' }) }),
    );
    expect(audit.logWith).toHaveBeenCalledWith(tx, expect.objectContaining({ action: 'LATE_PROOF_ACCEPTED' }));
  });

  it('says plainly when the seats are gone (no upload kept)', async () => {
    const { tx, upload1 } = fixture({ status: 'cancelled', lastEnd: EXPIRED, totalQuantity: 4, occupied: 3, attendeesCompletedAt: NOW });
    const attempt = upload1();
    await expect(attempt).rejects.toBeInstanceOf(BadRequestException);
    await expect(attempt).rejects.toMatchObject({ response: expect.objectContaining({ code: 'SEATS_UNAVAILABLE' }) });
    expect(tx.paymentProof.create).not.toHaveBeenCalled();
  });

  it('refuses when the 72-hour cleanup deleted the details while the image was uploading (re-checked under the lock)', async () => {
    const { tx, upload, upload1 } = fixture({ status: 'cancelled', lastEnd: EXPIRED, attendeesCompletedAt: NOW, factsInsideTx: { attendees: 0 } });
    await expect(upload1()).rejects.toMatchObject({ response: expect.objectContaining({ code: 'HOLD_EXPIRED' }) });
    expect(tx.paymentProof.create).not.toHaveBeenCalled();
    expect(upload.deleteStoredImage).toHaveBeenCalled();
  });

  it('refuses after the sale window closed or the event is no longer on sale', async () => {
    const closed = fixture({ status: 'cancelled', lastEnd: EXPIRED, attendeesCompletedAt: NOW, saleEndsAt: new Date(NOW.getTime() - 1000) });
    await expect(closed.upload1()).rejects.toThrow('Sales for these tickets have closed');
    const cancelledEvent = fixture({ status: 'cancelled', lastEnd: EXPIRED, attendeesCompletedAt: NOW, eventStatus: 'cancelled' });
    await expect(cancelledEvent.upload1()).rejects.toThrow('Sales for these tickets have closed');
  });

  it('refuses when the buyer already has a newer active order for the event', async () => {
    const { tx, upload1 } = fixture({ status: 'cancelled', lastEnd: EXPIRED, attendeesCompletedAt: NOW, newerOrder: true });
    await expect(upload1()).rejects.toMatchObject({ response: expect.objectContaining({ code: 'NEWER_ORDER_EXISTS' }) });
    expect(tx.ticketTier.update).not.toHaveBeenCalled();
  });

  it('keeps the old answer (HOLD_EXPIRED) outside the window, after a buyer cancel, or without details', async () => {
    const late = fixture({ status: 'cancelled', lastEnd: EXPIRED, holdExpiredHoursAgo: 80 });
    await expect(late.upload1()).rejects.toMatchObject({ response: expect.objectContaining({ code: 'HOLD_EXPIRED' }) });
    expect(late.upload.uploadPaymentProof).not.toHaveBeenCalled();

    const cancelled = fixture({ status: 'cancelled', lastEnd: { action: 'REGISTRATION_CANCELLED', metadata: {} } });
    await expect(cancelled.upload1()).rejects.toMatchObject({ response: expect.objectContaining({ code: 'HOLD_EXPIRED' }) });

    const noDetails = fixture({ status: 'cancelled', lastEnd: EXPIRED, attendees: 0 });
    await expect(noDetails.upload1()).rejects.toMatchObject({ response: expect.objectContaining({ code: 'HOLD_EXPIRED' }) });
  });
});

describe('details-first upload', () => {
  it('sends each attendee address one "transaction submitted" email', async () => {
    const { email, tx, upload1 } = fixture({ status: 'pending_payment', attendeesCompletedAt: NOW });
    await upload1();
    expect(tx.registration.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'pending_approval' }) }),
    );
    // No seat re-take for an order that never stopped counting.
    expect(tx.ticketTier.update).not.toHaveBeenCalled();
    expect(email.sendRegistrationSubmittedEmail).toHaveBeenCalledTimes(2);
    expect(email.sendRegistrationSubmittedEmail).toHaveBeenCalledWith(
      'lead@example.com',
      'Pat Lee',
      'Sample Event',
      'AXN-2026-TEST1',
      'guest',
    );
  });

  it('does not send it for a payment-first upload (details come after, and send it then)', async () => {
    const { email, upload1 } = fixture({ status: 'pending_payment', attendeesCompletedAt: null });
    await upload1();
    expect(email.sendRegistrationSubmittedEmail).not.toHaveBeenCalled();
  });

  it('never fails the upload when that email cannot be sent', async () => {
    const { email, upload1 } = fixture({ status: 'pending_payment', attendeesCompletedAt: NOW });
    email.sendRegistrationSubmittedEmail.mockRejectedValue(new Error('smtp down'));
    await expect(upload1()).resolves.toMatchObject({ id: 'proof-1' });
  });
});
