import { expect, test } from './support/qa-test';
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  HAS_ADMIN_CREDENTIALS,
  IS_ADMIN_MOCKED,
} from './support/admin-auth';

const API_URL = process.env.API_URL ?? 'https://api-uat.axontickets.online';

function unwrap<T>(payload: { data?: T } | T): T {
  return payload && typeof payload === 'object' && 'data' in payload
    ? (payload as { data: T }).data
    : payload as T;
}

test.describe('Admin/Super Admin live UAT lifecycle', () => {
  test.skip(!HAS_ADMIN_CREDENTIALS, 'The isolated UAT admin identity is not configured.');
  test.skip(IS_ADMIN_MOCKED, 'This suite exercises the real isolated UAT database.');

  test('@critical creates, publishes, registers, verifies, capacity-blocks, and protects an isolated event', async ({ request }) => {
    test.setTimeout(90_000);
    const login = await request.post(`${API_URL}/api/v1/auth/login`, {
      data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    });
    expect(login.status()).toBe(200);
    const loginBody = unwrap<{ accessToken: string; user: { isAdmin: boolean } }>(await login.json());
    expect(loginBody.user.isAdmin).toBe(true);
    const headers = { Authorization: `Bearer ${loginBody.accessToken}` };

    let eventId: string | null = null;
    let hasRegistration = false;
    try {
      const nonce = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const created = await request.post(`${API_URL}/api/v1/admin/events`, {
        headers,
        data: {
          title: `PW UAT Lifecycle ${nonce}`,
          description: 'Automated UAT lifecycle fixture. Safe to delete.',
          venue: 'Axon Automated QA Venue',
          address: 'Automated test fixture',
          city: 'Davao City',
          startsAt: '2035-08-11T09:00:00+08:00',
          endsAt: '2035-08-11T17:00:00+08:00',
          maxPerUser: 2,
          maxCapacity: 1,
          isFree: true,
          onsiteRegistrationEnabled: true,
          imageUrl: 'https://uat.axontickets.online/og-image.png',
          agenda: [{ id: 'qa-session', title: 'Automated QA Session', time: '9:00 AM', isSubEvent: true }],
        },
      });
      expect(created.status()).toBe(201);
      const event = unwrap<{ id: string; slug: string }>(await created.json());
      eventId = event.id;

      const tierResponse = await request.post(`${API_URL}/api/v1/admin/events/${event.id}/tiers`, {
        headers,
        data: { name: 'QA Admission', price: 0, totalQuantity: 1, maxPerOrder: 1, isVisible: true },
      });
      expect(tierResponse.status()).toBe(201);
      const tier = unwrap<{ id: string }>(await tierResponse.json());

      const published = await request.put(`${API_URL}/api/v1/admin/events/${event.id}`, {
        headers,
        data: { status: 'on_sale' },
      });
      expect(published.status()).toBe(200);

      const attendee = {
        eventId: event.id,
        tierId: tier.id,
        subEventIds: ['qa-session'],
        firstName: 'Playwright',
        lastName: `Walkin ${nonce}`,
        emailNotApplicable: true,
        contactNumber: '+639171234567',
        gender: 'prefer_not_to_say',
        birthday: '1995-05-20',
        city: 'Davao City',
      };
      const registered = await request.post(`${API_URL}/api/v1/events/${event.slug}/onsite-registration`, {
        data: attendee,
      });
      expect(registered.status()).toBe(201);
      hasRegistration = true;
      const registration = unwrap<{
        created: boolean;
        attendee: { email: string | null };
        registration: { referenceNumber: string };
        attendance: { checkedInAt: string };
      }>(await registered.json());
      expect(registration.created).toBe(true);
      expect(registration.attendee.email).toBeNull();
      expect(registration.registration.referenceNumber).toMatch(/^AXN-/);
      expect(Date.parse(registration.attendance.checkedInAt)).not.toBeNaN();

      const roster = await request.get(`${API_URL}/api/v1/admin/events/${event.id}/attendees?limit=50`, { headers });
      expect(roster.status()).toBe(200);
      const rosterBody = unwrap<{ data: Array<{ userName: string; status: string }>; meta: { total: number } }>(await roster.json());
      expect(rosterBody.meta.total).toBe(1);
      expect(rosterBody.data[0]).toEqual(expect.objectContaining({
        userName: `Playwright Walkin ${nonce}`,
        status: 'used',
      }));

      const duplicate = await request.post(`${API_URL}/api/v1/events/${event.slug}/onsite-registration`, { data: attendee });
      expect(duplicate.status()).toBe(400);
      expect(await duplicate.text()).toContain('cannot register twice');

      const full = await request.post(`${API_URL}/api/v1/events/${event.slug}/onsite-registration`, {
        data: { ...attendee, firstName: 'Capacity', lastName: `Blocked ${nonce}`, birthday: '1996-06-21' },
      });
      expect(full.status()).toBe(400);
      expect(await full.text()).toContain('No seats are available');
    } finally {
      if (eventId) {
        const removed = await request.delete(`${API_URL}/api/v1/admin/events/${eventId}`, { headers });
        if (hasRegistration) {
          // Events with registrations are protected: deleting is refused and the attendee is kept.
          expect(removed.status()).toBe(409);
          expect(await removed.text()).toContain("can't be deleted. Cancel it instead.");
          const roster = await request.get(`${API_URL}/api/v1/admin/events/${eventId}/attendees?limit=50`, { headers });
          expect(roster.status()).toBe(200);
          expect(unwrap<{ meta: { total: number } }>(await roster.json()).meta.total).toBe(1);
          // Cancel the fixture so it never stays on sale.
          const cancelled = await request.put(`${API_URL}/api/v1/admin/events/${eventId}`, {
            headers,
            data: { status: 'cancelled' },
          });
          expect(cancelled.status()).toBe(200);
        } else {
          expect(removed.status()).toBe(200);
        }
      }
    }
  });

  test('@critical deletes an unpublished draft that has no registrations', async ({ request }) => {
    const login = await request.post(`${API_URL}/api/v1/auth/login`, {
      data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    });
    expect(login.status()).toBe(200);
    const headers = {
      Authorization: `Bearer ${unwrap<{ accessToken: string }>(await login.json()).accessToken}`,
    };

    const nonce = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const created = await request.post(`${API_URL}/api/v1/admin/events`, {
      headers,
      data: {
        title: `PW UAT Draft ${nonce}`,
        description: 'Automated UAT draft fixture. Safe to delete.',
        venue: 'Axon Automated QA Venue',
        city: 'Davao City',
        startsAt: '2035-08-12T09:00:00+08:00',
        endsAt: '2035-08-12T17:00:00+08:00',
        maxCapacity: 10,
        isFree: true,
      },
    });
    expect(created.status()).toBe(201);
    const eventId = unwrap<{ id: string }>(await created.json()).id;

    const tier = await request.post(`${API_URL}/api/v1/admin/events/${eventId}/tiers`, {
      headers,
      data: { name: 'QA Draft Admission', price: 0, totalQuantity: 10, maxPerOrder: 1, isVisible: true },
    });
    expect(tier.status()).toBe(201);

    const removed = await request.delete(`${API_URL}/api/v1/admin/events/${eventId}`, { headers });
    expect(removed.status()).toBe(200);
    const gone = await request.get(`${API_URL}/api/v1/admin/events/${eventId}`, { headers });
    expect(gone.status()).toBe(404);
  });

  // The "Paid, details missing" view, the nav badge and the Orders "Pending" list use new Prisma
  // filters (docs/specs/in-app-lost-order.md, change 3). Unit tests mock Prisma; this runs them
  // against the real isolated UAT database. Read-only.
  test('@critical admin queue filters for paid orders with missing details run against the real database', async ({ request }) => {
    test.setTimeout(150_000);
    let login = await request.post(`${API_URL}/api/v1/auth/login`, {
      data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    });
    if (login.status() === 429) {
      // Login allows 10 a minute and this suite logs in several times: wait out the window once.
      await new Promise((resolve) => setTimeout(resolve, 61_000));
      login = await request.post(`${API_URL}/api/v1/auth/login`, {
        data: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
      });
    }
    expect(login.status()).toBe(200);
    const headers = {
      Authorization: `Bearer ${unwrap<{ accessToken: string }>(await login.json()).accessToken}`,
    };
    type QueuePage = { data: Array<{ status: string; detailsMissing?: boolean }>; meta: { total: number } };

    const missing = await request.get(`${API_URL}/api/v1/admin/verifications?status=details_missing&limit=20`, { headers });
    expect(missing.status()).toBe(200);
    const missingBody = unwrap<QueuePage>(await missing.json());
    expect(Array.isArray(missingBody.data)).toBe(true);
    expect(typeof missingBody.meta.total).toBe('number');
    for (const row of missingBody.data) {
      expect(row.status).toBe('proof_submitted');
      expect(row.detailsMissing).toBe(true);
    }

    const searched = await request.get(
      `${API_URL}/api/v1/admin/verifications?status=details_missing&q=${encodeURIComponent('example.com')}&limit=5`,
      { headers },
    );
    expect(searched.status()).toBe(200);

    const ready = await request.get(`${API_URL}/api/v1/admin/verifications?status=pending_approval&limit=20`, { headers });
    expect(ready.status()).toBe(200);
    for (const row of unwrap<QueuePage>(await ready.json()).data) {
      expect(row.detailsMissing).toBe(false);
    }

    const unknown = await request.get(`${API_URL}/api/v1/admin/verifications?status=not_a_status`, { headers });
    expect(unknown.status()).toBe(400);

    const count = await request.get(`${API_URL}/api/v1/admin/verifications/count`, { headers });
    expect(count.status()).toBe(200);
    expect(typeof unwrap<{ count: number }>(await count.json()).count).toBe('number');

    const pending = await request.get(`${API_URL}/api/v1/admin/orders?status=pending&limit=20`, { headers });
    expect(pending.status()).toBe(200);
    const pendingRows = unwrap<{ data: Array<{ status: string; detailsMissing?: boolean }> }>(await pending.json()).data;
    for (const row of pendingRows) {
      expect(row.status).toBe('pending');
      expect(typeof row.detailsMissing).toBe('boolean');
    }
  });
});
