import { BadRequestException } from '@nestjs/common';
import { RegistrationsService } from './registrations.service';
import { isDetailsMissing } from './details-missing';

const NOW = new Date('2026-12-03T06:00:00.000Z');
// 30-minute grace period: only orders whose latest proof is older than this count as "details missing".
const CUTOFF = new Date('2026-12-03T05:30:00.000Z');
const DETAILS_MISSING_WHERE = {
  status: 'proof_submitted',
  attendeesCompletedAt: null,
  proofs: { some: { createdAt: { lte: CUTOFF } }, none: { createdAt: { gt: CUTOFF } } },
};

beforeEach(() => {
  jest.useFakeTimers({ now: NOW, advanceTimers: true });
});
afterEach(() => {
  jest.useRealTimers();
});

function makeService() {
  const prisma = {
    registration: {
      count: jest.fn().mockResolvedValue(0),
      findMany: jest.fn().mockResolvedValue([]),
    },
  };
  const service = new RegistrationsService(
    prisma as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
  );
  return { service, prisma };
}

describe('RegistrationsService verification queue readiness', () => {
  it('lists only registrations whose attendee step is complete', async () => {
    const { service, prisma } = makeService();

    await service.listPendingVerifications('event-1', 'proof_submitted');

    expect(prisma.registration.count).toHaveBeenCalledWith({
      where: expect.objectContaining({
        eventId: 'event-1',
        status: 'proof_submitted',
        attendeesCompletedAt: { not: null },
        attendees: { some: {} },
      }),
    });
    expect(prisma.registration.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          attendeesCompletedAt: { not: null },
          attendees: { some: {} },
        }),
      }),
    );
  });

  it('counts orders ready for review plus paid orders whose attendee details are missing', async () => {
    const { service, prisma } = makeService();

    await service.pendingCount();

    // Unpaid payment intents (no proof) are still not organizer work. Paid orders with missing
    // details are: they never expire and only the organizer can send the buyer a link
    // (docs/specs/in-app-lost-order.md, change 3).
    expect(prisma.registration.count).toHaveBeenCalledWith({
      where: {
        OR: [
          {
            status: { in: ['pending_approval', 'proof_submitted'] },
            attendeesCompletedAt: { not: null },
            attendees: { some: {} },
          },
          DETAILS_MISSING_WHERE,
        ],
      },
    });
  });

  it('keeps the badge count scoped to the organizer\'s approved organizations', async () => {
    const { service, prisma } = makeService();

    await service.pendingCount('organizer-user');

    const where = prisma.registration.count.mock.calls[0][0].where;
    expect(where.event).toEqual({
      organization: { approvalStatus: 'approved', members: { some: { userId: 'organizer-user' } } },
    });
    expect(where.OR).toHaveLength(2);
  });
});

describe('RegistrationsService verification queue: paid orders with missing details', () => {
  it('lists proof_submitted orders whose latest proof is over 30 minutes old and no saved attendee details', async () => {
    const { service, prisma } = makeService();

    await service.listPendingVerifications('event-1', 'details_missing');

    const where = prisma.registration.count.mock.calls[0][0].where;
    expect(where).toEqual({ eventId: 'event-1', ...DETAILS_MISSING_WHERE });
    expect(where).not.toHaveProperty('attendees');
    expect(prisma.registration.findMany).toHaveBeenCalledWith(expect.objectContaining({ where }));
  });

  it('flags such rows and never leaves the buyer email blank when a guest email exists', async () => {
    const { service, prisma } = makeService();
    prisma.registration.findMany.mockResolvedValue([
      {
        id: 'reg-1',
        referenceNumber: 'AXN-TEST-0001',
        status: 'proof_submitted',
        tierName: 'VIP',
        attendeeCount: 2,
        total: 2050,
        currency: 'PHP',
        event: { title: 'Test Event', slug: 'test-event' },
        attendees: [],
        proofs: [{ id: 'proof-1', status: 'pending', createdAt: new Date('2026-12-03T05:00:00.000Z') }],
        user: null,
        guestEmail: 'buyer@example.com',
        anonymousBuyerLabel: null,
        attendeesCompletedAt: null,
        createdAt: new Date('2026-12-01T00:00:00.000Z'),
      },
      {
        // Defensive: a row the database could not return for this filter (still typing, 5 minutes ago)
        // is never flagged.
        id: 'reg-2',
        referenceNumber: 'AXN-TEST-0002',
        status: 'proof_submitted',
        tierName: 'VIP',
        attendeeCount: 1,
        total: 1025,
        currency: 'PHP',
        event: { title: 'Test Event', slug: 'test-event' },
        attendees: [],
        proofs: [{ id: 'proof-2', status: 'pending', createdAt: new Date('2026-12-03T05:55:00.000Z') }],
        user: null,
        guestEmail: null,
        attendeesCompletedAt: null,
        createdAt: new Date('2026-12-01T00:00:00.000Z'),
      },
    ]);
    prisma.registration.count.mockResolvedValue(2);

    const result = await service.listPendingVerifications('event-1', 'details_missing');

    expect(result.data[0]).toEqual(
      expect.objectContaining({ id: 'reg-1', detailsMissing: true, leadEmail: 'buyer@example.com', total: 2050 }),
    );
    expect(result.data[1]).toEqual(expect.objectContaining({ id: 'reg-2', detailsMissing: false }));
  });

  it('rejects an unknown status with 400 instead of passing it to the database', async () => {
    const { service, prisma } = makeService();

    await expect(service.listPendingVerifications('event-1', 'not_a_status')).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(prisma.registration.count).not.toHaveBeenCalled();
    expect(prisma.registration.findMany).not.toHaveBeenCalled();
  });

  it('keeps the existing statuses requiring saved attendee details', async () => {
    for (const status of ['pending_approval', 'pending_payment', 'verified', 'rejected']) {
      const { service, prisma } = makeService();
      await service.listPendingVerifications('event-1', status);
      expect(prisma.registration.count.mock.calls[0][0].where).toEqual(
        expect.objectContaining({ status, attendeesCompletedAt: { not: null }, attendees: { some: {} } }),
      );
    }
  });

  it('searches the guest email too, without dropping the details-missing filter', async () => {
    const { service, prisma } = makeService();

    await service.listPendingVerifications('event-1', 'details_missing', 1, 50, undefined, undefined, 'buyer@');

    const where = prisma.registration.count.mock.calls[0][0].where;
    expect(where.OR).toEqual(
      expect.arrayContaining([{ guestEmail: { contains: 'buyer@', mode: 'insensitive' } }]),
    );
    expect(where).toEqual(expect.objectContaining({ eventId: 'event-1', ...DETAILS_MISSING_WHERE }));
  });
});

describe('isDetailsMissing (shared definition)', () => {
  const base = { status: 'proof_submitted', attendeesCompletedAt: null };

  it('waits 30 minutes after the latest proof before calling an order "details missing"', () => {
    expect(isDetailsMissing({ ...base, latestProofAt: new Date('2026-12-03T05:31:00.000Z') }, NOW)).toBe(false);
    expect(isDetailsMissing({ ...base, latestProofAt: new Date('2026-12-03T05:30:00.000Z') }, NOW)).toBe(true);
    expect(isDetailsMissing({ ...base, latestProofAt: new Date('2026-12-01T00:00:00.000Z') }, NOW)).toBe(true);
  });

  it('never flags orders without a proof, with saved details, or in another status', () => {
    const old = new Date('2026-12-01T00:00:00.000Z');
    expect(isDetailsMissing({ ...base, latestProofAt: null }, NOW)).toBe(false);
    expect(isDetailsMissing({ ...base, attendeesCompletedAt: old, latestProofAt: old }, NOW)).toBe(false);
    expect(isDetailsMissing({ ...base, status: 'pending_approval', latestProofAt: old }, NOW)).toBe(false);
    expect(isDetailsMissing({ ...base, status: 'pending_payment', latestProofAt: old }, NOW)).toBe(false);
  });
});
