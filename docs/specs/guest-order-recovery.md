# Design Spec — Guest Order Recovery (never strand a paid order)

Status: **Rev 3, built** (branch `feat/guest-order-recovery`). Date: 2026-11-29. Replaces the R1/R2/R3 draft of 2026-11-20 (contact-first was dropped in favour of details-first, below).
Builds on: `checkout-dead-end-and-incomplete-orders.md` (Release 1) and `guest-checkout-hold-and-resume-link.md`.
Privacy note: this document contains no customer names, emails, order references or exact timestamps. Keep it that way (repo is public).

## 1. Problem

A guest who pays can end up with an order nobody can open or finish. Two incidents in November 2026 had the same root cause:

1. **Order A** (paid ₱1,050, two tickets): the buyer paid, then lost the browser tab before entering details. The order had no owner and no email. It needed a manual database fix.
2. **Order B** (₱550, one ticket): the organizer rejected the screenshot (amount did not match). The rejection email's button opens `/registrations/{id}`, an account-only page. The buyer signed up with the same email and got "Registration not found", because a guest order has no owner. It needed a manual database fix too. **Every** rejected guest order hit this, in any browser.

Order B also showed a second, separate problem: **the event page's "Total" left out the ₱50 service fee** (Balcony ₱500 showed "Total ₱500"; the payment page asked for ₱550). The buyer sent ₱500.

### Root cause (verified in code)
- A guest order has no owner (`user_id` is null). Its only key is a token in the tab's `sessionStorage`. Any later path (email link, sign-in, another browser) cannot reach it.
- Guest checkout takes the money (payment first) before it has the buyer's email.
- `GET /registrations/:id` returns only orders whose `user_id` is the caller; the page shows every failure as "Registration not found".
- The payment-reminder job already skipped guest orders for this exact reason ("This loop's link needs a login"); the rejection email (May 2026, older than guest checkout) never did.

## 2. What was built

| # | Change | Who it helps |
|---|---|---|
| 1 | Event page shows the **real total**: ticket × quantity, **service fee (once per order)**, "Total to pay". The fee comes from the API per tier (`orderFee`, computed by `admissionOrderFee`, the same function checkout uses); the browser only adds the server's numbers. | Everyone paying |
| 2 | **Claim by verified email.** When a signed-in buyer's account email equals the **lead attendee email** of guest orders, those orders are attached to the account. Triggered when they open an order link (order page, payment page, details page) and when "My Events" loads. | Rejected-email buyers (order B), lost-tab buyers after details |
| 3 | **Rejection email by reason.** "Amount does not match" gives the total and asks for the difference (a clearer screenshot would be rejected again). A guest is told to sign in with the order email. Event title, name and reason are now escaped. | Order B |
| 4 | **No dead ends.** The order page says "This order isn't on the account you're signed in with (email)" with "Sign in with a different email"; a network error offers "Try again". "Paid, details missing" shows **Add attendee details**. The "couldn't open" screen gains "Sign in with a different email". | Everyone stuck |
| 5 | **Organizer ownership link** (safety net). On the admin order page of a guest order: "Buyer can't open this order?" → email → one-time link (72 h). The buyer signs in **with that email** and the order is attached. Replaces manual SQL. | Anything unexpected (typo, no email, lost inbox) |
| 6 | **Details-first checkout (pilot, per event).** A guest picks tickets → seats held → **enters details and confirms the email with the code** → payment page (step 2) → upload → done. No "Continue as guest / account" choice. | Order A (no more "paid but no email") |
| 7 | **60-minute rule + 72-hour retention.** The payment window restarts (60 min) when details are confirmed, and the buyer is emailed a payment link that works in any browser. If unpaid, seats are released when the hold ends; the details are **anonymised 72 hours after the hold ended**. | Privacy, late payers |
| 8 | **Late payment.** A hold that **expired** (not a buyer/organizer cancel, not a sale end) can still take a proof within the 72 hours **if seats are free** (same lock and rule as a new order). Otherwise the buyer is told plainly to contact the organizer. | Paid at minute 61 |
| 9 | **Seat re-check on re-upload.** A rejected order no longer counts against the tier; coming back into review now takes its seats again under the tier lock (refused with `SEATS_UNAVAILABLE` if the tier filled). | Prevents overselling |
| 10 | **Never stuck.** Every automatic hand-off (resume page, payment page redirects, post-upload) shows "This is taking longer than usual" with **Refresh** and a direct **Continue** link after 5 s. | Slow phones, in-app browsers |

Signed-in buyers, free events and add-on events keep their current checkout.

## 3. Design decisions

- **D1. No account is created for a guest.** Guest checkout records `accountConsent = false` on purpose and stores the email "as contact only". An order is attached to an account only when the person signs in themselves (their action is the consent; `accountConsent` is then set, as the existing link path already does).
- **D2. Why claiming by email is safe.** Signing in proves control of the inbox (email code). Only orders whose **lead email was itself proven with the guest email code** (audit `GUEST_REGISTRATION_CONFIRMED`, written by every paid guest checkout since July 2026) are claimable, so that inbox already received the order's emails and ticket. Orders whose lead email nobody verified (on-site walk-ins, the legacy `/registrations/guest` path) are never auto-claimed; they use the organizer link. The match is **exact** (`=` on the stored lower-cased email, plus an exact check in code), never `ILIKE`, where `_` and `%` are wildcards (security review: `a_b@x` must not take `a.b@x`'s orders). Unverified accounts claim nothing. Only unowned orders are touched; the owner change and its audit (`REGISTRATION_CLAIMED_BY_EMAIL`) commit in one transaction.
- **D3. Auto-claimable statuses:** proof submitted, pending approval, rejected, verified; a cancelled order only while a late payment is possible. **Never `pending_payment`** (a guest tab may be mid-checkout; claiming would invalidate its token). An order is skipped when the account already has another active registration for the event (one active registration per account per event, as `claimCompletedGuest` already enforces).
- **D4. Ownership link:** 32 random bytes, only a SHA-256 hash is stored (Redis, 72 h), single use (compare-and-delete), a new link replaces the previous one, max 5 per order per day, the signed-in email must equal the address the organizer typed (a mismatch does not use up the link), the account must be verified, and it must not already hold another active registration for the event. Sending needs the **`events.manage`** organizer capability (read-only members cannot). If the order already names a lead email, an organizer can send the link **only to that email**; any other address is a platform-admin decision (typo, lost inbox). Audit `REGISTRATION_OWNERSHIP_LINK_SENT` stores only the email **domain**; `REGISTRATION_OWNERSHIP_LINK_CLAIMED` on use. The secret lives in the URL fragment and is moved out of the address bar before any tracker runs (same as the resume link); the page is no-index, no-referrer, no-store, and disallowed in robots.txt.
- **D5. Details-first is a per-event flag** (`GUEST_DETAILS_FIRST_EVENT_IDS`), empty by default, so production behaviour does not change until an event is listed. Removing the id switches back immediately; nothing to migrate.
- **D6. Details-first reuses the existing pieces in a new order:** guest intent (hold) → existing details form and email-code confirm (now allowed while unpaid, only on a flagged event with a live hold) → existing payment page → existing upload (goes straight to `pending_approval` because details exist). The "we received your transaction" email is sent on upload instead of on details.
- **D7. Late payment is limited** to holds that ended by expiry (audit `REGISTRATION_AUTO_CANCELLED` with a hold-expiry reason; a sale end writes the same action with "Sale period ended" and never reopens), within the retention window, with attendee details that still carry an email (not yet anonymised), no earlier proof and no add-ons. Everything is **re-checked under the registration row lock**, plus: the tier's sale window is open, the event is on sale and has not started, and no newer active order exists for the same attendee emails. Seats are re-taken under the tier row lock; if the tier is full the proof is refused and the stored image removed. The 72-hour cleanup locks the same row before anonymising, so a late proof either wins or waits.
- **D8. The resume link** now also opens a released order inside the late-payment window; the payment page then shows "Your hold time ended and the seats went back on sale" with the upload. The details-first "Your details are saved" link is signed to expire at the hold deadline **plus the retention window**, so it works for a late payer on any device. (The older pay-later and reminder links still expire with the hold; those orders have no details, so no late payment applies.)
- **D10. Abuse limits on the new code path:** before payment (details-first), confirmation codes are capped per recipient address **per event** per day: 6 from one connection and 18 in total (address and connection stored only as hashes), on top of the existing per-order and request limits. One connection therefore cannot use up a stranger's whole allowance. A request that sends nothing (cooldown, a cap, a failed send) uses none of it.
- **D11. Details saved while the hold ends:** the details-first save is conditional on the hold still being live; if the cleanup released it a moment earlier, nothing is saved and the code is given back. An unpaid order with no hold deadline (the legacy guest path) keeps its previous behaviour.
- **D12. The details step always shows where the order really is,** decided from the order (not from the pilot flag, so switching the pilot off mid-way breaks nothing): finished → confirmation page (pressing Back never asks for payment again); details given or hold ended → payment page; the private key missing (another browser, cleared storage) → "This reservation isn't open in this browser"; a check that could not be completed → "Try again", never "not yours" or an empty form; a failed background re-read keeps what the buyer typed.
- **D9. Event page payment information** stays as method names only (no account numbers or QR codes before an order exists); a "How it works" line describes the real order of steps for this visitor.

## 4. Configuration

| Variable | Default | Meaning |
|---|---|---|
| `GUEST_DETAILS_FIRST_EVENT_IDS` | empty | Comma-separated event ids, or `*`, where guests give details before paying. |
| `GUEST_UNPAID_RETENTION_HOURS` | `72` | Hours unpaid guest details are kept after the hold ended (late-payment window), then anonymised (24–168). |

Both are in `apps/api/.env.example` and `docs/environment-matrix.md`. `APP_ENV` only; no `NODE_ENV`.

## 5. Database

**No migration.** No new table, no new column, so no RLS work. Ownership links live in Redis. The retention job reuses the existing anonymisation fields (the same values as the two-year retention job) and deletes the order's guest email-claim rows. Rollback = revert the code.

## 6. API contract

| Method + path | Auth | Throttle | Body | Success | Errors |
|---|---|---|---|---|---|
| `POST /registrations/claim-guest-orders` | JWT | 10/min | none | `{ claimed: [{ id, referenceNumber }] }` | 401 |
| `POST /registrations/claim-ownership-link` | JWT | 10/min | `{ token }` (43-char base64url) | `{ registrationId, referenceNumber, eventSlug }` | 404 invalid/used/expired/unverified account, 400 `OWNERSHIP_LINK_EMAIL_MISMATCH`, 409 owned by another account or account already has an active registration for the event |
| `POST /admin/registrations/:id/ownership-link` | JWT + admin guard + `events.manage` on the order's event (`assertRegistrationCapability`) | 10/min | `{ email }` | `{ message, expiresInHours: 72 }` | 403 not the order's email (non-admin) or read-only role, 400 owned / ended, 429 daily cap, 503 email not sent (link discarded) |
| `GET /events/:slug` (existing, public) | Public | existing | — | adds `guestDetailsFirst: boolean` and, per tier, `orderFee` (pesos, once per order) | — |
| `POST /registrations/guest/:id/request-confirmation-code` (existing) | guest token | existing | unchanged | also allowed for an unpaid order on a flagged event with a live hold | 400 otherwise (unchanged) |
| `POST /registrations/guest/:id/confirm` (existing) | guest token | existing | unchanged | unpaid (details-first): returns `status: 'pending_payment'` and the new `holdExpiresAt` | 400 "no longer on hold" before the code is used |
| `POST /payment-proofs`, `/payment-proofs/guest` (existing) | owner / guest token | existing | unchanged | also accepts a late proof (see D7) | 400 `SEATS_UNAVAILABLE`, `NEWER_ORDER_EXISTS`, `HOLD_EXPIRED` (also when the sale closed) |
| `GET /registrations/:id`, `GET /registrations/guest/:id` (existing) | owner / guest token | existing | — | adds `latePaymentAllowed`; the owner read adds `attendeesCompletedAt` | — |

No client-supplied owner, email match, status, price or discount is trusted; all checks are server-side.

## 7. Screens

- Event page panel: fee line, "Total to pay", "How it works", button "Continue to your details" (details-first, signed out) or "Proceed to Payment".
- Details-first: details form with the hold countdown → review with "Next: payment" box (60 minutes, 72-hour deletion) → code → payment page (stepper step 2, "Your attendee details are already saved") → upload → confirmation page.
- Payment page: late-payment banner; every redirect replaced by the "taking longer than usual" fallback; the "Payment screen unavailable" screen has **Try again**.
- Details step: "This reservation isn't open in this browser" and "We couldn't check your registration" (Try again), see D12.
- Order page: "not on this account" card, "Try again" error, "Details needed" badge and **Add attendee details** card, late-payment banner and upload.
- `/claim-order`: sign in, opening, success hand-off, different email, invalid/used, incomplete, retry.
- Admin order page (guest orders): "Buyer can't open this order?" card with confirm dialog.
- Resume page: slow-load Refresh after 5 s; success hand-off with Continue.

## 8. Tests

- **API (Jest):** `registrations.service.guest-order-recovery.spec.ts` (flag parsing, late-payment rule and sale-end exclusion, details-first code/confirm/hold/email, claim by email, ownership link send/claim/single-use/mismatch/cap/email failure, resume after release), `payment-proofs.service.recovery.spec.ts` (seat re-take, `SEATS_UNAVAILABLE`, late proof, details-first email), `scheduler.service.unpaid-details.spec.ts` (selection, anonymisation, re-check), `email.service.guest-order-recovery.spec.ts` (reason-specific copy, guest sign-in note, escaping, templates). Existing suites updated for the new reads.
- **Web (Playwright, mocked API):** `e2e/guest-order-recovery.spec.ts` (fee rule; details-first journey end to end; pilot off keeps payment-first; late payment; expired; slow hand-off; claim on the order page; not-on-account; details needed; `/claim-order` states and the fragment leaving the address bar).
- **UAT (manual, required before production):** golden paths twice (guest and already signed in); referral; admin verification; event creation; plus: (a) reject a guest order, open the email link signed out, sign up with the same email → order opens with re-upload; (b) admin sends an ownership link, buyer opens it in another browser; (c) with the UAT pilot event listed: full details-first checkout, the payment-link email opens on a second device; (d) event page shows the fee and total.

## 9. Rollout

1. Deploy with `GUEST_DETAILS_FIRST_EVENT_IDS` empty: fixes 1–5, 8–10 go live for everyone; checkout order unchanged.
2. Pick one pilot event, add its id (API env var, redeploy). Watch for two weeks: orders with details but never paid, paid after minute 60, unmatched bank payments, checkout completion vs comparable events, reports per 10 paid orders.
3. Widen to `*` if completion does not drop materially.

Rollback: remove the pilot id (instant), or revert the release (no schema change).

## 10. Open items

- Paid orders that are already stuck from before this release: claimable by the buyer when they sign in with the order email, or via the organizer link. Orders with no email at all still need the organizer link.
- Email deliverability (SPF/DKIM) for the new emails is not separately verified.
- Privacy notice wording for "we keep unpaid details up to 72 hours" should be reviewed against the published privacy policy.
- Claiming is not offered at the moment of sign-in itself (only when an order page or My Events loads); acceptable because every email link lands on an order page.
- Accepted, very low (reviews): two claims made at the same instant could leave one account with two active orders for an event; a junk legacy guest order using a buyer's email can block that buyer's late payment (the buyer is told to contact the organizer); for an order with no lead email, an organizer with `events.manage` may send the ownership link to any address (audited, 5 per day, only the domain is stored).
