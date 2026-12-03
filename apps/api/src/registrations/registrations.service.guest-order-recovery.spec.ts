/**
 * Guest order recovery (docs/specs/guest-order-recovery.md):
 *  - details-first (pilot): the email code is allowed before payment only on a flagged event with
 *    a live hold; confirming restarts the payment window and emails a payment link; the
 *    "transaction submitted" email waits for the proof
 *  - claim by verified email: a signed-in buyer gets unowned orders whose lead email is theirs
 *  - organizer ownership link: one-time, hashed at rest, email must match, single use
 *  - late payment: only after a hold EXPIRED (not a cancel or a sale end), inside the window
 */
import {
  BadRequestException,
  ConflictException,
  HttpException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import * as bcrypt from 'bcryptjs';
import { createHash } from 'crypto';
import { RegistrationsService } from './registrations.service';
import { FakeRedis, makeGuestHold } from './guest-hold.testing';
import {
  isDetailsFirstEvent,
  latePaymentWindowOpen,
  readLatePaymentFacts,
  type LatePaymentFacts,
} from './guest-order-recovery';

const REG = '3f2a1b9c-4d5e-4f60-8a7b-9c0d1e2f3a4b';
const TOKEN = 'valid-registration-scoped-token';
const HASH = createHash('sha256').update(TOKEN).digest('hex');
const EMAIL = 'buyer@example.com';
const NOW = new Date('2026-11-29T10:00:00.000Z');
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

/** FakeRedis plus the compare-and-delete and ttl the service uses. */
class TestRedis extends FakeRedis {
  async deleteIfEquals(key: string, expected: string): Promise<number> {
    if (this.store.get(key) !== expected) return 0;
    this.store.delete(key);
    return 1;
  }
  async ttl(key: string): Promise<number> {
    if (!this.store.has(key)) return -2;
    return this.ttls.get(key) ?? -1;
  }
}

function makeService(config: Record<string, unknown> = {}) {
  const guest = makeGuestHold({ 'guestHold.detailsFirstEventIds': 'event-pilot', ...config });
  const redis = new TestRedis();
  const prisma = {
    registration: {
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      findMany: jest.fn().mockResolvedValue([]),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    user: { findUnique: jest.fn() },
    auditLog: { findFirst: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
    $transaction: jest.fn(),
  };
  // The owner change and its audit run in one transaction; the fake runs it on the same mocks.
  prisma.$transaction.mockImplementation((callback: (tx: typeof prisma) => Promise<unknown>) => callback(prisma));
  const email = {
    sendOtpEmail: jest.fn().mockResolvedValue(true),
    sendGuestDetailsSavedEmail: jest.fn().mockResolvedValue(true),
    sendOwnershipLinkEmail: jest.fn().mockResolvedValue(true),
    sendRegistrationSubmittedEmail: jest.fn().mockResolvedValue(undefined),
  };
  const audit = { log: jest.fn().mockResolvedValue(undefined), logWith: jest.fn().mockResolvedValue(undefined) };
  const service = new RegistrationsService(
    prisma as never,
    email as never,
    audit as never,
    guest.config as never,
    {} as never,
    redis as never,
    undefined,
    guest.service,
    {} as never,
  );
  return { service, prisma, email, audit, redis, guest };
}

beforeEach(() => {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout'] });
  jest.setSystemTime(NOW);
});
afterEach(() => jest.useRealTimers());

// ── Pure rules ──────────────────────────────────────────────────────────────

describe('isDetailsFirstEvent', () => {
  it('is off when the setting is empty, and on only for listed ids or *', () => {
    expect(isDetailsFirstEvent('', 'event-1')).toBe(false);
    expect(isDetailsFirstEvent(undefined, 'event-1')).toBe(false);
    expect(isDetailsFirstEvent('event-1', null)).toBe(false);
    expect(isDetailsFirstEvent(' event-2 , event-1 ', 'event-1')).toBe(true);
    expect(isDetailsFirstEvent('event-2', 'event-1')).toBe(false);
    expect(isDetailsFirstEvent('*', 'anything')).toBe(true);
    // A prefix is not a match.
    expect(isDetailsFirstEvent('event-1', 'event-10')).toBe(false);
  });
});

describe('latePaymentWindowOpen', () => {
  const base: LatePaymentFacts = {
    status: 'cancelled',
    holdExpiresAt: new Date(NOW.getTime() - 2 * 3_600_000),
    cancelledByHoldExpiry: true,
    proofCount: 0,
    attendeeCount: 1,
    inclusionItemCount: 0,
  };
  it('opens for an expired hold with details, inside the window', () => {
    expect(latePaymentWindowOpen(base, 72, NOW)).toBe(true);
  });
  it('stays closed outside the window, for a non-expiry cancel, with a proof, without details or with add-ons', () => {
    expect(latePaymentWindowOpen({ ...base, holdExpiresAt: new Date(NOW.getTime() - 73 * 3_600_000) }, 72, NOW)).toBe(false);
    expect(latePaymentWindowOpen({ ...base, cancelledByHoldExpiry: false }, 72, NOW)).toBe(false);
    expect(latePaymentWindowOpen({ ...base, proofCount: 1 }, 72, NOW)).toBe(false);
    expect(latePaymentWindowOpen({ ...base, attendeeCount: 0 }, 72, NOW)).toBe(false);
    expect(latePaymentWindowOpen({ ...base, inclusionItemCount: 1 }, 72, NOW)).toBe(false);
    expect(latePaymentWindowOpen({ ...base, status: 'pending_payment' }, 72, NOW)).toBe(false);
    expect(latePaymentWindowOpen({ ...base, holdExpiresAt: null }, 72, NOW)).toBe(false);
  });
});

describe('readLatePaymentFacts', () => {
  function client(lastEnd: { action: string; metadata: unknown } | null) {
    return {
      registration: {
        findUnique: jest.fn().mockResolvedValue({
          status: 'cancelled',
          holdExpiresAt: NOW,
          _count: { proofs: 0, attendees: 2 },
          lineItems: [],
        }),
      },
      auditLog: { findFirst: jest.fn().mockResolvedValue(lastEnd) },
    };
  }
  it('treats only a hold-expiry reason as expiry (a sale end uses the same action but never reopens)', async () => {
    const expired = await readLatePaymentFacts(client({ action: 'REGISTRATION_AUTO_CANCELLED', metadata: { reason: 'Guest checkout hold expired' } }), REG);
    expect(expired?.cancelledByHoldExpiry).toBe(true);
    const saleEnded = await readLatePaymentFacts(client({ action: 'REGISTRATION_AUTO_CANCELLED', metadata: { reason: 'Sale period ended' } }), REG);
    expect(saleEnded?.cancelledByHoldExpiry).toBe(false);
    const buyerCancelled = await readLatePaymentFacts(client({ action: 'REGISTRATION_CANCELLED', metadata: { reason: 'Guest cancelled reservation' } }), REG);
    expect(buyerCancelled?.cancelledByHoldExpiry).toBe(false);
    const none = await readLatePaymentFacts(client(null), REG);
    expect(none?.cancelledByHoldExpiry).toBe(false);
    expect(none?.attendeeCount).toBe(2);
  });
});

// ── Details-first (pilot) ───────────────────────────────────────────────────

describe('requestGuestConfirmationCode: before payment only on a flagged event with a live hold', () => {
  function unpaid(prisma: ReturnType<typeof makeService>['prisma'], overrides: Record<string, unknown> = {}) {
    prisma.registration.findFirst.mockResolvedValue({ id: REG, guestAccessTokenHash: HASH });
    prisma.registration.findUnique.mockResolvedValue({
      status: 'pending_payment',
      total: 550,
      attendeesCompletedAt: null,
      eventId: 'event-pilot',
      holdExpiresAt: new Date(NOW.getTime() + 30 * 60_000),
      ...overrides,
    });
  }

  it('sends a code for an unpaid order on a details-first event', async () => {
    const { service, prisma, email } = makeService();
    unpaid(prisma);
    const result = await service.requestGuestConfirmationCode(REG, TOKEN, EMAIL);
    expect(result.message).toContain('confirmation code');
    expect(email.sendOtpEmail).toHaveBeenCalledWith(EMAIL, expect.stringMatching(/^\d{6}$/));
  });

  it('refuses an unpaid order on an event that is not in the pilot', async () => {
    const { service, prisma, email } = makeService();
    unpaid(prisma, { eventId: 'event-other' });
    await expect(service.requestGuestConfirmationCode(REG, TOKEN, EMAIL)).rejects.toBeInstanceOf(BadRequestException);
    expect(email.sendOtpEmail).not.toHaveBeenCalled();
  });

  it('refuses when the hold has already run out', async () => {
    const { service, prisma } = makeService();
    unpaid(prisma, { holdExpiresAt: new Date(NOW.getTime() - 1000) });
    await expect(service.requestGuestConfirmationCode(REG, TOKEN, EMAIL)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses everything when the pilot list is empty (today\'s behaviour)', async () => {
    const { service, prisma } = makeService({ 'guestHold.detailsFirstEventIds': '' });
    unpaid(prisma);
    await expect(service.requestGuestConfirmationCode(REG, TOKEN, EMAIL)).rejects.toBeInstanceOf(BadRequestException);
  });
});

describe('code emails before payment are capped per address, per event', () => {
  const OTHER_REG = '4a2b1c9d-5e4f-4061-9b7a-8c9d1e2f3a4b';
  function setup() {
    const ctx = makeService({ 'guestHold.detailsFirstEventIds': 'event-pilot,event-two' });
    ctx.prisma.registration.findFirst.mockResolvedValue({ id: REG, guestAccessTokenHash: HASH });
    let eventId = 'event-pilot';
    ctx.prisma.registration.findUnique.mockImplementation(async () => ({
      status: 'pending_payment',
      total: 550,
      attendeesCompletedAt: null,
      eventId,
      holdExpiresAt: new Date(NOW.getTime() + 30 * 60_000),
    }));
    const base = `guest-checkout-otp-recipient:event-pilot:${sha(EMAIL)}`;
    /** A fresh request: the per-order cooldown and hourly cap are not what is under test here. */
    const send = async (ip: string, id = REG) => {
      for (const key of [...ctx.redis.store.keys()]) {
        if (key.startsWith('guest-checkout-otp-cooldown:') || key.startsWith('guest-checkout-otp-sends:')) {
          ctx.redis.store.delete(key);
        }
      }
      return ctx.service.requestGuestConfirmationCode(id, TOKEN, EMAIL, ip);
    };
    return { ...ctx, base, send, useEvent: (next: string) => { eventId = next; } };
  }

  it('stops one connection at 6 a day, and still lets the real buyer on another connection get a code', async () => {
    const { send, redis, base, email } = setup();
    for (let i = 0; i < 6; i += 1) await send('203.0.113.9', OTHER_REG);
    for (let i = 0; i < 5; i += 1) {
      await expect(send('203.0.113.9', OTHER_REG)).rejects.toMatchObject({ status: 429 });
    }
    // The refused requests used none of the address's overall allowance.
    expect(redis.store.get(base)).toBe('6');
    await expect(send('198.51.100.7')).resolves.toBeDefined();
    expect(email.sendOtpEmail).toHaveBeenCalledTimes(7);
  });

  it('stops everyone at 18 a day for one address on one event, and does not carry to another event', async () => {
    const { send, useEvent } = setup();
    for (let i = 0; i < 18; i += 1) await send(`198.51.100.${Math.floor(i / 6)}`);
    await expect(send('198.51.100.200')).rejects.toMatchObject({ status: 429 });
    useEvent('event-two');
    await expect(send('198.51.100.200')).resolves.toBeDefined();
  });

  it('gives the allowance back when the send fails', async () => {
    const { send, redis, base, email } = setup();
    email.sendOtpEmail.mockResolvedValue(false);
    await expect(send('203.0.113.9')).rejects.toBeInstanceOf(BadRequestException);
    expect(redis.store.get(base)).toBe('0');
    expect(redis.store.get(`${base}:${sha('203.0.113.9')}`)).toBe('0');
    expect(redis.store.get(`guest-checkout-otp-sends:${REG}`)).toBe('0');
  });

  it('uses none of the allowance when the request is refused by the cooldown', async () => {
    const { service, redis, base, send } = setup();
    await send('203.0.113.9');
    await expect(
      service.requestGuestConfirmationCode(REG, TOKEN, EMAIL, '203.0.113.9'),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(redis.store.get(base)).toBe('1');
  });

  it('does not count codes asked for after payment', async () => {
    const { service, prisma, redis, base } = setup();
    prisma.registration.findUnique.mockImplementation(async () => ({
      status: 'proof_submitted', total: 550, attendeesCompletedAt: null, eventId: 'event-pilot', holdExpiresAt: null,
    }));
    await service.requestGuestConfirmationCode(REG, TOKEN, EMAIL, '203.0.113.9');
    expect(redis.store.get(base)).toBeUndefined();
  });
});

describe('confirmGuestCheckout before payment (details-first)', () => {
  const CODE = '123456';
  let codeHash: string;
  beforeAll(async () => {
    codeHash = await bcrypt.hash(CODE, 4);
  });

  function setup(before: Record<string, unknown>) {
    const ctx = makeService();
    ctx.prisma.registration.findFirst.mockResolvedValue({ id: REG, guestAccessTokenHash: HASH });
    ctx.prisma.registration.findUnique
      // 1. readiness check at the start of confirm
      .mockResolvedValueOnce({ status: 'pending_payment', eventId: 'event-pilot', ...before })
      // 2. the attendee-email duplicate check
      .mockResolvedValueOnce({ eventId: 'event-pilot' })
      // 3. the follow-up after the save (hold + payment link)
      .mockResolvedValueOnce({
        holdExpiresAt: new Date(NOW.getTime() + 10 * 60_000),
        referenceNumber: 'AXN-2026-PILOT',
        event: { slug: 'sample-event', title: 'Sample Event' },
      });
    ctx.redis.store.set(`guest-checkout-otp:${REG}`, JSON.stringify({ codeHash, emailHash: sha(EMAIL) }));
    ctx.redis.ttls.set(`guest-checkout-otp:${REG}`, 240);
    const save = jest
      .spyOn(service(ctx), 'updateAttendeesForRegistration')
      .mockResolvedValue({ message: 'Attendees updated', registrationId: REG, referenceNumber: 'AXN-2026-PILOT', status: 'pending_payment' });
    return { ...ctx, save };
  }
  const service = (ctx: { service: RegistrationsService }) =>
    ctx.service as unknown as { updateAttendeesForRegistration: (...args: unknown[]) => Promise<unknown> };
  const dto = { email: EMAIL, otp: CODE, attendees: [{ email: EMAIL, firstName: 'Pat', lastName: 'Lee' }] } as never;

  it('saves the details, restarts the 60-minute payment window and emails a payment link', async () => {
    const ctx = setup({ holdExpiresAt: new Date(NOW.getTime() + 10 * 60_000) });
    const result = (await ctx.service.confirmGuestCheckout(REG, TOKEN, dto)) as { status: string; holdExpiresAt: string };

    expect(ctx.save).toHaveBeenCalledTimes(1);
    expect(result.status).toBe('pending_payment');
    const newDeadline = new Date(NOW.getTime() + 60 * 60_000);
    expect(result.holdExpiresAt).toBe(newDeadline.toISOString());
    expect(ctx.prisma.registration.updateMany).toHaveBeenCalledWith({
      where: { id: REG, userId: null, status: 'pending_payment', holdExpiresAt: { gt: NOW } },
      data: { holdExpiresAt: newDeadline },
    });
    expect(ctx.email.sendGuestDetailsSavedEmail).toHaveBeenCalledWith(
      EMAIL,
      expect.objectContaining({
        referenceNumber: 'AXN-2026-PILOT',
        holdExpiresAt: newDeadline,
        resumeUrl: expect.stringMatching(/^https:\/\/axontickets\.online\/events\/sample-event\/register\/resume#t=v1\./),
      }),
    );
    // The resume link works, i.e. it is a valid signed token for this order.
    const url = (ctx.email.sendGuestDetailsSavedEmail.mock.calls[0][1] as { resumeUrl: string }).resumeUrl;
    const verified = ctx.guest.service.verifyResumeToken(url.split('#t=')[1]);
    expect(verified?.registrationId).toBe(REG);
    // The link outlives the hold by the 72-hour window, so a late payer can still open it.
    expect(verified?.expiresAt).toEqual(new Date(newDeadline.getTime() + 72 * 3_600_000));
  });

  it('refuses before touching the code when the hold has run out', async () => {
    const ctx = setup({ holdExpiresAt: new Date(NOW.getTime() - 1000) });
    await expect(ctx.service.confirmGuestCheckout(REG, TOKEN, dto)).rejects.toThrow('no longer on hold');
    expect(ctx.save).not.toHaveBeenCalled();
    // The code is still there for nothing: it was never read or counted.
    expect(ctx.redis.store.has(`guest-checkout-otp:${REG}`)).toBe(true);
    expect(ctx.redis.store.has(`guest-checkout-otp-attempts:${REG}`)).toBe(false);
  });

  it('never fails the request when the payment-link email cannot be sent (details are saved)', async () => {
    const ctx = setup({ holdExpiresAt: new Date(NOW.getTime() + 10 * 60_000) });
    ctx.email.sendGuestDetailsSavedEmail.mockRejectedValueOnce(new Error('smtp down'));
    await expect(ctx.service.confirmGuestCheckout(REG, TOKEN, dto)).resolves.toMatchObject({ status: 'pending_payment' });
  });
});

// ── Claim by verified email ─────────────────────────────────────────────────

describe('claimGuestOrdersByEmail', () => {
  it('claims nothing for an unverified account', async () => {
    const { service, prisma } = makeService();
    prisma.user.findUnique.mockResolvedValue({ email: EMAIL, isVerified: false });
    await expect(service.claimGuestOrdersByEmail('user-1')).resolves.toEqual({ claimed: [] });
    expect(prisma.registration.findMany).not.toHaveBeenCalled();
  });

  const lead = (email: string) => [{ email }];
  const proven = (...ids: string[]) => ids.map((registrationId) => ({ registrationId }));

  it('attaches unowned orders whose lead email is the account email, conditionally, and audits each', async () => {
    const { service, prisma, audit } = makeService();
    prisma.user.findUnique.mockResolvedValue({ email: 'Buyer@Example.com ', isVerified: true });
    prisma.registration.findMany.mockResolvedValue([
      { id: 'reg-a', referenceNumber: 'AX-A', status: 'rejected', attendees: lead(EMAIL) },
      { id: 'reg-b', referenceNumber: 'AX-B', status: 'proof_submitted', attendees: lead(EMAIL) },
    ]);
    prisma.auditLog.findMany.mockResolvedValue(proven('reg-a', 'reg-b'));
    prisma.registration.updateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 }); // reg-b was claimed by someone else a moment ago

    const result = await service.claimGuestOrdersByEmail('user-1');

    expect(result.claimed).toEqual([{ id: 'reg-a', referenceNumber: 'AX-A' }]);
    const query = prisma.registration.findMany.mock.calls[0][0];
    expect(query.where.userId).toBeNull();
    // Exact match only: never ILIKE, where "_" and "%" are wildcards.
    expect(query.where.attendees).toEqual({ some: { isLead: true, email: { equals: 'buyer@example.com' } } });
    expect(JSON.stringify(query.where)).not.toContain('insensitive');
    expect(prisma.auditLog.findMany.mock.calls[0][0].where).toEqual({
      registrationId: { in: ['reg-a', 'reg-b'] },
      action: 'GUEST_REGISTRATION_CONFIRMED',
    });
    expect(prisma.registration.updateMany.mock.calls[0][0]).toEqual({
      where: { id: 'reg-a', userId: null },
      data: expect.objectContaining({ userId: 'user-1', guestAccessTokenHash: null, accountConsent: true }),
    });
    expect(audit.logWith).toHaveBeenCalledTimes(1);
    expect(audit.logWith).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'REGISTRATION_CLAIMED_BY_EMAIL', registrationId: 'reg-a', performedById: 'user-1' }),
    );
    // Never auto-claims an unpaid hold (a guest tab may still be mid-checkout).
    expect(query.where.status.in).not.toContain('pending_payment');
  });

  it('claims a released order only while a late payment is still possible', async () => {
    const { service, prisma } = makeService();
    prisma.user.findUnique.mockResolvedValue({ email: EMAIL, isVerified: true });
    prisma.registration.findMany.mockResolvedValue([
      { id: 'reg-late', referenceNumber: 'AX-L', status: 'cancelled', attendees: lead(EMAIL) },
      { id: 'reg-gone', referenceNumber: 'AX-G', status: 'cancelled', attendees: lead(EMAIL) },
    ]);
    prisma.auditLog.findMany.mockResolvedValue(proven('reg-late', 'reg-gone'));
    prisma.registration.findUnique.mockImplementation(async ({ where }: { where: { id: string } }) => ({
      status: 'cancelled',
      holdExpiresAt: where.id === 'reg-late' ? new Date(NOW.getTime() - 3_600_000) : new Date(NOW.getTime() - 100 * 3_600_000),
      _count: { proofs: 0, attendees: 1 },
      lineItems: [],
    }));
    prisma.auditLog.findFirst.mockResolvedValue({ action: 'REGISTRATION_AUTO_CANCELLED', metadata: { reason: 'Guest checkout hold expired' } });

    const result = await service.claimGuestOrdersByEmail('user-1');
    expect(result.claimed).toEqual([{ id: 'reg-late', referenceNumber: 'AX-L' }]);
  });

  it('skips an order when the account already has another active registration for that event', async () => {
    const { service, prisma } = makeService();
    prisma.user.findUnique.mockResolvedValue({ email: EMAIL, isVerified: true });
    prisma.registration.findMany.mockResolvedValue([
      { id: 'reg-a', eventId: 'event-1', referenceNumber: 'AX-A', status: 'rejected', attendees: lead(EMAIL) },
    ]);
    prisma.auditLog.findMany.mockResolvedValue(proven('reg-a'));
    prisma.registration.findFirst.mockResolvedValue({ id: 'member-order' });
    await expect(service.claimGuestOrdersByEmail('user-1')).resolves.toEqual({ claimed: [] });
    expect(prisma.registration.updateMany).not.toHaveBeenCalled();
  });

  it('never claims a look-alike address (security review: "_" must not act as a wildcard)', async () => {
    const { service, prisma } = makeService();
    prisma.user.findUnique.mockResolvedValue({ email: 'maria_santos@example.com', isVerified: true });
    // Even if the database returned a near match, the exact check in code refuses it.
    prisma.registration.findMany.mockResolvedValue([
      { id: 'reg-victim', referenceNumber: 'AX-V', status: 'verified', attendees: lead('maria.santos@example.com') },
    ]);
    prisma.auditLog.findMany.mockResolvedValue(proven('reg-victim'));
    await expect(service.claimGuestOrdersByEmail('attacker')).resolves.toEqual({ claimed: [] });
    expect(prisma.registration.updateMany).not.toHaveBeenCalled();
  });

  it('never claims an order whose lead email was not proven with the guest code (walk-in, legacy path)', async () => {
    const { service, prisma } = makeService();
    prisma.user.findUnique.mockResolvedValue({ email: EMAIL, isVerified: true });
    prisma.registration.findMany.mockResolvedValue([
      { id: 'reg-onsite', referenceNumber: 'AX-O', status: 'verified', attendees: lead(EMAIL) },
      { id: 'reg-code', referenceNumber: 'AX-C', status: 'pending_approval', attendees: lead(EMAIL) },
    ]);
    prisma.auditLog.findMany.mockResolvedValue(proven('reg-code'));
    const result = await service.claimGuestOrdersByEmail('user-1');
    expect(result.claimed).toEqual([{ id: 'reg-code', referenceNumber: 'AX-C' }]);
    expect(prisma.registration.updateMany).toHaveBeenCalledTimes(1);
  });
});

// ── Organizer ownership link ────────────────────────────────────────────────

describe('sendOwnershipLink', () => {
  function guestOrder(prisma: ReturnType<typeof makeService>['prisma'], overrides: Record<string, unknown> = {}) {
    prisma.registration.findUnique.mockResolvedValue({
      id: REG,
      userId: null,
      status: 'proof_submitted',
      referenceNumber: 'AXN-2026-LINK1',
      event: { title: 'Sample Event' },
      ...overrides,
    });
  }

  it('stores only a hash of the token, emails the link and audits without the address', async () => {
    const { service, prisma, email, redis, audit } = makeService();
    guestOrder(prisma);

    const result = await service.sendOwnershipLink(REG, 'organizer-1', ' Buyer@Example.com ');

    expect(result).toEqual({ message: 'Link sent', expiresInHours: 72 });
    const claimUrl = (email.sendOwnershipLinkEmail.mock.calls[0][1] as { claimUrl: string }).claimUrl;
    expect(email.sendOwnershipLinkEmail.mock.calls[0][0]).toBe(EMAIL);
    expect(claimUrl).toMatch(/^https:\/\/axontickets\.online\/claim-order#t=[A-Za-z0-9_-]{43}$/);
    const token = claimUrl.split('#t=')[1];
    const stored = redis.store.get(`ownership-link:${sha(token)}`);
    expect(JSON.parse(stored!)).toEqual({ registrationId: REG, email: EMAIL, issuedBy: 'organizer-1' });
    expect(redis.ttls.get(`ownership-link:${sha(token)}`)).toBe(72 * 3600);
    // The raw token is never stored.
    expect([...redis.store.values()].join(' ')).not.toContain(token);
    expect(JSON.stringify(audit.log.mock.calls)).not.toContain(EMAIL);
    expect(audit.log).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'REGISTRATION_OWNERSHIP_LINK_SENT', metadata: { recipientDomain: 'example.com' } }),
    );
  });

  it('sends only to the email on the order unless a platform admin sends it elsewhere', async () => {
    const organizer = makeService();
    guestOrder(organizer.prisma, { attendees: [{ email: 'lead@example.com' }] });
    await expect(organizer.service.sendOwnershipLink(REG, 'organizer-1', 'someone-else@example.com')).rejects.toThrow(
      "This order's email is different",
    );
    expect(organizer.email.sendOwnershipLinkEmail).not.toHaveBeenCalled();
    await expect(organizer.service.sendOwnershipLink(REG, 'organizer-1', 'Lead@Example.com')).resolves.toMatchObject({
      message: 'Link sent',
    });

    const admin = makeService();
    guestOrder(admin.prisma, { attendees: [{ email: 'lead@example.com' }] });
    await expect(admin.service.sendOwnershipLink(REG, 'admin-1', 'corrected@example.com', true)).resolves.toMatchObject({
      message: 'Link sent',
    });
  });

  it('replaces an earlier link for the same order', async () => {
    const { service, prisma, email, redis } = makeService();
    guestOrder(prisma);
    await service.sendOwnershipLink(REG, 'organizer-1', EMAIL);
    const first = (email.sendOwnershipLinkEmail.mock.calls[0][1] as { claimUrl: string }).claimUrl.split('#t=')[1];
    await service.sendOwnershipLink(REG, 'organizer-1', EMAIL);
    expect(redis.store.has(`ownership-link:${sha(first)}`)).toBe(false);
  });

  it('refuses an order that already has an owner or has ended', async () => {
    const owned = makeService();
    guestOrder(owned.prisma, { userId: 'someone' });
    await expect(owned.service.sendOwnershipLink(REG, 'organizer-1', EMAIL)).rejects.toBeInstanceOf(BadRequestException);

    const ended = makeService();
    guestOrder(ended.prisma, { status: 'cancelled' });
    ended.prisma.registration.findUnique
      .mockResolvedValueOnce({ id: REG, userId: null, status: 'cancelled', referenceNumber: 'X', event: { title: 'E' } })
      .mockResolvedValueOnce({ status: 'cancelled', holdExpiresAt: null, _count: { proofs: 0, attendees: 0 }, lineItems: [] });
    await expect(ended.service.sendOwnershipLink(REG, 'organizer-1', EMAIL)).rejects.toBeInstanceOf(BadRequestException);
  });

  it("refuses, before sending or counting, an email whose account already has an order for this event", async () => {
    const { service, prisma, email, redis } = makeService();
    guestOrder(prisma, { eventId: 'event-1' });
    prisma.user.findUnique.mockResolvedValue({ id: 'user-9' });
    prisma.registration.findFirst.mockResolvedValue({ id: 'other-order' });

    await expect(service.sendOwnershipLink(REG, 'organizer-1', ' Buyer@Example.com ')).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({
        code: 'OWNERSHIP_LINK_ACCOUNT_HAS_ORDER',
        message: expect.stringContaining('different email address'),
      }),
    });
    expect(prisma.user.findUnique).toHaveBeenCalledWith({ where: { email: EMAIL }, select: { id: true } });
    expect(prisma.registration.findFirst).toHaveBeenCalledWith({
      where: {
        id: { not: REG },
        userId: 'user-9',
        eventId: 'event-1',
        status: { in: ['pending_payment', 'proof_submitted', 'pending_approval', 'verified'] },
      },
      select: { id: true },
    });
    expect(email.sendOwnershipLinkEmail).not.toHaveBeenCalled();
    expect(redis.store.has(`ownership-link-sends:${REG}`)).toBe(false);
    expect([...redis.store.keys()].filter((key) => key.startsWith('ownership-link'))).toEqual([]);
  });

  it('sends when no account has this email yet (the claim checks again once one exists)', async () => {
    const { service, prisma, email } = makeService();
    guestOrder(prisma, { eventId: 'event-1' });
    prisma.user.findUnique.mockResolvedValue(null);
    await expect(service.sendOwnershipLink(REG, 'organizer-1', EMAIL)).resolves.toMatchObject({ message: 'Link sent' });
    expect(prisma.registration.findFirst).not.toHaveBeenCalled();
    expect(email.sendOwnershipLinkEmail).toHaveBeenCalledTimes(1);
  });

  it('sends to an existing account that has no other active order for the event', async () => {
    const { service, prisma, email } = makeService();
    guestOrder(prisma, { eventId: 'event-1' });
    prisma.user.findUnique.mockResolvedValue({ id: 'user-9' });
    prisma.registration.findFirst.mockResolvedValue(null);
    await expect(service.sendOwnershipLink(REG, 'organizer-1', EMAIL)).resolves.toMatchObject({ message: 'Link sent' });
    expect(email.sendOwnershipLinkEmail).toHaveBeenCalledTimes(1);
  });

  it('limits links per order per day', async () => {
    const { service, prisma } = makeService();
    guestOrder(prisma);
    for (let i = 0; i < 5; i += 1) await service.sendOwnershipLink(REG, 'organizer-1', EMAIL);
    await expect(service.sendOwnershipLink(REG, 'organizer-1', EMAIL)).rejects.toBeInstanceOf(HttpException);
  });

  it('leaves no usable link behind when the email could not be sent', async () => {
    const { service, prisma, email, redis } = makeService();
    guestOrder(prisma);
    email.sendOwnershipLinkEmail.mockResolvedValueOnce(false);
    await expect(service.sendOwnershipLink(REG, 'organizer-1', EMAIL)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect([...redis.store.keys()].filter((key) => key.startsWith('ownership-link:'))).toEqual([]);
    expect(redis.store.get(`ownership-link-sends:${REG}`)).toBe('0');
  });
});

describe('claimByOwnershipLink', () => {
  async function linked() {
    const ctx = makeService();
    ctx.prisma.registration.findUnique.mockResolvedValueOnce({
      id: REG,
      userId: null,
      status: 'proof_submitted',
      referenceNumber: 'AXN-2026-LINK1',
      event: { title: 'Sample Event' },
    });
    await ctx.service.sendOwnershipLink(REG, 'organizer-1', EMAIL);
    const token = (ctx.email.sendOwnershipLinkEmail.mock.calls[0][1] as { claimUrl: string }).claimUrl.split('#t=')[1];
    ctx.audit.log.mockClear();
    return { ...ctx, token };
  }

  it('attaches the order when the signed-in email matches, once', async () => {
    const ctx = await linked();
    ctx.prisma.user.findUnique.mockResolvedValue({ email: 'BUYER@example.com', isVerified: true });
    ctx.prisma.registration.findUnique.mockResolvedValue({
      id: REG,
      userId: null,
      referenceNumber: 'AXN-2026-LINK1',
      event: { slug: 'sample-event' },
    });

    const result = await ctx.service.claimByOwnershipLink(ctx.token, 'user-1');

    expect(result).toEqual({ registrationId: REG, referenceNumber: 'AXN-2026-LINK1', eventSlug: 'sample-event' });
    expect(ctx.prisma.registration.updateMany).toHaveBeenCalledWith({
      where: { id: REG, userId: null },
      data: expect.objectContaining({ userId: 'user-1', guestAccessTokenHash: null }),
    });
    expect(ctx.audit.logWith).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ action: 'REGISTRATION_OWNERSHIP_LINK_CLAIMED' }));
    // Single use.
    await expect(ctx.service.claimByOwnershipLink(ctx.token, 'user-1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('refuses a different email without using up the link', async () => {
    const ctx = await linked();
    ctx.prisma.user.findUnique.mockResolvedValue({ email: 'someone-else@example.com', isVerified: true });
    await expect(ctx.service.claimByOwnershipLink(ctx.token, 'user-2')).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'OWNERSHIP_LINK_EMAIL_MISMATCH' }),
    });
    expect(ctx.prisma.registration.updateMany).not.toHaveBeenCalled();
    expect(ctx.redis.store.has(`ownership-link:${sha(ctx.token)}`)).toBe(true);
  });

  it('refuses an unverified account without using up the link', async () => {
    const ctx = await linked();
    ctx.prisma.user.findUnique.mockResolvedValue({ email: EMAIL, isVerified: false });
    await expect(ctx.service.claimByOwnershipLink(ctx.token, 'user-x')).rejects.toBeInstanceOf(NotFoundException);
    expect(ctx.redis.store.has(`ownership-link:${sha(ctx.token)}`)).toBe(true);
  });

  it('answers 404 for a malformed, unknown or expired token', async () => {
    const { service } = makeService();
    await expect(service.claimByOwnershipLink('short', 'user-1')).rejects.toBeInstanceOf(NotFoundException);
    await expect(service.claimByOwnershipLink('A'.repeat(43), 'user-1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('refuses an order that another account already owns', async () => {
    const ctx = await linked();
    ctx.prisma.user.findUnique.mockResolvedValue({ email: EMAIL, isVerified: true });
    ctx.prisma.registration.findUnique.mockResolvedValue({
      id: REG,
      userId: 'someone-else',
      referenceNumber: 'AXN-2026-LINK1',
      event: { slug: 'sample-event' },
    });
    await expect(ctx.service.claimByOwnershipLink(ctx.token, 'user-1')).rejects.toBeInstanceOf(ConflictException);
    await expect(ctx.service.claimByOwnershipLink(ctx.token, 'user-1')).rejects.toMatchObject({
      response: expect.objectContaining({ code: 'OWNERSHIP_LINK_ORDER_TAKEN' }),
    });
  });

  it('refuses an account that already has an order for the event, with a code, without using up the link', async () => {
    const ctx = await linked();
    ctx.prisma.user.findUnique.mockResolvedValue({ email: EMAIL, isVerified: true });
    ctx.prisma.registration.findUnique.mockResolvedValue({
      id: REG,
      userId: null,
      eventId: 'event-1',
      referenceNumber: 'AXN-2026-LINK1',
      event: { slug: 'sample-event' },
    });
    ctx.prisma.registration.findFirst.mockResolvedValue({ id: 'first-order' });

    await expect(ctx.service.claimByOwnershipLink(ctx.token, 'user-1')).rejects.toMatchObject({
      status: 409,
      response: expect.objectContaining({
        code: 'OWNERSHIP_LINK_ACCOUNT_HAS_ORDER',
        message: expect.stringContaining('different email address'),
      }),
    });
    expect(ctx.prisma.registration.updateMany).not.toHaveBeenCalled();
    expect(ctx.redis.store.has(`ownership-link:${sha(ctx.token)}`)).toBe(true);
  });
});

// ── Resume link after the hold ended ────────────────────────────────────────

describe('resumeGuest after the hold ran out', () => {
  function released(ctx: ReturnType<typeof makeService>, reason: string, hoursAgo: number) {
    ctx.prisma.registration.findFirst.mockResolvedValue({
      id: REG,
      status: 'cancelled',
      guestAccessTokenHash: HASH,
      holdExpiresAt: new Date(NOW.getTime() - hoursAgo * 3_600_000),
      event: { slug: 'sample-event' },
    });
    ctx.prisma.registration.findUnique.mockResolvedValue({
      status: 'cancelled',
      holdExpiresAt: new Date(NOW.getTime() - hoursAgo * 3_600_000),
      _count: { proofs: 0, attendees: 1 },
      lineItems: [],
    });
    ctx.prisma.auditLog.findFirst.mockResolvedValue({ action: 'REGISTRATION_AUTO_CANCELLED', metadata: { reason } });
  }
  // Signed the way the details-saved email signs it: hold deadline + the 72-hour window.
  const tokenFor = (ctx: ReturnType<typeof makeService>, hoursAgo = 2) =>
    ctx.guest.service.signResumeToken(REG, new Date(NOW.getTime() - hoursAgo * 3_600_000 + 72 * 3_600_000));

  it('opens a released order inside the late-payment window (the page then offers the upload)', async () => {
    const ctx = makeService();
    released(ctx, 'Guest checkout hold expired', 2);
    const result = await ctx.service.resumeGuest(tokenFor(ctx), '203.0.113.7');
    expect(result.registrationId).toBe(REG);
    expect(ctx.prisma.registration.updateMany.mock.calls[0][0].where.status).toBe('cancelled');
  });

  it('does not open a buyer-cancelled order or one past the window', async () => {
    const cancelled = makeService();
    released(cancelled, 'Guest cancelled reservation', 2);
    cancelled.prisma.auditLog.findFirst.mockResolvedValue({ action: 'REGISTRATION_CANCELLED', metadata: {} });
    await expect(cancelled.service.resumeGuest(tokenFor(cancelled), '203.0.113.7')).rejects.toBeInstanceOf(NotFoundException);

    const old = makeService();
    released(old, 'Guest checkout hold expired', 80);
    // Its own link has run out by then too; with a still-valid signature the server also says no.
    await expect(old.service.resumeGuest(tokenFor(old, 80), '203.0.113.7')).rejects.toBeInstanceOf(NotFoundException);
    await expect(old.service.resumeGuest(tokenFor(old, 2), '203.0.113.7')).rejects.toBeInstanceOf(NotFoundException);
  });
});

// ── Details saved while the cleanup releases the hold ───────────────────────

describe('details-first save racing the hold cleanup', () => {
  it('saves nothing onto a released order: the conditional write fails and the save is refused', async () => {
    const { service, prisma } = makeService();
    prisma.registration.findFirst.mockResolvedValue({
      id: REG,
      userId: null,
      status: 'pending_payment', // read just before the cleanup ran
      holdExpiresAt: new Date(NOW.getTime() + 60_000),
      attendeeCount: 1,
      attendees: [],
      attendeesCompletedAt: null,
      total: 550,
      referenceNumber: 'AXN-2026-PILOT',
      event: { id: 'event-pilot', title: 'Sample Event', slug: 'sample', eventType: 'standard', runningConfig: null, startsAt: new Date('2027-02-06T11:00:00.000Z') },
    });
    const tx = {
      attendee: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
      registration: { updateMany: jest.fn().mockResolvedValue({ count: 0 }), update: jest.fn() },
    };
    prisma.$transaction.mockImplementation((callback: (client: typeof tx) => Promise<unknown>) => callback(tx));
    const save = (service as unknown as {
      updateAttendeesForRegistration: (...args: unknown[]) => Promise<unknown>;
    }).updateAttendeesForRegistration.bind(service);

    await expect(
      save(REG, null, { attendees: [{ email: EMAIL, firstName: 'Pat', lastName: 'Lee' }] }),
    ).rejects.toThrow('no longer on hold');
    expect(tx.registration.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ status: 'pending_payment', holdExpiresAt: { gt: NOW } }) }),
    );
    expect(tx.registration.update).not.toHaveBeenCalled();
  });

  it('keeps the old behaviour for an unpaid order that has no hold deadline (legacy guest path)', async () => {
    const { service, prisma } = makeService();
    prisma.registration.findFirst.mockResolvedValue({
      id: REG,
      userId: null,
      status: 'pending_payment',
      holdExpiresAt: null,
      attendeeCount: 1,
      attendees: [],
      attendeesCompletedAt: null,
      total: 550,
      referenceNumber: 'AXN-2026-OLD',
      event: { id: 'event-other', title: 'Sample Event', slug: 'sample', eventType: 'standard', runningConfig: null, startsAt: new Date('2027-02-06T11:00:00.000Z') },
    });
    const tx = {
      attendee: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
      registration: { updateMany: jest.fn(), update: jest.fn().mockRejectedValue(new Error('stop after the write')) },
    };
    prisma.$transaction.mockImplementation((callback: (client: typeof tx) => Promise<unknown>) => callback(tx));
    const save = (service as unknown as {
      updateAttendeesForRegistration: (...args: unknown[]) => Promise<unknown>;
    }).updateAttendeesForRegistration.bind(service);

    await expect(
      save(REG, null, { attendees: [{ email: EMAIL, firstName: 'Pat', lastName: 'Lee' }] }),
    ).rejects.toThrow('stop after the write');
    expect(tx.registration.update).toHaveBeenCalled();
    expect(tx.registration.updateMany).not.toHaveBeenCalled();
  });
});
