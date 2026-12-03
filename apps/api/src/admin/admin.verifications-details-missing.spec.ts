import { NotFoundException } from '@nestjs/common';
import { AdminController } from './admin.controller';
import { AdminService } from './admin.service';

const organizer = { sub: 'organizer-user', email: 'organizer@example.com', isAdmin: false } as any;
const superAdmin = { sub: 'platform-admin', email: 'admin@example.com', isAdmin: true } as any;

// Spec: docs/specs/in-app-lost-order.md (change 3).
describe('Verification queue route: paid orders with missing details', () => {
  function makeController(assertEventAccess = jest.fn().mockResolvedValue(undefined)) {
    const adminService = { assertEventAccess };
    const registrationsService = {
      listPendingVerifications: jest.fn().mockResolvedValue({ data: [], meta: { total: 0 } }),
    };
    const controller = new AdminController(adminService as any, registrationsService as any, {} as any, {} as any);
    return { controller, adminService, registrationsService };
  }

  it('checks event access before an organizer sees details-missing orders', async () => {
    const { controller, adminService, registrationsService } = makeController();

    await controller.listVerifications(organizer, 'event-1', 'details_missing');

    expect(adminService.assertEventAccess).toHaveBeenCalledWith('event-1', organizer);
    expect(registrationsService.listPendingVerifications).toHaveBeenCalledWith(
      'event-1',
      'details_missing',
      1,
      50,
      undefined,
      undefined,
      undefined,
    );
  });

  it('refuses an organizer asking for another organizer\'s event', async () => {
    const { controller, registrationsService } = makeController(
      jest.fn().mockRejectedValue(new NotFoundException('Event not found')),
    );

    await expect(controller.listVerifications(organizer, 'foreign-event', 'details_missing')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(registrationsService.listPendingVerifications).not.toHaveBeenCalled();
  });

  it('requires an event for organizers', async () => {
    const { controller, registrationsService } = makeController();

    await expect(controller.listVerifications(organizer, undefined, 'details_missing')).rejects.toThrow(
      'eventId is required',
    );
    expect(registrationsService.listPendingVerifications).not.toHaveBeenCalled();
  });

  it('falls back to page 1 and 50 rows for page/limit values that are not positive numbers', async () => {
    const { controller, registrationsService } = makeController();

    await controller.listVerifications(superAdmin, undefined, 'details_missing', 'abc', '-5');
    await controller.listVerifications(superAdmin, undefined, 'details_missing', '2', '500');

    expect(registrationsService.listPendingVerifications.mock.calls[0].slice(2, 4)).toEqual([1, 50]);
    expect(registrationsService.listPendingVerifications.mock.calls[1].slice(2, 4)).toEqual([2, 100]);
  });
});

describe('AdminService.listOrders: paid orders with missing details', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: new Date('2026-12-03T06:00:00.000Z'), advanceTimers: true });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  function makeService(registrations: unknown[] = []) {
    const prisma = {
      order: { findMany: jest.fn().mockResolvedValue([]) },
      registration: { findMany: jest.fn().mockResolvedValue(registrations) },
    };
    const eventAccess = {
      eventOwnerWhere: jest.fn().mockReturnValue({ organization: { members: { some: { userId: 'organizer-user' } } } }),
      assertEventAccess: jest.fn().mockResolvedValue(undefined),
    };
    const service = new AdminService(
      prisma as any,
      eventAccess as any,
      {} as any,
      {} as any,
      {} as any,
      { get: jest.fn() } as any,
      { log: jest.fn() } as any,
      {} as any,
    );
    return { service, prisma, eventAccess };
  }

  const baseRegistration = {
    referenceNumber: 'AXN-TEST-0001',
    tierName: 'VIP',
    total: 2050,
    paymentMethod: 'gcash',
    event: { title: 'Test Event', slug: 'test-event' },
    user: null,
    createdAt: new Date('2026-12-01T00:00:00.000Z'),
  };

  it('"Pending" includes paid orders waiting (proof_submitted), still scoped to the organizer', async () => {
    const { service, prisma, eventAccess } = makeService();

    await service.listOrders(organizer, 'event-1', 'pending');

    expect(eventAccess.assertEventAccess).toHaveBeenCalledWith('event-1', organizer);
    const where = prisma.registration.findMany.mock.calls[0][0].where;
    expect(where.status).toEqual({ in: ['pending_payment', 'proof_submitted', 'pending_approval'] });
    expect(where.event).toEqual({ organization: { members: { some: { userId: 'organizer-user' } } } });
  });

  it('marks paid registrations with no saved details and shows them as pending', async () => {
    const { service } = makeService([
      {
        ...baseRegistration,
        id: 'reg-missing',
        status: 'proof_submitted',
        attendees: [],
        proofs: [{ createdAt: new Date('2026-12-03T05:00:00.000Z') }],
        attendeesCompletedAt: null,
        guestEmail: 'buyer@example.com',
      },
      {
        ...baseRegistration,
        id: 'reg-complete',
        status: 'proof_submitted',
        attendees: [{ firstName: 'Test', lastName: 'Buyer', email: 'lead@example.com' }],
        proofs: [{ createdAt: new Date('2026-12-03T05:00:00.000Z') }],
        attendeesCompletedAt: new Date('2026-12-01T00:05:00.000Z'),
        guestEmail: null,
      },
      {
        // Uploaded 5 minutes ago and probably still typing names: not flagged yet.
        ...baseRegistration,
        id: 'reg-just-paid',
        status: 'proof_submitted',
        attendees: [],
        proofs: [{ createdAt: new Date('2026-12-03T05:55:00.000Z') }],
        attendeesCompletedAt: null,
        guestEmail: null,
      },
      {
        ...baseRegistration,
        id: 'reg-unpaid',
        status: 'pending_payment',
        attendees: [],
        proofs: [],
        attendeesCompletedAt: null,
        guestEmail: null,
      },
    ]);

    const result = await service.listOrders(superAdmin, undefined, 'pending');
    const byId = Object.fromEntries(result.data.map((row) => [row.id, row]));

    expect(byId['reg-missing']).toEqual(
      expect.objectContaining({ status: 'pending', detailsMissing: true, userEmail: 'buyer@example.com', total: 2050 }),
    );
    expect(byId['reg-complete']).toEqual(expect.objectContaining({ status: 'pending', detailsMissing: false }));
    expect(byId['reg-just-paid']).toEqual(expect.objectContaining({ status: 'pending', detailsMissing: false }));
    expect(byId['reg-unpaid']).toEqual(expect.objectContaining({ status: 'pending', detailsMissing: false }));
  });
});
