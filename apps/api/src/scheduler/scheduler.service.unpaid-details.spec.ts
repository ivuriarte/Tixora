/**
 * Guest order recovery retention rule: unpaid guest details are anonymised once the hold has been
 * over for GUEST_UNPAID_RETENTION_HOURS (72 by default), re-checked under the transaction so a
 * late proof that just reopened the order is never touched.
 */
import { SchedulerService } from './scheduler.service';

const NOW = new Date('2026-11-29T10:00:00.000Z');

function build(current: { status: string; userId: string | null; proofs: number }, retentionHours = 72) {
  const due = [{ id: 'reg-1', attendees: [{ id: 'att-11111111-aaaa' }, { id: 'att-22222222-bbbb' }] }];
  const tx = {
    $queryRaw: jest.fn().mockResolvedValue([]),
    registration: {
      findUnique: jest.fn().mockResolvedValue({ status: current.status, userId: current.userId, _count: { proofs: current.proofs } }),
      update: jest.fn().mockResolvedValue({}),
    },
    attendee: { update: jest.fn().mockResolvedValue({}) },
    guestRegistrationEmailClaim: { deleteMany: jest.fn().mockResolvedValue({ count: 2 }) },
  };
  const prisma = {
    registration: { findMany: jest.fn().mockResolvedValue(due) },
    $transaction: jest.fn((callback: (client: typeof tx) => Promise<unknown>) => callback(tx)),
  };
  const audit = { logWith: jest.fn().mockResolvedValue(undefined) };
  const service = new SchedulerService(
    prisma as never,
    {} as never,
    audit as never,
    { get: jest.fn() } as never,
    {} as never,
    undefined,
    { unpaidRetentionHours: retentionHours } as never,
    {} as never,
  );
  return { service, prisma, tx, audit };
}

describe('purgeUnpaidGuestDetails', () => {
  it('selects only unowned, cancelled, unpaid orders whose hold ended before the window', async () => {
    const { service, prisma } = build({ status: 'cancelled', userId: null, proofs: 0 });
    await service.purgeUnpaidGuestDetails(NOW, NOW.getTime());
    expect(prisma.registration.findMany.mock.calls[0][0].where).toEqual({
      userId: null,
      status: 'cancelled',
      holdExpiresAt: { lt: new Date(NOW.getTime() - 72 * 3_600_000) },
      proofs: { none: {} },
      attendees: { some: { email: { not: null } } },
    });
  });

  it('anonymises every attendee, drops the email claims and tokens, and audits the count only', async () => {
    const { service, tx, audit } = build({ status: 'cancelled', userId: null, proofs: 0 });
    await expect(service.purgeUnpaidGuestDetails(NOW, Date.now())).resolves.toBe(1);
    // The row is locked before the re-check, so a late proof upload either wins or waits.
    expect(tx.$queryRaw).toHaveBeenCalledTimes(1);
    expect(tx.attendee.update).toHaveBeenCalledTimes(2);
    expect(tx.attendee.update.mock.calls[0][0].data).toEqual(
      expect.objectContaining({ firstName: 'Deleted', email: null, phone: null, birthday: null, city: null }),
    );
    expect(tx.guestRegistrationEmailClaim.deleteMany).toHaveBeenCalledWith({ where: { registrationId: 'reg-1' } });
    expect(tx.registration.update).toHaveBeenCalledWith({
      where: { id: 'reg-1' },
      data: { guestEmail: null, guestResumeEmail: null, guestAccessTokenHash: null, notes: null },
    });
    expect(audit.logWith).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ action: 'UNPAID_GUEST_DETAILS_DELETED', metadata: { retentionHours: 72, attendeesAnonymized: 2 } }),
    );
  });

  it('leaves an order alone when a late proof reopened it or it was claimed meanwhile', async () => {
    for (const current of [
      { status: 'pending_approval', userId: null, proofs: 1 },
      { status: 'cancelled', userId: 'user-1', proofs: 0 },
      { status: 'cancelled', userId: null, proofs: 1 },
    ]) {
      const { service, tx } = build(current);
      await expect(service.purgeUnpaidGuestDetails(NOW, Date.now())).resolves.toBe(0);
      expect(tx.attendee.update).not.toHaveBeenCalled();
    }
  });
});
