import type { Route } from '@playwright/test';
import { expect, test, type BrowserDiagnostics, type Page } from './support/qa-test';
import { orderTotal } from '../src/lib/orderTotal';

/**
 * Guest order recovery, docs/specs/guest-order-recovery.md. Every API call is mocked with
 * page.route, so these run against the built web app only (no real orders, no real emails).
 *  - details-first checkout (pilot): details and email code BEFORE the payment page
 *  - payment page: late payment after the hold ended; hand-off after upload
 *  - order page: a guest order made with the signed-in email is attached, not "not found"
 *  - organizer ownership link page (/claim-order)
 */
const EVENT_SLUG = 'qa-recovery-event';
const EVENT_ID = 'event-recovery';
const REGISTRATION_ID = 'registration-recovery-001';
const TIER_ID = 'tier-1';
const GUEST_TOKEN = 'qa-guest-token';
const REFERENCE = 'AXN-QA-RECOVER';
const API_PATTERN = '**/api/v1/**';

function json(route: Route, data: unknown, status = 200) {
  return route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(status >= 400 ? { success: false, ...(data as object) } : { success: true, data }),
  });
}

const event = (detailsFirst: boolean) => ({
  id: EVENT_ID,
  slug: EVENT_SLUG,
  title: 'QA Recovery Event',
  venue: 'QA Hall',
  startsAt: '2027-02-20T01:00:00.000Z',
  isFree: false,
  platformFee: 50,
  eventType: 'standard',
  paymentMethods: [{ type: 'gcash', name: 'GCash', accountName: 'QA Org', accountNumber: '09170000000' }],
  optionalInclusions: [],
  agenda: [],
  tiers: [{ id: TIER_ID, name: 'Balcony', price: 500, available: 20, maxPerOrder: 4 }],
  organizerName: 'QA Theatre',
  organizerSlug: 'qa-theatre',
  guestDetailsFirst: detailsFirst,
});

interface OrderState {
  status: string;
  attendees: Array<Record<string, unknown>>;
  attendeesCompletedAt: string | null;
  holdExpiresAt: string | null;
  latePaymentAllowed?: boolean;
  proofs: Array<Record<string, unknown>>;
}

const snapshot = (state: OrderState) => ({
  id: REGISTRATION_ID,
  eventId: EVENT_ID,
  referenceNumber: REFERENCE,
  status: state.status,
  tierId: TIER_ID,
  tierName: 'Balcony',
  unitPrice: 500,
  attendeeCount: 1,
  subtotal: 500,
  fees: 50,
  total: 550,
  discount: 0,
  currency: 'PHP',
  isFree: false,
  notes: null,
  rejectionReason: state.status === 'rejected' ? 'Amount does not match' : null,
  holdExpiresAt: state.holdExpiresAt,
  attendeesCompletedAt: state.attendeesCompletedAt,
  latePaymentAllowed: state.latePaymentAllowed ?? false,
  attendees: state.attendees,
  proofs: state.proofs,
  lineItems: [],
  event: {
    title: 'QA Recovery Event',
    slug: EVENT_SLUG,
    startsAt: '2027-02-20T01:00:00.000Z',
    venue: 'QA Hall',
    address: null,
    landmark: null,
    bankName: null,
    bankAccountNumber: null,
    bankAccountName: null,
    gcashNumber: '09170000000',
    paymentMethods: [{ type: 'gcash', name: 'GCash', accountName: 'QA Org', accountNumber: '09170000000' }],
  },
});

const inAnHour = () => new Date(Date.now() + 55 * 60_000).toISOString();

async function installApi(
  page: Page,
  options: {
    detailsFirst?: boolean;
    order?: Partial<OrderState>;
    loggedIn?: boolean;
    /** GET /registrations/:id answers 404 until a claim attaches the order. */
    ownedAfterClaim?: boolean;
    /** What POST /registrations/claim-ownership-link answers. */
    ownershipClaim?: 'ok' | 'mismatch' | 'invalid' | 'taken' | 'has-order' | 'error';
    /** POST /registrations/claim-guest-orders fails (network or rate limit). */
    claimFails?: boolean;
    /** Holds the guest read back (ms), to prove nothing wrong flashes meanwhile. */
    guestReadDelayMs?: number;
    /** Every guest read after this many fails, as on a dropped connection. */
    guestReadFailsAfter?: number;
  } = {},
) {
  const { detailsFirst = true, loggedIn = false, ownedAfterClaim = false, ownershipClaim = 'ok', claimFails = false, guestReadDelayMs = 0, guestReadFailsAfter } = options;
  const order: OrderState = {
    status: 'pending_payment',
    attendees: [],
    attendeesCompletedAt: null,
    holdExpiresAt: inAnHour(),
    proofs: [],
    ...options.order,
  };
  if (loggedIn) {
    await page.addInitScript(() => {
      window.localStorage.setItem('axon_tickets_rt', 'qa-refresh-token');
      window.localStorage.setItem('axon_tickets_portal', 'customer');
    });
  }
  const seen = {
    intents: 0,
    codeRequests: 0,
    confirms: 0,
    uploads: 0,
    claims: 0,
    ownerReads: 0,
    ownershipClaims: [] as string[],
    claimed: false,
    memberCreates: 0,
    guestReads: 0,
  };
  await page.route(API_PATTERN, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const method = request.method();
    if (path.endsWith('/funnel/events')) return json(route, { accepted: true }, 201);
    if (path.endsWith('/auth/refresh') && method === 'POST') {
      return json(route, { accessToken: 'qa-access-token', refreshToken: 'qa-refresh-token' });
    }
    if (path.endsWith('/auth/me') && method === 'GET') {
      return json(route, { id: 'user-qa', email: 'buyer@example.com', firstName: 'Pat', lastName: 'Lee', isAdmin: false, isOrganizer: false, isVerified: true });
    }
    if (path.endsWith('/users/me') && method === 'GET') {
      return json(route, { id: 'user-qa', email: 'buyer@example.com', firstName: 'Pat', lastName: 'Lee', phone: '+639171234567', birthday: '1990-01-01', gender: 'female', city: 'Manila' });
    }
    if (path.endsWith(`/events/${EVENT_SLUG}`) && method === 'GET') return json(route, event(detailsFirst));
    if (path.endsWith('/registrations/guest-intent') && method === 'POST') {
      seen.intents += 1;
      return json(route, { ...snapshot(order), guestAccessToken: GUEST_TOKEN }, 201);
    }
    if (path.endsWith(`/registrations/guest/${REGISTRATION_ID}`) && method === 'GET') {
      seen.guestReads += 1;
      if (guestReadFailsAfter !== undefined && seen.guestReads > guestReadFailsAfter) return route.abort('connectionreset');
      if (guestReadDelayMs) await new Promise((resolve) => setTimeout(resolve, guestReadDelayMs));
      return json(route, snapshot(order));
    }
    if (path.endsWith('/registrations/check') && method === 'GET') return json(route, { hasRegistration: false, registration: null });
    if (path.endsWith('/registrations') && method === 'POST') {
      seen.memberCreates += 1;
      return json(route, snapshot(order), 201);
    }
    if (path.endsWith(`/registrations/guest/${REGISTRATION_ID}/check-duplicates`)) return json(route, { conflicts: [] });
    if (path.endsWith(`/registrations/guest/${REGISTRATION_ID}/request-confirmation-code`)) {
      seen.codeRequests += 1;
      return json(route, { message: 'sent', retryAfterSeconds: 60 });
    }
    if (path.endsWith(`/registrations/guest/${REGISTRATION_ID}/confirm`) && method === 'POST') {
      seen.confirms += 1;
      const body = request.postDataJSON() as { attendees: Array<Record<string, unknown>> };
      order.attendees = body.attendees.map((a, i) => ({ ...a, id: `att-${i}`, isLead: i === 0 }));
      order.attendeesCompletedAt = new Date().toISOString();
      return json(route, { message: 'Attendees updated', registrationId: REGISTRATION_ID, referenceNumber: REFERENCE, status: 'pending_payment', holdExpiresAt: inAnHour() });
    }
    if (path.endsWith('/payment-proofs/guest') && method === 'POST') {
      seen.uploads += 1;
      order.status = order.attendeesCompletedAt ? 'pending_approval' : 'proof_submitted';
      order.proofs = [{ id: 'proof-1', status: 'pending', imageUrl: 'https://example.test/p.png' }];
      return json(route, { imageUrl: 'https://example.test/p.png' }, 201);
    }
    if (path.endsWith('/registrations/claim-guest-orders') && method === 'POST') {
      seen.claims += 1;
      if (claimFails) return json(route, { statusCode: 429, message: 'ThrottlerException: Too Many Requests' }, 429);
      if (ownedAfterClaim) {
        seen.claimed = true;
        return json(route, { claimed: [{ id: REGISTRATION_ID, referenceNumber: REFERENCE }] });
      }
      return json(route, { claimed: [] });
    }
    if (path.endsWith('/registrations/claim-ownership-link') && method === 'POST') {
      seen.ownershipClaims.push((request.postDataJSON() as { token: string }).token);
      if (ownershipClaim === 'mismatch') {
        return json(route, { statusCode: 400, message: 'This link was sent to a different email address.', code: 'OWNERSHIP_LINK_EMAIL_MISMATCH' }, 400);
      }
      if (ownershipClaim === 'invalid') return json(route, { statusCode: 404, message: 'This link is no longer valid.' }, 404);
      if (ownershipClaim === 'taken') {
        return json(route, { statusCode: 409, message: 'This order is already linked to another account.', code: 'OWNERSHIP_LINK_ORDER_TAKEN' }, 409);
      }
      if (ownershipClaim === 'has-order') {
        return json(route, { statusCode: 409, message: 'Your account already has an order for this event.', code: 'OWNERSHIP_LINK_ACCOUNT_HAS_ORDER' }, 409);
      }
      if (ownershipClaim === 'error') return route.abort('connectionreset');
      return json(route, { registrationId: REGISTRATION_ID, referenceNumber: REFERENCE, eventSlug: EVENT_SLUG });
    }
    if (path.endsWith(`/registrations/${REGISTRATION_ID}`) && method === 'GET') {
      seen.ownerReads += 1;
      if (ownedAfterClaim && !seen.claimed) return json(route, { message: 'Registration not found' }, 404);
      if (!ownedAfterClaim && options.loggedIn && options.order === undefined) {
        return json(route, { message: 'Registration not found' }, 404);
      }
      return json(route, snapshot(order));
    }
    if (path.endsWith('/registrations/my')) return json(route, { data: [], meta: {} });
    if (path.endsWith('/tickets')) return json(route, { data: [] });
    return json(route, { message: `Unhandled QA API route: ${method} ${path}` }, 501);
  });
  return { seen, order };
}

function expectNoUnexpectedErrors(diagnostics: BrowserDiagnostics) {
  expect(diagnostics.pageErrors, 'Unhandled page errors').toEqual([]);
  expect(diagnostics.serverErrors, 'HTTP 5xx responses').toEqual([]);
  const unexpected = diagnostics.consoleErrors.filter((line) => !/status of (404|400|409|429)|ERR_CONNECTION_RESET/.test(line));
  expect(unexpected, 'Browser console errors').toEqual([]);
}

async function chooseProof(page: Page) {
  await page.getByLabel('Upload payment proof image').setInputFiles({
    name: 'payment-proof.png',
    mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'),
  });
  await page.getByRole('button', { name: 'Upload payment proof', exact: true }).click();
}

const guestToken = async (page: Page) =>
  page.addInitScript(([id, token]) => {
    window.sessionStorage.setItem(`axon_guest_registration_${id}`, token);
  }, [REGISTRATION_ID, GUEST_TOKEN]);

test.describe('event page total (display only: the fee comes from the API)', () => {
  test('adds the server fee once per order and never invents one', () => {
    expect(orderTotal({ unitPrice: 500, qty: 1, orderFee: 50 })).toEqual({ subtotal: 500, fee: 50, total: 550 });
    expect(orderTotal({ unitPrice: 500, qty: 2, orderFee: 50 })).toEqual({ subtotal: 1000, fee: 50, total: 1050 });
    expect(orderTotal({ unitPrice: 500, qty: 1, orderFee: 0 })).toEqual({ subtotal: 500, fee: 0, total: 500 });
    // No server fee (older API): no total is claimed, the page says the fee comes next.
    expect(orderTotal({ unitPrice: 500, qty: 1 })).toEqual({ subtotal: 500, fee: null, total: null });
    expect(orderTotal({ unitPrice: 500, qty: Number.NaN, orderFee: 50 }).total).toBe(550);
  });
});

test.describe('details-first checkout (pilot)', () => {
  test('a guest gives details and confirms the email first, then lands on the payment page as step 2', async ({ page, diagnostics }) => {
    const { seen } = await installApi(page, { detailsFirst: true });
    await page.goto(`/events/${EVENT_SLUG}/register?tierId=${TIER_ID}&qty=1`);

    // The seats are held, then the details form opens (no payment page, no identity choice).
    await expect(page).toHaveURL(new RegExp(`registrationId=${REGISTRATION_ID}.*guest=1`));
    expect(seen.intents).toBe(1);
    const progress = page.getByRole('navigation', { name: 'Checkout progress' });
    await expect(progress.locator('li').first()).toContainText('Attendee Details');
    await expect(page.getByRole('heading', { name: 'Payment proof received' })).toHaveCount(0);

    await page.getByLabel('Email *', { exact: true }).fill('buyer@example.com');
    await page.getByLabel('First Name *', { exact: true }).fill('Pat');
    await page.getByLabel('Last Name *', { exact: true }).fill('Lee');
    await page.getByRole('button', { name: 'Review Transaction Details' }).click();

    const next = page.getByTestId('details-first-next');
    await expect(next).toContainText('Pay within 60 minutes');
    await expect(next).toContainText('delete your details within 72 hours');
    await page.getByRole('button', { name: 'Confirm and Send My Code' }).click();
    await page.getByLabel('Six-digit confirmation code').fill('123456');

    await expect(page).toHaveURL(new RegExp(`/register/payment/${REGISTRATION_ID}$`));
    expect(seen.codeRequests).toBe(1);
    expect(seen.confirms).toBe(1);
    await expect(page.getByRole('heading', { name: 'Complete Your Payment' })).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Checkout progress' })).toContainText('Attendee Details');
    await expect(page.getByText(/attendee details are already saved/i)).toBeVisible();
    await expect(page.getByText('₱550').first()).toBeVisible();

    // After the upload the order is complete: straight to the confirmation, no details step.
    await chooseProof(page);
    await expect(page).toHaveURL(/register\/complete\?.*scenario=guest/);
    expect(seen.uploads).toBe(1);

    // Back must never ask for payment or details again.
    await page.goBack();
    await expect(page).toHaveURL(/register\/complete\?.*scenario=guest/);
    await expect(page.getByRole('heading', { name: 'Payment proof received' })).toHaveCount(0);
    expectNoUnexpectedErrors(diagnostics);
  });

  test('opened where the private key is missing (another browser), it says so instead of spinning', async ({ page }) => {
    const { seen } = await installApi(page, { detailsFirst: true });
    await page.goto(`/events/${EVENT_SLUG}/register?registrationId=${REGISTRATION_ID}&tierId=${TIER_ID}&qty=1&guest=1`);
    const elsewhere = page.getByTestId('guest-order-elsewhere');
    await expect(elsewhere).toContainText("isn't open in this browser");
    await expect(elsewhere).toContainText("don't pay again");
    await expect(elsewhere.getByRole('link', { name: 'Back to event' })).toHaveAttribute('href', `/events/${EVENT_SLUG}`);
    await expect(page.getByText('Opening your reservation…')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Payment proof received' })).toHaveCount(0);
    expect(seen.intents).toBe(0);
  });

  test('details already given with the pilot since switched off still go to the payment page', async ({ page }) => {
    await guestToken(page);
    await installApi(page, {
      detailsFirst: false,
      order: {
        attendeesCompletedAt: new Date().toISOString(),
        attendees: [{ id: 'a1', firstName: 'Pat', lastName: 'Lee', email: 'buyer@example.com', isLead: true }],
      },
    });
    await page.goto(`/events/${EVENT_SLUG}/register?registrationId=${REGISTRATION_ID}&tierId=${TIER_ID}&qty=1&guest=1`);
    await expect(page).toHaveURL(new RegExp(`/register/payment/${REGISTRATION_ID}$`));
    await expect(page.getByRole('heading', { name: 'Complete Your Payment' })).toBeVisible();
  });

  test('the timer running out on a dropped connection keeps what the buyer typed', async ({ page }) => {
    await guestToken(page);
    const { seen } = await installApi(page, {
      detailsFirst: true,
      guestReadFailsAfter: 1,
      order: { holdExpiresAt: new Date(Date.now() + 12_000).toISOString() },
    });
    await page.goto(`/events/${EVENT_SLUG}/register?registrationId=${REGISTRATION_ID}&tierId=${TIER_ID}&qty=1&guest=1`);
    await page.getByLabel('First Name *', { exact: true }).fill('Pat');
    await expect.poll(() => seen.guestReads, { timeout: 25_000 }).toBeGreaterThan(1);
    await page.waitForTimeout(1000);
    await expect(page.getByLabel('First Name *', { exact: true })).toHaveValue('Pat');
    await expect(page.getByText("We couldn't open the last step")).toHaveCount(0);
  });

  test('nothing wrong flashes while the reservation loads (no "Payment proof received", no account choice)', async ({ page }) => {
    await installApi(page, { detailsFirst: true, guestReadDelayMs: 2500 });
    await page.goto(`/events/${EVENT_SLUG}/register?tierId=${TIER_ID}&qty=1`);
    await expect(page.getByText('Opening your reservation…')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Payment proof received' })).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Choose how to continue' })).toHaveCount(0);
    await expect(page.getByLabel('Email *', { exact: true })).toBeVisible();
    // The summary strip shows the server total (fee included), never the ticket price alone.
    await expect(page.getByText('₱550.00 total').or(page.getByText('₱550 total'))).toBeVisible();
  });

  test('UAT-15: a buyer signed in before checkout on a pilot event keeps the payment-first checkout', async ({ page }) => {
    const { seen } = await installApi(page, { detailsFirst: true, loggedIn: true, order: { status: 'pending_payment' } });
    await page.goto(`/events/${EVENT_SLUG}/register?tierId=${TIER_ID}&qty=1`);
    await expect(page).toHaveURL(new RegExp(`/register/payment/${REGISTRATION_ID}$`));
    expect(seen.memberCreates).toBe(1);
    expect(seen.intents).toBe(0);
  });

  test('an event outside the pilot keeps today\'s payment-first checkout', async ({ page }) => {
    await installApi(page, { detailsFirst: false });
    await page.goto(`/events/${EVENT_SLUG}/register?tierId=${TIER_ID}&qty=1`);
    await expect(page).toHaveURL(new RegExp(`/register/payment/${REGISTRATION_ID}$`));
    await expect(page.getByText(/ask for the attendee details/i)).toBeVisible();
  });
});

test.describe('payment page', () => {
  test('a released hold with details can still take a late payment proof', async ({ page, diagnostics }) => {
    await guestToken(page);
    const { seen } = await installApi(page, {
      order: {
        status: 'cancelled',
        holdExpiresAt: new Date(Date.now() - 3_600_000).toISOString(),
        attendeesCompletedAt: new Date().toISOString(),
        attendees: [{ id: 'a1', firstName: 'Pat', lastName: 'Lee', email: 'buyer@example.com', isLead: true }],
        latePaymentAllowed: true,
      },
    });
    await page.goto(`/events/${EVENT_SLUG}/register/payment/${REGISTRATION_ID}`);
    await expect(page.getByTestId('late-payment')).toContainText('seats went back on sale');
    await expect(page.getByTestId('reservation-expired')).toHaveCount(0);
    await chooseProof(page);
    await expect(page).toHaveURL(/register\/complete\?/);
    expect(seen.uploads).toBe(1);
    expectNoUnexpectedErrors(diagnostics);
  });

  test('a released hold without a late-payment window still shows the expired screen', async ({ page }) => {
    await guestToken(page);
    await installApi(page, { order: { status: 'cancelled', holdExpiresAt: new Date(Date.now() - 3_600_000).toISOString(), latePaymentAllowed: false } });
    await page.goto(`/events/${EVENT_SLUG}/register/payment/${REGISTRATION_ID}`);
    await expect(page.getByTestId('reservation-expired')).toBeVisible();
    await expect(page.getByTestId('late-payment')).toHaveCount(0);
  });

  test('a failed claim offers Try again here too, and Try again asks the server again', async ({ page }) => {
    const { seen } = await installApi(page, { loggedIn: true, ownedAfterClaim: true, claimFails: true });
    await page.goto(`/events/${EVENT_SLUG}/register/payment/${REGISTRATION_ID}`);
    await expect(page.getByText('Payment screen unavailable')).toBeVisible();
    await expect(page.getByTestId('reservation-notyours')).toHaveCount(0);
    const before = seen.claims;
    await page.getByRole('button', { name: 'Try again' }).click();
    await expect.poll(() => seen.claims).toBeGreaterThan(before);
    await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
  });

  test('a paid order is handed to the details step with a visible way forward (never a blank page)', async ({ page }) => {
    await guestToken(page);
    await installApi(page, { detailsFirst: false, order: { status: 'proof_submitted', proofs: [{ id: 'p', status: 'pending' }] } });
    // Hold the next page so the hand-off stays on screen long enough to read.
    await page.route(`**/events/${EVENT_SLUG}/register?**`, async (route) => {
      await new Promise((resolve) => setTimeout(resolve, 8000));
      await route.continue();
    });
    await page.goto(`/events/${EVENT_SLUG}/register/payment/${REGISTRATION_ID}`);
    const handoff = page.getByTestId('slow-handoff');
    await expect(handoff).toContainText('Taking you to the attendee details');
    await expect(page.getByTestId('slow-handoff-actions')).toBeVisible({ timeout: 9000 });
    await expect(page.getByRole('button', { name: 'Refresh' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Go to the attendee details' })).toHaveAttribute(
      'href',
      new RegExp(`registrationId=${REGISTRATION_ID}`),
    );
  });
});

test.describe('order page for a signed-in buyer', () => {
  test('a guest order made with the same email is attached and opens (no "not found")', async ({ page, diagnostics }) => {
    const { seen } = await installApi(page, {
      loggedIn: true,
      ownedAfterClaim: true,
      order: { status: 'rejected', attendeesCompletedAt: new Date().toISOString(), proofs: [{ id: 'p', status: 'rejected' }] },
    });
    await page.goto(`/registrations/${REGISTRATION_ID}`);
    await expect(page.getByRole('heading', { name: REFERENCE })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Re-upload Payment Proof' })).toBeVisible();
    expect(seen.claims).toBe(1);
    expect(seen.ownerReads).toBe(2);
    await expect(page.getByText('Registration not found')).toHaveCount(0);
    expectNoUnexpectedErrors(diagnostics);
  });

  test('an order under another email says so and offers to sign in with that email', async ({ page }) => {
    await installApi(page, { loggedIn: true });
    await page.goto(`/registrations/${REGISTRATION_ID}`);
    const screen = page.getByTestId('order-not-on-account');
    await expect(screen).toContainText("isn't on the account you're signed in with");
    await expect(screen).toContainText('buyer@example.com');
    await expect(screen).toContainText("Please don't pay again");
    await screen.getByTestId('sign-in-other-email').click();
    await page.waitForURL(/\/auth\/(login|access)\?redirect=/);
  });

  test('a failed claim (rate limit or network) offers Try again, never "not on this account"', async ({ page }) => {
    await installApi(page, { loggedIn: true, claimFails: true });
    await page.goto(`/registrations/${REGISTRATION_ID}`);
    await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
    await expect(page.getByTestId('order-not-on-account')).toHaveCount(0);
  });

  test('a failed claim on the details step offers Try again, never an empty form', async ({ page }) => {
    await installApi(page, { loggedIn: true, ownedAfterClaim: true, claimFails: true });
    await page.goto(`/events/${EVENT_SLUG}/register?registrationId=${REGISTRATION_ID}&tierId=${TIER_ID}&qty=1`);
    await expect(page.getByText("We couldn't check your registration")).toBeVisible();
    await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
    await expect(page.getByLabel('First Name *', { exact: true })).toHaveCount(0);
  });

  test('a paid order without attendee details asks for them, with a link to the details step', async ({ page }) => {
    await installApi(page, {
      loggedIn: true,
      ownedAfterClaim: true,
      order: { status: 'proof_submitted', attendeesCompletedAt: null, proofs: [{ id: 'p', status: 'pending' }] },
    });
    await page.goto(`/registrations/${REGISTRATION_ID}`);
    const card = page.getByTestId('details-needed');
    await expect(card).toContainText('add the attendee details');
    await expect(card.getByRole('link', { name: 'Add attendee details' })).toHaveAttribute(
      'href',
      `/events/${EVENT_SLUG}/register?registrationId=${REGISTRATION_ID}&tierId=${TIER_ID}&qty=1`,
    );
    await expect(page.getByText('Details needed')).toBeVisible();
  });
});

test.describe('organizer ownership link (/claim-order)', () => {
  const TOKEN = 'A'.repeat(43);

  test('the secret leaves the address bar at once, and a signed-out buyer is asked to sign in', async ({ page }) => {
    const { seen } = await installApi(page);
    await page.goto(`/claim-order#t=${TOKEN}`);
    await expect(page.getByTestId('claim-signin')).toContainText('the email address that received this link');
    expect(page.url()).not.toContain(TOKEN);
    expect(seen.ownershipClaims).toEqual([]);
  });

  test('a signed-in buyer with the right email gets the order and is taken to it', async ({ page }) => {
    const { seen } = await installApi(page, { loggedIn: true, order: { status: 'proof_submitted' } });
    await page.goto(`/claim-order#t=${TOKEN}`);
    await page.waitForURL(new RegExp(`/registrations/${REGISTRATION_ID}$`));
    expect(seen.ownershipClaims).toEqual([TOKEN]);
  });

  test('a different email is explained, with a way to switch', async ({ page }) => {
    await installApi(page, { loggedIn: true, ownershipClaim: 'mismatch' });
    await page.goto(`/claim-order#t=${TOKEN}`);
    await expect(page.getByTestId('claim-mismatch')).toContainText('sent to a different email');
    await expect(page.getByTestId('claim-other-email')).toBeVisible();
  });

  test('an order already on another account says so; a network failure offers Try again', async ({ page }) => {
    await installApi(page, { loggedIn: true, ownershipClaim: 'taken' });
    await page.goto(`/claim-order#t=${TOKEN}`);
    await expect(page.getByTestId('claim-taken')).toContainText("Don't pay again");

    const other = await page.context().newPage();
    await installApi(other, { loggedIn: true, ownershipClaim: 'error' });
    await other.goto(`/claim-order#t=${TOKEN}`);
    await expect(other.getByTestId('claim-retry')).toContainText('Your link still works');
    await other.close();
  });

  test('an account that already has an order for the event is told to ask for a link to another email', async ({ page }) => {
    await installApi(page, { loggedIn: true, ownershipClaim: 'has-order' });
    await page.goto(`/claim-order#t=${TOKEN}`);
    const card = page.getByTestId('claim-has-order');
    await expect(card).toContainText('already has an order for this event');
    await expect(card).toContainText('different email address you own');
    await expect(card).toContainText("Don't pay again");
    await expect(page.getByTestId('claim-taken')).toHaveCount(0);
  });

  test('a used or expired link says so; a link without its secret says it looks incomplete', async ({ page }) => {
    await installApi(page, { loggedIn: true, ownershipClaim: 'invalid' });
    await page.goto(`/claim-order#t=${TOKEN}`);
    await expect(page.getByTestId('claim-invalid')).toContainText('no longer valid');

    await page.goto('/claim-order');
    await expect(page.getByTestId('claim-invalid')).toContainText('looks incomplete');
  });
});

test.describe('My Events', () => {
  test('tells the buyer when guest orders placed with their email were added to the account', async ({ page }) => {
    const { seen } = await installApi(page, { loggedIn: true, ownedAfterClaim: true, order: { status: 'pending_approval' } });
    await page.goto('/account/tickets');
    await expect(page.getByTestId('found-guest-orders')).toContainText('We found an order you placed as a guest');
    expect(seen.claims).toBe(1);
    // Once per browser session: going back to the page does not ask again.
    await page.reload();
    await expect(page.getByRole('heading', { name: 'My Events' })).toBeVisible();
    await page.waitForTimeout(500);
    expect(seen.claims).toBe(1);
  });

  test('a failed claim is asked again on the next visit', async ({ page }) => {
    const { seen } = await installApi(page, { loggedIn: true, claimFails: true });
    await page.goto('/account/tickets');
    await expect.poll(() => seen.claims).toBe(1);
    await page.reload();
    await expect.poll(() => seen.claims).toBe(2);
    await expect(page.getByTestId('found-guest-orders')).toHaveCount(0);
  });
});
