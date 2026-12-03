import type { Route } from '@playwright/test';
import { expect, expectNoBrowserFailures, test, type Page } from './support/qa-test';

const EVENT_ID = 'event-qa-paid';
const EVENT_SLUG = 'qa-paid-event';
const TIER_ID = 'tier-qa-standard';
const REGISTRATION_ID = 'registration-qa-001';
const GUEST_TOKEN = 'qa-scoped-guest-token';
const REFERENCE_NUMBER = 'AXN-QA-001';
const API_PATTERN = '**/api/v1/**';
const FREE_EVENT_ID = 'event-qa-free';
const FREE_EVENT_SLUG = 'qa-free-event';
const FREE_TIER_ID = 'tier-qa-free';
const FREE_REGISTRATION_ID = 'registration-qa-free-001';

const event = {
  id: EVENT_ID,
  slug: EVENT_SLUG,
  title: 'QA Paid Event',
  description: 'Deterministic Playwright checkout fixture.',
  venue: 'QA Convention Hall',
  address: 'Davao City',
  startsAt: '2027-02-20T01:00:00.000Z',
  endsAt: '2027-02-20T09:00:00.000Z',
  status: 'published',
  isFree: false,
  platformFee: 50,
  allowManualPayment: true,
  paymentMethods: [
    {
      name: 'GCash',
      type: 'ewallet',
      accountName: 'Axon QA',
      accountNumber: '09170000000',
      instructions: 'Use the registration reference as the payment note.',
    },
  ],
  agenda: [],
  eventType: 'standard',
  tiers: [
    {
      id: TIER_ID,
      name: 'General Admission',
      price: 1100,
      available: 50,
      maxPerOrder: 5,
      inclusions: [],
    },
  ],
};

const freeEvent = {
  ...event,
  id: FREE_EVENT_ID,
  slug: FREE_EVENT_SLUG,
  title: 'QA Free Event',
  isFree: true,
  platformFee: 0,
  allowManualPayment: false,
  paymentMethods: [],
  tiers: [
    {
      id: FREE_TIER_ID,
      name: 'Free Admission',
      price: 0,
      available: 50,
      maxPerOrder: 5,
      inclusions: [],
    },
  ],
};

interface MockCheckoutOptions {
  quantity?: number;
  authenticated?: boolean;
  duplicateConflict?: boolean;
  beginWithProofSubmitted?: boolean;
  rejectFirstOtp?: boolean;
  /** The first request for a code is refused as too soon, the way the API does it. */
  cooldownOnCodeRequest?: { retryAfterSeconds: number; codeActive: boolean };
}

interface MockCheckoutState {
  status: 'pending_payment' | 'proof_submitted' | 'pending_approval';
  confirmationCodeRequests: number;
  confirmPayload?: Record<string, unknown>;
  attendeePatch?: Record<string, unknown>;
  claimPayload?: Record<string, unknown>;
  guestHeaders: string[];
  accessCodeRequests: number;
  accessCodeVerifications: number;
  rejectedOtpAttempts: number;
  codeRequestAttempts: number;
  cooldownRejections: number;
  codeRequestEmails: string[];
}

function json(route: Route, data: unknown, status = 200) {
  const body =
    status >= 400 && data && typeof data === 'object'
      ? { success: false, ...(data as Record<string, unknown>) }
      : { success: true, data };
  return route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });
}

function registrationSnapshot(
  state: MockCheckoutState,
  quantity: number,
  attendees: Array<Record<string, unknown>>,
) {
  return {
    id: REGISTRATION_ID,
    referenceNumber: REFERENCE_NUMBER,
    status: state.status,
    isFree: false,
    eventId: EVENT_ID,
    tierId: TIER_ID,
    tierName: 'General Admission',
    unitPrice: 1100,
    attendeeCount: quantity,
    subtotal: 1100 * quantity,
    fees: 50,
    total: 1100 * quantity + 50,
    discount: 0,
    referralCode: null,
    currency: 'PHP',
    notes: null,
    rejectionReason: null,
    createdAt: '2026-07-31T01:00:00.000Z',
    updatedAt: '2026-07-31T01:00:00.000Z',
    event: {
      title: event.title,
      slug: event.slug,
      startsAt: event.startsAt,
      endsAt: event.endsAt,
      venue: event.venue,
      address: event.address,
      landmark: null,
      imageUrl: null,
      bankName: null,
      bankAccountNumber: null,
      bankAccountName: null,
      gcashNumber: null,
      paymentMethods: event.paymentMethods,
    },
    attendees,
    proofs:
      state.status === 'pending_payment'
        ? []
        : [{ id: 'proof-qa', status: 'pending', uploadedAt: '2026-07-31T01:05:00.000Z' }],
  };
}

async function installCheckoutApi(page: Page, options: MockCheckoutOptions = {}) {
  const quantity = options.quantity ?? 1;
  const state: MockCheckoutState = {
    status: options.beginWithProofSubmitted ? 'proof_submitted' : 'pending_payment',
    confirmationCodeRequests: 0,
    guestHeaders: [],
    accessCodeRequests: 0,
    accessCodeVerifications: 0,
    rejectedOtpAttempts: 0,
    codeRequestAttempts: 0,
    cooldownRejections: 0,
    codeRequestEmails: [],
  };
  const cooldownBody = (extra: Record<string, unknown> = {}) => ({
    message: `Please wait ${options.cooldownOnCodeRequest?.retryAfterSeconds} seconds before requesting a new code.`,
    code: 'OTP_COOLDOWN',
    retryAfterSeconds: options.cooldownOnCodeRequest?.retryAfterSeconds,
    codeActive: options.cooldownOnCodeRequest?.codeActive,
    ...extra,
  });
  let attendees: Array<Record<string, unknown>> =
    options.authenticated && quantity === 1
      ? [
          {
            id: 'attendee-auth-1',
            firstName: 'Ada',
            lastName: 'Lovelace',
            email: 'ada@example.com',
            phone: '+639171234567',
            company: null,
            jobTitle: null,
            birthday: null,
            gender: null,
            city: null,
            isLead: true,
            hasQr: false,
            checkedInAt: null,
          },
        ]
      : [];

  await page.route(API_PATTERN, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const path = url.pathname;

    if (path.endsWith(`/events/${EVENT_SLUG}`) && method === 'GET') return json(route, event);
    if (path.endsWith('/funnel/events')) return json(route, { accepted: true }, 201);

    if (path.endsWith('/auth/refresh') && method === 'POST') {
      return json(route, { accessToken: 'qa-access-token', refreshToken: 'qa-refresh-token' });
    }
    if (path.endsWith('/auth/me') && method === 'GET') {
      return json(route, {
        id: 'user-qa-001',
        email: 'ada@example.com',
        firstName: 'Ada',
        lastName: 'Lovelace',
        isAdmin: false,
        isOrganizer: false,
        isVerified: true,
      });
    }
    if (path.endsWith('/users/me') && method === 'GET') {
      return json(route, {
        id: 'user-qa-001',
        email: 'ada@example.com',
        firstName: 'Ada',
        lastName: 'Lovelace',
        phone: '+639171234567',
        company: 'Analytical Engines',
        jobTitle: 'Engineer',
        birthday: null,
        gender: null,
        city: 'Davao City',
      });
    }
    if (path.endsWith('/auth/request-access') && method === 'POST') {
      state.codeRequestAttempts += 1;
      state.codeRequestEmails.push((request.postDataJSON() as { email?: string }).email ?? '');
      if (options.cooldownOnCodeRequest && state.cooldownRejections === 0) {
        state.cooldownRejections += 1;
        return json(route, cooldownBody({ userId: 'user-account-qa' }), 400);
      }
      state.accessCodeRequests += 1;
      return json(route, { userId: 'user-account-qa' });
    }
    if (path.endsWith('/auth/verify-access') && method === 'POST') {
      state.accessCodeVerifications += 1;
      const payload = request.postDataJSON() as { otp?: string };
      if (options.rejectFirstOtp && state.rejectedOtpAttempts === 0) {
        state.rejectedOtpAttempts += 1;
        return json(route, { message: 'Incorrect code. Please try again.' }, 400);
      }
      return json(route, {
        user: {
          id: 'user-account-qa',
          email: 'account@example.com',
          firstName: 'Katherine',
          lastName: 'Johnson',
          isAdmin: false,
          isOrganizer: false,
          isVerified: true,
        },
        accessToken: 'qa-account-access-token',
        refreshToken: 'qa-account-refresh-token',
        isNewUser: false,
        isExistingAccount: true,
      });
    }

    if (path.endsWith('/registrations/guest-intent') && method === 'POST') {
      return json(
        route,
        {
          ...registrationSnapshot(state, quantity, attendees),
          guestAccessToken: GUEST_TOKEN,
        },
        201,
      );
    }

    const guestRegistrationPath = `/registrations/guest/${REGISTRATION_ID}`;
    if (path.endsWith(`${guestRegistrationPath}/check-duplicates`) && method === 'POST') {
      state.guestHeaders.push(request.headers()['x-registration-token'] ?? '');
      return json(route, {
        conflicts: options.duplicateConflict
          ? [
              {
                email: 'g***@example.com',
                attendeeName: 'G*** T***',
                transactionDate: '2026-07-30T02:00:00.000Z',
                referenceNumber: 'AXN-****-0042',
              },
            ]
          : [],
      });
    }
    if (path.endsWith(`${guestRegistrationPath}/request-confirmation-code`) && method === 'POST') {
      state.guestHeaders.push(request.headers()['x-registration-token'] ?? '');
      state.codeRequestAttempts += 1;
      state.codeRequestEmails.push((request.postDataJSON() as { email?: string }).email ?? '');
      if (options.cooldownOnCodeRequest && state.cooldownRejections === 0) {
        state.cooldownRejections += 1;
        return json(route, cooldownBody(), 400);
      }
      state.confirmationCodeRequests += 1;
      return json(route, { message: 'Code sent' }, 201);
    }
    if (path.endsWith(`${guestRegistrationPath}/confirm`) && method === 'POST') {
      state.guestHeaders.push(request.headers()['x-registration-token'] ?? '');
      state.confirmPayload = request.postDataJSON() as Record<string, unknown>;
      const otp = state.confirmPayload.otp;
      if (options.rejectFirstOtp && state.rejectedOtpAttempts === 0) {
        state.rejectedOtpAttempts += 1;
        return json(route, { message: 'Incorrect code. Please try again.' }, 400);
      }
      expect(otp).toBe('123456');
      const submittedAttendees = state.confirmPayload.attendees;
      if (Array.isArray(submittedAttendees)) {
        attendees = submittedAttendees.map((attendee, index) => ({
          ...(attendee as Record<string, unknown>),
          id: `attendee-guest-${index + 1}`,
          isLead: index === 0,
          hasQr: false,
          checkedInAt: null,
        }));
      }
      state.status = 'pending_approval';
      return json(route, { referenceNumber: REFERENCE_NUMBER });
    }
    if (path.endsWith(guestRegistrationPath) && method === 'GET') {
      state.guestHeaders.push(request.headers()['x-registration-token'] ?? '');
      return json(route, registrationSnapshot(state, quantity, attendees));
    }

    if (path.endsWith('/payment-proofs/guest') && method === 'POST') {
      state.guestHeaders.push(request.headers()['x-registration-token'] ?? '');
      state.status = 'proof_submitted';
      return json(route, { imageUrl: 'https://example.test/proof.png' }, 201);
    }
    if (path.endsWith('/payment-proofs') && method === 'POST') {
      state.status = 'proof_submitted';
      return json(route, { imageUrl: 'https://example.test/proof.png' }, 201);
    }

    if (path.endsWith(`/registrations/${REGISTRATION_ID}/attendees`) && method === 'PATCH') {
      state.attendeePatch = request.postDataJSON() as Record<string, unknown>;
      const submittedAttendees = state.attendeePatch.attendees;
      if (Array.isArray(submittedAttendees))
        attendees = submittedAttendees as Array<Record<string, unknown>>;
      state.status = 'pending_approval';
      return json(route, registrationSnapshot(state, quantity, attendees));
    }
    if (
      path.endsWith(`/registrations/${REGISTRATION_ID}/claim-and-complete`) &&
      method === 'PATCH'
    ) {
      state.claimPayload = request.postDataJSON() as Record<string, unknown>;
      const submittedAttendees = state.claimPayload.attendees;
      if (Array.isArray(submittedAttendees))
        attendees = submittedAttendees as Array<Record<string, unknown>>;
      state.status = 'pending_approval';
      return json(route, { referenceNumber: REFERENCE_NUMBER });
    }
    if (path.endsWith(`/registrations/${REGISTRATION_ID}`) && method === 'GET') {
      return json(route, registrationSnapshot(state, quantity, attendees));
    }
    if (path.endsWith('/users/me') && method === 'PATCH') return json(route, { updated: true });

    return json(route, { message: `Unhandled QA API route: ${method} ${path}` }, 501);
  });

  return state;
}

async function installFreeGuestApi(page: Page) {
  const state: { createRequests: number; createPayload?: Record<string, unknown> } = {
    createRequests: 0,
  };

  await page.route(API_PATTERN, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const method = request.method();
    const path = url.pathname;

    if (path.endsWith(`/events/${FREE_EVENT_SLUG}`) && method === 'GET') {
      return json(route, freeEvent);
    }
    if (path.endsWith('/funnel/events')) return json(route, { accepted: true }, 201);
    if (path.endsWith('/registrations/guest') && method === 'POST') {
      state.createRequests += 1;
      state.createPayload = request.postDataJSON() as Record<string, unknown>;
      return json(route, {
        id: FREE_REGISTRATION_ID,
        referenceNumber: 'AXN-QA-FREE-001',
        status: 'pending_approval',
        isFree: true,
        total: 0,
        guestAccessToken: GUEST_TOKEN,
        attendees: state.createPayload.attendees,
      }, 201);
    }
    if (path.endsWith(`/registrations/guest/${FREE_REGISTRATION_ID}`) && method === 'GET') {
      return json(route, {
        id: FREE_REGISTRATION_ID,
        referenceNumber: 'AXN-QA-FREE-001',
        status: 'pending_approval',
        isFree: true,
        attendees: state.createPayload?.attendees ?? [],
      });
    }

    return json(route, { message: `Unhandled QA API route: ${method} ${path}` }, 501);
  });

  return state;
}

async function choosePaymentProof(page: Page) {
  await page.getByLabel('Upload payment proof image').setInputFiles({
    name: 'payment-proof.png',
    mimeType: 'image/png',
    buffer: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    ),
  });
  await page.getByRole('button', { name: 'Upload payment proof', exact: true }).click();
}

async function fillStandardGuestAttendee(page: Page) {
  await page.getByLabel('Email *', { exact: true }).fill('guest@example.com');
  await page.getByLabel('First Name *', { exact: true }).fill('Grace');
  await page.getByLabel('Last Name *', { exact: true }).fill('Tester');
}

async function fillGuestAttendee(
  page: Page,
  index: number,
  attendee: { email: string; firstName: string; lastName: string },
) {
  await page.locator(`#attendee-${index}-guest-email`).fill(attendee.email);
  await page.locator(`#attendee-${index}-guest-first-name`).fill(attendee.firstName);
  await page.locator(`#attendee-${index}-guest-last-name`).fill(attendee.lastName);
}

async function openSubmittedGuestCheckout(page: Page, options: MockCheckoutOptions = {}) {
  await page.addInitScript(
    ({ registrationId, token }) => {
      window.sessionStorage.setItem(`axon_guest_registration_${registrationId}`, token);
    },
    { registrationId: REGISTRATION_ID, token: GUEST_TOKEN },
  );
  const state = await installCheckoutApi(page, { ...options, beginWithProofSubmitted: true });
  await page.goto(
    `/events/${EVENT_SLUG}/register?registrationId=${REGISTRATION_ID}&tierId=${TIER_ID}&qty=${options.quantity ?? 1}&guest=1`,
  );
  await expect(page.getByRole('heading', { name: 'Payment proof received' })).toBeVisible();
  return state;
}

test.describe('Critical checkout journeys', () => {
  test('@critical free guest checkout creates no registration until complete attendee details are submitted', async ({
    page,
    diagnostics,
  }) => {
    const state = await installFreeGuestApi(page);

    await page.goto(`/events/${FREE_EVENT_SLUG}/register?tierId=${FREE_TIER_ID}&qty=1`);
    await expect(page.getByRole('heading', { name: 'Choose how to continue' })).toBeVisible();
    await expect(page.getByLabel('Email address')).toHaveCount(0);
    expect(state.createRequests).toBe(0);

    await page.getByRole('button', { name: /Continue as guest/i }).click();
    await expect(page.getByRole('heading', { name: /Attendee 1/i })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Payment proof received' })).toHaveCount(0);
    expect(state.createRequests).toBe(0);

    await fillStandardGuestAttendee(page);
    await page.getByRole('button', { name: 'Confirm My Registration — Free' }).click();

    await expect(page).toHaveURL(/register\/complete\?.*scenario=guest/);
    await expect(page.getByRole('heading', { name: 'Registration submitted' })).toBeVisible();
    expect(state.createRequests).toBe(1);
    expect(state.createPayload).toMatchObject({
      eventId: FREE_EVENT_ID,
      tierId: FREE_TIER_ID,
      guestEmail: 'guest@example.com',
      accountConsent: false,
      attendees: [{ firstName: 'Grace', lastName: 'Tester', email: 'guest@example.com' }],
    });
    expectNoBrowserFailures(diagnostics);
  });

  test('@critical paid guest checkout is payment-first, OTP-locked, and stores only transaction data', async ({
    page,
    diagnostics,
  }) => {
    const state = await installCheckoutApi(page);

    await page.goto(`/events/${EVENT_SLUG}/register?tierId=${TIER_ID}&qty=1`);
    await expect(page).toHaveURL(new RegExp(`/register/payment/${REGISTRATION_ID}$`));
    await expect(page.getByRole('navigation', { name: 'Checkout progress' })).toContainText(
      'Payment & Proof',
    );
    await expect(page.getByRole('heading', { name: 'Complete Your Payment' })).toBeVisible();
    await expect(page.getByText('₱1,150')).toBeVisible();
    await expect(page.getByText('GCash', { exact: true })).toBeVisible();
    await expect(page.getByText('09170000000', { exact: true })).toBeVisible();
    await expect(page.getByAltText('GCash QR Code')).toHaveCount(0);
    await expect(page.getByText(/ask for the attendee details/i)).toBeVisible();

    await choosePaymentProof(page);

    await expect(page.getByRole('heading', { name: 'Payment proof received' })).toBeVisible();
    await expect(page.getByRole('button', { name: /Continue as Guest/i })).toBeVisible();
    await expect(page.getByText(/No Axon account or profile will be created/i)).toBeVisible();
    await page.getByRole('button', { name: /Continue as Guest/i }).click();

    await expect(page.getByRole('heading', { name: /Attendee 1/i })).toBeVisible();
    await expect(page.locator('form input:not([type="hidden"])')).toHaveCount(3);
    await fillStandardGuestAttendee(page);
    await page.getByRole('button', { name: 'Review Transaction Details' }).click();

    await expect(page.getByRole('heading', { name: 'Order Summary' })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Attendee Details' })).toBeVisible();
    await expect(page.getByText('Grace Tester')).toBeVisible();
    await expect(page.getByText(/without creating an account/i)).toBeVisible();
    await page.getByRole('button', { name: 'Confirm and Send My Code' }).click();

    await expect(page.getByRole('heading', { name: 'Confirm your email' })).toBeVisible();
    expect(state.confirmationCodeRequests).toBe(1);
    await page.getByLabel('Six-digit confirmation code').fill('123456');

    await expect(page).toHaveURL(/register\/complete\?/);
    await expect(page.getByRole('heading', { name: 'Transaction submitted' })).toBeVisible();
    await expect(page.getByText(/within 1–2 business days/i)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Create or connect account' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Skip for now' })).toBeVisible();

    const submittedAttendees = state.confirmPayload?.attendees as Array<Record<string, unknown>>;
    expect(submittedAttendees).toEqual([
      { firstName: 'Grace', lastName: 'Tester', email: 'guest@example.com' },
    ]);
    expect(state.guestHeaders).not.toContain('');
    expectNoBrowserFailures(diagnostics);
  });

  test('@critical guest duplicate protection blocks confirmation before sending an OTP', async ({
    page,
    diagnostics,
  }) => {
    const state = await openSubmittedGuestCheckout(page, { duplicateConflict: true });
    await page.getByRole('button', { name: /Continue as Guest/i }).click();
    await fillStandardGuestAttendee(page);
    await page.getByRole('button', { name: 'Review Transaction Details' }).click();
    await page.getByRole('button', { name: 'Confirm and Send My Code' }).click();

    const dialog = page.getByRole('dialog', { name: /Registration protected/i });
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(/limits bulk purchasing by scalpers/i);
    await expect(dialog).toContainText('G*** T***');
    await expect(dialog).toContainText('AXN-****-0042');
    await expect(dialog).not.toContainText('guest@example.com');
    expect(state.confirmationCodeRequests).toBe(0);
    expectNoBrowserFailures(diagnostics);
  });

  test('@critical paid guest bulk checkout collects exactly three transaction fields per attendee', async ({
    page,
    diagnostics,
  }) => {
    const state = await openSubmittedGuestCheckout(page, { quantity: 2 });
    await page.getByRole('button', { name: /Continue as Guest/i }).click();

    await expect(page.getByText(/every ticket receives its own named QR code/i)).toBeVisible();
    await expect(page.getByRole('heading', { name: /Attendee 1/i })).toBeVisible();
    await expect(page.getByRole('heading', { name: /Attendee 2/i })).toBeVisible();
    await expect(page.locator('form input:not([type="hidden"])')).toHaveCount(6);

    await fillGuestAttendee(page, 1, {
      email: 'lead@example.com',
      firstName: 'Lead',
      lastName: 'Registrant',
    });
    await fillGuestAttendee(page, 2, {
      email: 'friend@example.com',
      firstName: 'Second',
      lastName: 'Attendee',
    });
    await page.getByRole('button', { name: 'Review Transaction Details' }).click();
    await expect(page.getByText('Lead Registrant')).toBeVisible();
    await expect(page.getByText('Second Attendee')).toBeVisible();
    await page.getByRole('button', { name: 'Confirm and Send My Code' }).click();
    await page.getByLabel('Six-digit confirmation code').fill('123456');

    await expect(page).toHaveURL(/register\/complete\?/);
    const submittedAttendees = state.confirmPayload?.attendees as Array<Record<string, unknown>>;
    expect(submittedAttendees).toEqual([
      { firstName: 'Lead', lastName: 'Registrant', email: 'lead@example.com' },
      { firstName: 'Second', lastName: 'Attendee', email: 'friend@example.com' },
    ]);
    expect(state.confirmationCodeRequests).toBe(1);
    expectNoBrowserFailures(diagnostics);
  });

  test('@critical guest OTP failure keeps the transaction unlocked and allows a valid retry', async ({
    page,
    diagnostics,
  }) => {
    const state = await openSubmittedGuestCheckout(page, { rejectFirstOtp: true });
    await page.getByRole('button', { name: /Continue as Guest/i }).click();
    await fillStandardGuestAttendee(page);
    await page.getByRole('button', { name: 'Review Transaction Details' }).click();
    await page.getByRole('button', { name: 'Confirm and Send My Code' }).click();

    await page.getByLabel('Six-digit confirmation code').fill('000000');
    await expect(page.getByRole('alert').filter({ hasText: 'Incorrect code' })).toContainText(
      'Incorrect code',
    );
    await expect(page).not.toHaveURL(/register\/complete/);
    await page.getByLabel('Six-digit confirmation code').fill('123456');

    await expect(page).toHaveURL(/register\/complete\?/);
    expect(state.rejectedOtpAttempts).toBe(1);
    // Chromium reports an expected HTTP 400 response as a console error. The
    // UI assertion above proves that this response was handled, so remove only
    // that known diagnostic before enforcing the no-unhandled-errors guard.
    const handledBadRequest = diagnostics.consoleErrors.findIndex((message) =>
      message.includes('400 (Bad Request)'),
    );
    if (handledBadRequest >= 0) diagnostics.consoleErrors.splice(handledBadRequest, 1);
    expectNoBrowserFailures(diagnostics);
  });

  test('@critical logged-in single-ticket checkout skips attendee entry and does not request another OTP', async ({
    page,
    diagnostics,
  }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem('axon_tickets_rt', 'qa-refresh-token');
      window.localStorage.setItem('axon_tickets_portal', 'customer');
    });
    const state = await installCheckoutApi(page, { authenticated: true });

    await page.goto(`/events/${EVENT_SLUG}/register/payment/${REGISTRATION_ID}`);
    await expect(page.getByRole('heading', { name: 'Complete Your Payment' })).toBeVisible();
    await choosePaymentProof(page);

    const progress = page.getByRole('navigation', { name: 'Checkout progress' });
    await expect(progress).toContainText('Payment & Proof');
    await expect(progress).toContainText('Confirmation');
    await expect(progress).not.toContainText('Attendee Details');
    await expect(page.getByRole('heading', { name: 'Registrant Details' })).toBeVisible();
    await expect(page.getByText('Ada Lovelace')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Confirm Transaction' })).toBeVisible();
    await expect(page.getByLabel('Six-digit confirmation code')).toHaveCount(0);

    await page.getByRole('button', { name: 'Confirm Transaction' }).click();
    await expect(page).toHaveURL(/register\/complete\?/);
    await expect(page.getByRole('heading', { name: 'Transaction submitted' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'View My Registration' })).toBeVisible();
    expect(state.confirmationCodeRequests).toBe(0);
    expect(state.attendeePatch).toBeDefined();
    expectNoBrowserFailures(diagnostics);
  });

  test('@critical logged-in bulk checkout keeps attendee entry and never requests another OTP', async ({
    page,
    diagnostics,
  }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem('axon_tickets_rt', 'qa-refresh-token');
      window.localStorage.setItem('axon_tickets_portal', 'customer');
    });
    const state = await installCheckoutApi(page, { authenticated: true, quantity: 2 });

    await page.goto(`/events/${EVENT_SLUG}/register/payment/${REGISTRATION_ID}?qty=2`);
    await choosePaymentProof(page);

    const progress = page.getByRole('navigation', { name: 'Checkout progress' });
    await expect(progress).toContainText('Payment & Proof');
    await expect(progress).toContainText('Attendee Details');
    await expect(progress).toContainText('Confirmation');
    await expect(page.getByText(/every ticket receives its own named QR code/i)).toBeVisible();

    const attendeeCards = page
      .locator('form')
      .locator('div.rounded-2xl')
      .filter({ has: page.locator('h3') });
    const secondCard = attendeeCards.filter({ hasText: 'Attendee 2' });
    const secondInputs = secondCard.locator('input');
    await secondInputs.nth(0).fill('Second');
    await secondInputs.nth(1).fill('Attendee');
    await secondInputs.nth(2).fill('friend@example.com');
    await secondInputs.nth(3).fill('friend@example.com');
    await secondInputs.nth(4).fill('+639181234567');

    await page.getByRole('button', { name: 'Review Transaction Details' }).click();
    await expect(page.getByText('Ada Lovelace')).toBeVisible();
    await expect(page.getByText('Second Attendee')).toBeVisible();
    await page.getByRole('button', { name: 'Confirm Transaction' }).click();

    await expect(page).toHaveURL(/register\/complete\?/);
    expect(state.confirmationCodeRequests).toBe(0);
    expect(state.attendeePatch?.attendees).toHaveLength(2);
    expectNoBrowserFailures(diagnostics);
  });

  test('@critical account checkout verifies at final confirmation before linking the order', async ({
    page,
    diagnostics,
  }) => {
    const state = await openSubmittedGuestCheckout(page);
    await page.getByRole('button', { name: /Sign In or Activate an Account/i }).click();

    await expect(page.getByText(/checks and links this email only after/i)).toBeVisible();
    const form = page.locator('form');
    const accountInputs = form.locator('input');
    await accountInputs.nth(0).fill('account@example.com');
    await accountInputs.nth(1).fill('account@example.com');
    await accountInputs.nth(2).fill('Katherine');
    await accountInputs.nth(3).fill('Johnson');
    await accountInputs.nth(4).fill('+639171234567');

    await page.getByRole('button', { name: 'Review Transaction Details' }).click();
    await expect(page.getByText('Katherine Johnson')).toBeVisible();
    await page.getByRole('button', { name: 'Confirm and Send My Code' }).click();
    await expect(page.getByRole('heading', { name: 'Confirm your email' })).toBeVisible();
    expect(state.accessCodeRequests).toBe(1);
    expect(state.claimPayload).toBeUndefined();

    await page.getByLabel('Six-digit confirmation code').fill('123456');
    await expect(page).toHaveURL(/scenario=account/);
    expect(state.accessCodeVerifications).toBe(1);
    expect(state.claimPayload?.attendees).toHaveLength(1);
    expectNoBrowserFailures(diagnostics);
  });

  test('@critical logged-out bulk account checkout verifies once and links every named ticket recipient', async ({
    page,
    diagnostics,
  }) => {
    const state = await openSubmittedGuestCheckout(page, { quantity: 2 });
    await page.getByRole('button', { name: /Sign In or Activate an Account/i }).click();

    await expect(page.getByText(/every ticket receives its own named QR code/i)).toBeVisible();
    const attendeeCards = page.locator('form').locator('div.rounded-2xl').filter({ has: page.locator('h3') });
    const leadInputs = attendeeCards.filter({ hasText: 'Attendee 1' }).locator('input');
    const secondInputs = attendeeCards.filter({ hasText: 'Attendee 2' }).locator('input');
    await leadInputs.nth(0).fill('account@example.com');
    await leadInputs.nth(1).fill('account@example.com');
    await leadInputs.nth(2).fill('Katherine');
    await leadInputs.nth(3).fill('Johnson');
    await leadInputs.nth(4).fill('+639171234567');
    await secondInputs.nth(0).fill('Dorothy');
    await secondInputs.nth(1).fill('Vaughan');
    await secondInputs.nth(2).fill('dorothy@example.com');
    await secondInputs.nth(3).fill('dorothy@example.com');
    await secondInputs.nth(4).fill('+639181234567');

    await page.getByRole('button', { name: 'Review Transaction Details' }).click();
    await expect(page.getByText('Katherine Johnson')).toBeVisible();
    await expect(page.getByText('Dorothy Vaughan')).toBeVisible();
    await page.getByRole('button', { name: 'Confirm and Send My Code' }).click();
    await expect.poll(() => state.accessCodeRequests).toBe(1);
    expect(state.claimPayload).toBeUndefined();
    await page.getByLabel('Six-digit confirmation code').fill('123456');

    await expect(page).toHaveURL(/scenario=account/);
    expect(state.accessCodeVerifications).toBe(1);
    expect(state.claimPayload?.attendees).toEqual([
      expect.objectContaining({ firstName: 'Katherine', lastName: 'Johnson', email: 'account@example.com' }),
      expect.objectContaining({ firstName: 'Dorothy', lastName: 'Vaughan', email: 'dorothy@example.com' }),
    ]);
    expectNoBrowserFailures(diagnostics);
  });
});

// Dec 2026: buyers paid inside the Facebook/Messenger app, a full-screen popup sent them to Safari,
// and Safari could not open the order (its key stays in the tab where checkout started).
// Spec: docs/specs/in-app-lost-order.md (changes 1 and 2).
const FACEBOOK_IN_APP_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/22H20 [FBAN/FBIOS;FBAV/500.0.0.0;FBBV/1;FBDV/iPhone14,5;FBMD/iPhone;FBSN/iOS;FBSV/18.7;FBSS/3;FBCR/;FBID/phone;FBLC/en_US;FBOP/5]';

async function recordFunnelBodies(page: Page) {
  const bodies: Array<Record<string, unknown>> = [];
  await page.route('**/api/v1/funnel/events', async (route) => {
    try {
      bodies.push(route.request().postDataJSON() as Record<string, unknown>);
    } catch {
      /* ignore unreadable analytics bodies */
    }
    await json(route, { accepted: true }, 201);
  });
  return bodies;
}

async function withOrganizer(page: Page) {
  await page.route(`**/api/v1/events/${EVENT_SLUG}`, (route) =>
    json(route, { ...event, organizerName: 'QA Organizer', organizerSlug: 'qa-organizer' }),
  );
}

test.describe('In-app browser checkout stays in the app', () => {
  test.use({ userAgent: FACEBOOK_IN_APP_UA });

  test('@critical in-app buyer sees a small stay-here note, never the open-in-browser popup, and finishes', async ({
    page,
    diagnostics,
  }) => {
    const state = await installCheckoutApi(page);

    await page.goto(`/events/${EVENT_SLUG}/register?tierId=${TIER_ID}&qty=1`);
    await expect(page).toHaveURL(new RegExp(`/register/payment/${REGISTRATION_ID}$`));
    await expect(page.getByRole('heading', { name: 'Complete Your Payment' })).toBeVisible();
    await expect(page.getByTestId('stay-in-app-note')).toBeVisible();
    await expect(page.getByText('Open in your browser first')).toHaveCount(0);

    await choosePaymentProof(page);
    await expect(page.getByRole('heading', { name: 'Payment proof received' })).toBeVisible();
    await expect(page.getByTestId('stay-in-app-note')).toBeVisible();
    await expect(page.getByText('Open in your browser first')).toHaveCount(0);
    await page.getByRole('button', { name: /Continue as Guest/i }).click();

    // Attendee-details step: the note is still there and nothing covers the form.
    await expect(page.locator('#attendee-1-guest-email')).toBeVisible();
    await expect(page.getByTestId('stay-in-app-note')).toBeVisible();
    await expect(page.getByText('Open in your browser first')).toHaveCount(0);
    await fillStandardGuestAttendee(page);
    await page.getByRole('button', { name: 'Review Transaction Details' }).click();
    await page.getByRole('button', { name: 'Confirm and Send My Code' }).click();
    await expect(page.getByRole('heading', { name: 'Confirm your email' })).toBeVisible();
    expect(state.confirmationCodeRequests).toBe(1);
    await page.getByLabel('Six-digit confirmation code').fill('123456');

    await expect(page).toHaveURL(/register\/complete\?/);
    await expect(page.getByRole('heading', { name: 'Transaction submitted' })).toBeVisible();
    expect(state.guestHeaders).not.toContain('');
    expectNoBrowserFailures(diagnostics);
  });
});

test.describe('A paid order opened in another browser says so instead of showing a new form', () => {
  test('@critical guest order without its key shows "in another app", no attendee form and no code request', async ({
    page,
    diagnostics,
  }) => {
    const state = await installCheckoutApi(page, { quantity: 2, beginWithProofSubmitted: true });
    await withOrganizer(page);
    const funnel = await recordFunnelBodies(page);

    // No sessionStorage key: this is the browser the buyer switched to after paying.
    await page.goto(
      `/events/${EVENT_SLUG}/register?registrationId=${REGISTRATION_ID}&tierId=${TIER_ID}&qty=2&guest=1`,
    );

    await expect(page.getByTestId('order-not-open-here')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Your order is in another app' })).toBeVisible();
    await expect(page.getByText("Already paid? Don't pay again.")).toBeVisible();
    await expect(page.getByTestId('order-not-open-contact')).toHaveAttribute(
      'href',
      '/organizers/qa-organizer#official-links',
    );
    await expect(page.getByTestId('order-not-open-contact')).toHaveText('Contact QA Organizer');
    await expect(page.getByTestId('order-not-open-back')).toHaveAttribute('href', `/events/${EVENT_SLUG}`);

    await expect(page.getByRole('heading', { name: 'Choose how to continue' })).toHaveCount(0);
    await expect(page.locator('#attendee-1-guest-email')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Continue as guest/i })).toHaveCount(0);
    await expect(page.getByTestId('stay-in-app-note')).toHaveCount(0);
    await expect(page.getByText('₱')).toHaveCount(0);
    await expect(page.getByRole('navigation', { name: 'Checkout progress' })).toHaveCount(0);
    expect(state.confirmationCodeRequests).toBe(0);
    expect(state.codeRequestAttempts).toBe(0);

    await expect
      .poll(() => funnel.filter((b) => (b.metadata as Record<string, unknown>)?.reason === 'key_missing').length)
      .toBe(1);
    const tracked = funnel.find((b) => (b.metadata as Record<string, unknown>)?.reason === 'key_missing');
    expect(tracked).toMatchObject({
      step: 'details_step_unavailable',
      status: 'blocked',
      metadata: { where: 'register', reason: 'key_missing', guestLink: true },
    });
    // Still once after the page settles.
    await page.waitForTimeout(500);
    expect(funnel.filter((b) => (b.metadata as Record<string, unknown>)?.reason === 'key_missing')).toHaveLength(1);
    expectNoBrowserFailures(diagnostics);
  });

  test('@critical guest order without its key and no organizer page points the buyer to where they found the event', async ({
    page,
    diagnostics,
  }) => {
    await installCheckoutApi(page, { beginWithProofSubmitted: true });

    await page.goto(
      `/events/${EVENT_SLUG}/register?registrationId=${REGISTRATION_ID}&tierId=${TIER_ID}&qty=1&guest=1`,
    );

    await expect(page.getByTestId('order-not-open-here')).toBeVisible();
    await expect(page.getByText(/Use the page or post where you first found this event/)).toBeVisible();
    await expect(page.getByTestId('order-not-open-contact')).toHaveCount(0);
    await expect(page.getByTestId('order-not-open-back')).toBeVisible();
    expectNoBrowserFailures(diagnostics);
  });

  test('@critical guest order for a tier that is hidden by now still says "in another app" (no silent redirect, no price)', async ({
    page,
    diagnostics,
  }) => {
    await installCheckoutApi(page, { quantity: 2, beginWithProofSubmitted: true });
    // The organizer hid the buyer's tier after they paid: the public event lists no tiers.
    await page.route(`**/api/v1/events/${EVENT_SLUG}`, (route) => json(route, { ...event, tiers: [] }));

    await page.goto(
      `/events/${EVENT_SLUG}/register?registrationId=${REGISTRATION_ID}&tierId=${TIER_ID}&qty=2&guest=1`,
    );

    await expect(page.getByTestId('order-not-open-here')).toBeVisible();
    await expect(page).toHaveURL(/\/register\?registrationId=/);
    await expect(page.getByText("Already paid? Don't pay again.")).toBeVisible();
    // Nothing about the order is known here, so no tier, price or checkout steps are shown.
    await expect(page.getByText('₱')).toHaveCount(0);
    await expect(page.getByRole('navigation', { name: 'Checkout progress' })).toHaveCount(0);
    expectNoBrowserFailures(diagnostics);
  });

  test('@critical account order opened signed out asks the buyer to sign in and come back', async ({
    page,
    diagnostics,
  }) => {
    const state = await installCheckoutApi(page, { beginWithProofSubmitted: true });

    await page.goto(`/events/${EVENT_SLUG}/register?registrationId=${REGISTRATION_ID}&tierId=${TIER_ID}&qty=1`);

    await expect(page.getByTestId('order-sign-in-needed')).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Sign in to continue' })).toBeVisible();
    await expect(page.getByText("Already paid? Don't pay again.")).toBeVisible();
    await expect(page.locator('#attendee-1-guest-email')).toHaveCount(0);
    expect(state.confirmationCodeRequests).toBe(0);

    await page.getByTestId('order-sign-in').click();
    await expect(page).toHaveURL(/\/auth\/access\?redirect=/);
    const redirect = new URL(page.url()).searchParams.get('redirect') ?? '';
    expect(redirect).toContain(`/events/${EVENT_SLUG}/register`);
    expect(redirect).toContain(`registrationId=${REGISTRATION_ID}`);
    expectNoBrowserFailures(diagnostics);
  });

  test('@critical the same order with its key still opens normally (no "another app" screen)', async ({
    page,
    diagnostics,
  }) => {
    await openSubmittedGuestCheckout(page);
    await expect(page.getByTestId('order-not-open-here')).toHaveCount(0);
    await expect(page.getByTestId('order-sign-in-needed')).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Continue as Guest/i })).toBeVisible();
    expectNoBrowserFailures(diagnostics);
  });

  // Dec 2026: an ownership link sent to the email of an account that already had an order for the
  // event failed with "already on another account". Spec: docs/specs/stuck-order-prevention.md.
  test('@critical an ownership link for an account that already has an order for the event explains what to do', async ({
    page,
    diagnostics,
  }) => {
    await page.addInitScript(() => {
      window.localStorage.setItem('axon_tickets_rt', 'qa-refresh-token');
      window.localStorage.setItem('axon_tickets_portal', 'customer');
    });
    await installCheckoutApi(page, { authenticated: true });
    const claims: string[] = [];
    await page.route('**/api/v1/registrations/claim-ownership-link', (route) => {
      claims.push((route.request().postDataJSON() as { token: string }).token);
      return json(
        route,
        {
          statusCode: 409,
          message: "Your account already has an order for this event, so this order can't be added to it.",
          code: 'OWNERSHIP_LINK_ACCOUNT_HAS_ORDER',
        },
        409,
      );
    });

    const token = 'B'.repeat(43);
    await page.goto(`/claim-order#t=${token}`);
    const card = page.getByTestId('claim-has-order');
    await expect(card).toContainText('Your account already has an order for this event');
    await expect(card).toContainText('ada@example.com');
    await expect(card).toContainText("Don't pay again");
    await expect(card).toContainText('different email address you own');
    await expect(card).toContainText("If you don't have another email address, message the organizer");
    await expect(page.getByTestId('claim-taken')).toHaveCount(0);
    // Focus moves to the result, and the secret is not kept in this browser (it cannot work here).
    await expect(page.getByLabel('Order status')).toBeFocused();
    expect(await page.evaluate(() => window.sessionStorage.getItem('axon_claim_fragment'))).toBeNull();
    expect(page.url()).not.toContain(token);
    expect(claims).toEqual([token]);
    diagnostics.consoleErrors = diagnostics.consoleErrors.filter((message) => !message.includes('409 (Conflict)'));
    expectNoBrowserFailures(diagnostics);
  });
});

async function fillAccountLead(page: Page) {
  const accountInputs = page.locator('form').locator('input');
  await accountInputs.nth(0).fill('account@example.com');
  await accountInputs.nth(1).fill('account@example.com');
  await accountInputs.nth(2).fill('Katherine');
  await accountInputs.nth(3).fill('Johnson');
  await accountInputs.nth(4).fill('+639171234567');
}

// Next.js keeps an empty role="alert" route announcer on every page, so "no error shown" means no
// alert that carries text.

/**
 * Chromium logs a handled HTTP 400 as a console error. Tests that deliberately make the API
 * refuse a request drop only those lines before the no-unhandled-errors guard runs.
 */
function dropHandledBadRequests(diagnostics: { consoleErrors: string[] }) {
  diagnostics.consoleErrors = diagnostics.consoleErrors.filter(
    (message) => !message.includes('400 (Bad Request)'),
  );
}

async function openGuestReview(page: Page, options: MockCheckoutOptions = {}) {
  const state = await openSubmittedGuestCheckout(page, options);
  await page.getByRole('button', { name: /Continue as Guest/i }).click();
  if ((options.quantity ?? 1) > 1) {
    await fillGuestAttendee(page, 1, { email: 'lead@example.com', firstName: 'Lead', lastName: 'Registrant' });
    await fillGuestAttendee(page, 2, { email: 'friend@example.com', firstName: 'Second', lastName: 'Attendee' });
  } else {
    await fillStandardGuestAttendee(page);
  }
  await page.getByRole('button', { name: 'Review Transaction Details' }).click();
  await expect(page.getByRole('heading', { name: 'Order Summary' })).toBeVisible();
  return state;
}

test.describe('Confirmation code cooldown on every checkout path', () => {
  test('@critical guest review names the address the code goes to', async ({ page, diagnostics }) => {
    await openGuestReview(page, { quantity: 2 });
    await expect(page.getByTestId('code-recipient')).toContainText('lead@example.com');
    await expect(page.getByTestId('code-recipient')).toContainText('Attendee 1');
    expectNoBrowserFailures(diagnostics);
  });

  test('@critical guest asked too soon sees a countdown, not a stale red error, and nothing is sent while it runs', async ({
    page,
    diagnostics,
  }) => {
    const state = await openGuestReview(page, {
      quantity: 2,
      cooldownOnCodeRequest: { retryAfterSeconds: 30, codeActive: false },
    });
    await page.getByRole('button', { name: 'Confirm and Send My Code' }).click();

    await expect(page.getByTestId('code-wait')).toContainText(/ask for a new code in (29|30)s/i);
    await expect(page.getByRole('button', { name: /Send a new code in (29|30)s/ })).toBeDisabled();
    await expect(page.getByRole('alert').filter({ hasText: /\S/ })).toHaveCount(0);
    await expect(page.getByText(/Please wait \d+ seconds/)).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Confirm your email' })).toHaveCount(0);
    expect(state.codeRequestAttempts).toBe(1);
    expect(state.confirmationCodeRequests).toBe(0);

    dropHandledBadRequests(diagnostics);
    expectNoBrowserFailures(diagnostics);
  });

  test('@critical guest wait lifts by itself when the countdown ends', async ({ page, diagnostics }) => {
    const state = await openGuestReview(page, {
      cooldownOnCodeRequest: { retryAfterSeconds: 2, codeActive: false },
    });
    await page.getByRole('button', { name: 'Confirm and Send My Code' }).click();
    await expect(page.getByTestId('code-wait')).toBeVisible();

    await expect(page.getByTestId('code-wait')).toHaveCount(0, { timeout: 6000 });
    const confirm = page.getByRole('button', { name: 'Confirm and Send My Code' });
    await expect(confirm).toBeEnabled();
    await confirm.click();
    await expect(page.getByRole('heading', { name: 'Confirm your email' })).toBeVisible();
    expect(state.confirmationCodeRequests).toBe(1);
    expect(state.codeRequestAttempts).toBe(2);

    dropHandledBadRequests(diagnostics);
    expectNoBrowserFailures(diagnostics);
  });

  test('@critical guest who corrects the lead email can send straight away', async ({ page, diagnostics }) => {
    const state = await openGuestReview(page, {
      cooldownOnCodeRequest: { retryAfterSeconds: 60, codeActive: false },
    });
    await page.getByRole('button', { name: 'Confirm and Send My Code' }).click();
    await expect(page.getByTestId('code-wait')).toBeVisible();

    await page.getByRole('button', { name: 'Edit details' }).click();
    await page.getByLabel('Email *', { exact: true }).fill('corrected@example.com');
    await page.getByRole('button', { name: 'Review Transaction Details' }).click();

    await expect(page.getByTestId('code-recipient')).toContainText('corrected@example.com');
    await expect(page.getByTestId('code-wait')).toHaveCount(0);
    await page.getByRole('button', { name: 'Confirm and Send My Code' }).click();
    await expect(page.getByRole('heading', { name: 'Confirm your email' })).toBeVisible();
    expect(state.codeRequestEmails).toEqual(['guest@example.com', 'corrected@example.com']);
    expect(state.confirmationCodeRequests).toBe(1);

    dropHandledBadRequests(diagnostics);
    expectNoBrowserFailures(diagnostics);
  });

  test('@critical guest whose earlier code is still valid goes straight to entering it', async ({
    page,
    diagnostics,
  }) => {
    const state = await openGuestReview(page, {
      quantity: 2,
      cooldownOnCodeRequest: { retryAfterSeconds: 45, codeActive: true },
    });
    await page.getByRole('button', { name: 'Confirm and Send My Code' }).click();

    await expect(page.getByRole('heading', { name: 'Confirm your email' })).toBeVisible();
    await expect(page.getByTestId('otp-notice')).toContainText(/already sent to this address/i);
    await expect(page.getByText(/check your spam folder/i)).toBeVisible();
    await expect(page.getByRole('alert').filter({ hasText: /\S/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: /Send a new code in \d+s/ })).toBeDisabled();

    await page.getByLabel('Six-digit confirmation code').fill('123456');
    await expect(page).toHaveURL(/register\/complete\?/);
    expect(state.confirmPayload?.attendees).toHaveLength(2);
    expect(state.confirmationCodeRequests).toBe(0);

    dropHandledBadRequests(diagnostics);
    expectNoBrowserFailures(diagnostics);
  });

  test('@critical guest who steps back from the code screen can return to the code already sent', async ({
    page,
    diagnostics,
  }) => {
    const state = await openGuestReview(page, { quantity: 2 });
    await page.getByRole('button', { name: 'Confirm and Send My Code' }).click();
    await expect(page.getByRole('heading', { name: 'Confirm your email' })).toBeVisible();
    await expect(page.getByText(/check your spam folder/i)).toBeVisible();

    await page.getByRole('button', { name: /Back to review/ }).click();
    await expect(page.getByTestId('code-wait')).toContainText(/code we already sent still works/i);
    await expect(page.getByRole('button', { name: /Send a new code in \d+s/ })).toBeDisabled();

    await page.getByTestId('use-sent-code').click();
    await expect(page.getByRole('heading', { name: 'Confirm your email' })).toBeVisible();
    await page.getByLabel('Six-digit confirmation code').fill('123456');
    await expect(page).toHaveURL(/register\/complete\?/);
    expect(state.codeRequestAttempts).toBe(1);
    expect(state.confirmationCodeRequests).toBe(1);
    expectNoBrowserFailures(diagnostics);
  });

  test('@critical account path asked too soon shows the countdown and sends nothing more', async ({
    page,
    diagnostics,
  }) => {
    const state = await openSubmittedGuestCheckout(page, {
      cooldownOnCodeRequest: { retryAfterSeconds: 30, codeActive: false },
    });
    await page.getByRole('button', { name: /Sign In or Activate an Account/i }).click();
    await fillAccountLead(page);
    await page.getByRole('button', { name: 'Review Transaction Details' }).click();
    await expect(page.getByTestId('code-recipient')).toContainText('account@example.com');
    await page.getByRole('button', { name: 'Confirm and Send My Code' }).click();

    await expect(page.getByTestId('code-wait')).toContainText(/ask for a new code in (29|30)s/i);
    await expect(page.getByRole('button', { name: /Send a new code in (29|30)s/ })).toBeDisabled();
    await expect(page.getByRole('alert').filter({ hasText: /\S/ })).toHaveCount(0);
    expect(state.codeRequestAttempts).toBe(1);
    expect(state.accessCodeRequests).toBe(0);

    dropHandledBadRequests(diagnostics);
    expectNoBrowserFailures(diagnostics);
  });

  test('@critical account path whose earlier code is still valid carries on to the code step and links the order', async ({
    page,
    diagnostics,
  }) => {
    const state = await openSubmittedGuestCheckout(page, {
      cooldownOnCodeRequest: { retryAfterSeconds: 45, codeActive: true },
    });
    await page.getByRole('button', { name: /Sign In or Activate an Account/i }).click();
    await fillAccountLead(page);
    await page.getByRole('button', { name: 'Review Transaction Details' }).click();
    await page.getByRole('button', { name: 'Confirm and Send My Code' }).click();

    await expect(page.getByRole('heading', { name: 'Confirm your email' })).toBeVisible();
    await expect(page.getByTestId('otp-notice')).toContainText(/already sent to this address/i);
    await page.getByLabel('Six-digit confirmation code').fill('123456');

    await expect(page).toHaveURL(/scenario=account/);
    expect(state.accessCodeVerifications).toBe(1);
    expect(state.claimPayload?.attendees).toHaveLength(1);

    dropHandledBadRequests(diagnostics);
    expectNoBrowserFailures(diagnostics);
  });
});

test('@smoke customer login opens the merged email-first OTP screen', async ({
  page,
  diagnostics,
}) => {
  await page.goto('/auth/login?redirect=/account/tickets');

  await expect(page).toHaveURL(/\/auth\/access\?redirect=%2Faccount%2Ftickets/);
  await expect(page.getByRole('heading', { name: 'Enter Email' })).toBeVisible();
  await expect(page.getByLabel('Email address')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send my code' })).toBeDisabled();
  await expect(page.getByText(/new or returning, it works the same way/i)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Terms & Conditions' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Privacy Policy' })).toBeVisible();
  expectNoBrowserFailures(diagnostics);
});
