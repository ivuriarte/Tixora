# Paid orders lost after switching apps (in-app browser) — spec

**Status:** built (design and API gates: approve with conditions, all conditions built) · **Branch:** `fix/in-app-lost-order` · **Ledger:** `docs/signoffs/in-app-lost-order.md`

## 1. Problem

Between 1 and 3 December 2026, three paid guest orders could not be finished. Each buyer opened the event from Facebook or Messenger, so the page ran inside that app's built-in browser. They paid and uploaded the payment screenshot there. On the attendee-details step, a full-screen popup ("Open in your browser first — Required for OTP codes to work") told them to switch to Safari. They switched. Safari had no copy of the order's private key, so the page showed the free-event "Choose how to continue → Continue as guest" form. They typed every attendee, pressed **Confirm and Send My Code**, and got "We can't find your saved order on this device any more". No code was ever sent. The orders were also invisible to the organizer.

### Evidence (production data, read-only queries)

- For all three orders, `payment_started` / `payment_submitted` came from the Facebook/Messenger in-app browser, and `details_confirm_failed` (`code: no_session`) came from Safari 2–4 minutes later, from a brand-new funnel session (session ids live in `localStorage`, so a new browser context).
- Last 60 days: buyers who **stayed** in the Facebook/Instagram app finished 5 of 5 with no lost order; all 18 lost-order failures happened in a regular browser (the five known affected orders, including two Android cases in November).
- Reproduced locally in WebKit (iPhone 13 emulation, mocked API): with the key missing and signed out, the page shows the new-order form; at the end the lost-order message appears and the code request is never made.

### Root causes (verified in code)

1. **The popup sends paid buyers away.** `InAppBrowserBanner` is rendered on the register page for every stage. It was added in May 2026 because Google sign-in is blocked in in-app browsers; Google sign-in has since been removed. It is not on the payment page, so the first time it stays on screen is right after payment. Its claim ("OTP codes may not arrive") does not hold: the code arrives by email and in-app buyers do finish.
2. **A missing key falls into the new-order form.** The "This reservation isn't open in this browser" screen (spec `guest-order-recovery.md`, D12) only exists when the details-first pilot is on (`awaitingGuestOrder` requires `guestDetailsFirst`). With the pilot off (production), an order id in the address with no key and no sign-in falls through to `GuestAccessChoice` → `RegistrationForm` without a token.
3. **Organizers cannot see these orders.** The verification queue (`listPendingVerifications`) and the nav badge (`pendingCount`) only count orders with saved attendee details, for every status filter, so "Proof submitted" never lists a paid order with no names. The admin Orders list maps the "Pending" filter to `pending_payment` and `pending_approval` only, so `proof_submitted` orders appear only under "All".

Out of scope here (separate decisions): rescuing the stuck orders, the one-order-per-email-per-event rule, the ownership-link message for a second order, switching on details-first.

## 2. What changes

| # | Change | Where |
|---|---|---|
| 1 | **No blocking popup on the checkout page.** Remove `InAppBrowserBanner` from the register page. For visitors in a known in-app browser, show a small inline note on the payment page and the attendee-details step: *"**You're checking out inside an app.** Please finish here. If you open this page in another browser, your order won't come with you."* Nothing to tap, nothing to dismiss; it never covers the form. The sign-in page keeps its popup (an account works in any browser). | web: register page, payment page, new `StayInAppNote` |
| 2 | **An order that cannot be opened here says so.** On the register page, when the address carries an order id and the page has neither the order's key nor a sign-in, never show the new-order form. Guest order (`guest=1`): show **"Your order is in another app"** (copy below). Account order (no `guest=1`): show **"Sign in to continue"** with a button to sign in and return. Applies whether or not details-first is on (the existing details-first screen keeps its own wording). Recorded once per page view as funnel step `details_step_unavailable`, reason `key_missing`. | web: register page |
| 3 | **Organizers see paid orders with missing names.** Verification queue gets a status option **"Paid, details missing"**: orders in `proof_submitted` with no saved attendee details whose latest payment proof is **over 30 minutes old** (a buyer who just uploaded is usually still typing names; a new upload restarts the clock). Rows carry `detailsMissing: true` and show reference, event, buyer (guest email, or "—"), tier × qty, total, when it was created, the label "Details missing" and an **Open order →** link to the admin order page (which already has "Buyer can't open this order? → Send ownership link"). No checkbox, no bulk reject, no drawer; approval stays refused server-side without attendee rows. When the selected event has such orders and another status is shown, a notice above the table (`role="status"`) says how many and offers **Show orders missing details**; it hides quietly if the count can't be loaded. The nav badge counts them too. Admin Orders list: "Pending" includes `proof_submitted` (shown as `pending`), and those rows show **Details missing** when no attendee details are saved. | api: `listPendingVerifications`, `pendingCount`, `AdminService.listOrders`; web: verifications page, orders page |

### Copy

**Change 2, guest order (heading + body + actions):**
> **Your order is in another app**
> Your order can only be opened on the screen where you started it (for example inside Facebook or Messenger). If that screen is still open, go back to it to finish.
> **Already paid? Don't pay again.**
> If you closed that screen, message the organizer with your email and the time you paid. They can send you a link that opens your order anywhere.
> [Contact {organizer}] (main action; opens their public page at "Official links") · [Back to event] (secondary)
> Without an organizer page: "Use the page or post where you first found this event." replaces the contact button.

**Change 2, account order:**
> **Sign in to continue**
> This order belongs to an account. Sign in with that account to continue.
> **Already paid? Don't pay again.**
> [Sign in to continue] (returns to this page) · [Contact {organizer}] · [Back to event]

**Change 3, queue notice:** "**2 paid orders are missing attendee details.** The buyers paid but did not finish. Open each order to send the buyer a link. [Show orders missing details]" (singular: "1 paid order is missing attendee details. The buyer paid but did not finish. Open the order to send the buyer a link.")

**Change 3, empty filter:** "No paid orders are missing details for this event." 

## 3. Design decisions

- **D1. Remove, don't relocate, the checkout popup.** A popup before ticket choice would interrupt most buyers (most traffic comes from Facebook) to fix a problem that only exists when they switch. Data shows staying in the app works.
- **D2. The note is informational only** (no button that opens another browser), so it can never cause the switch it warns about.
- **D3. The "can't open" screen is decided before any form renders**, from three facts only: order id in the address, no key in this tab, not signed in. It does not read the order (it cannot without the key) and claims nothing about its status. It renders before the tier lookup and shows only the event: no tier, price, add-ons or checkout steps (the tier may be hidden by now, and a browser-computed total would leave out the fee).
- **D4. "Paid, details missing" is a queue view, not an approvable state.** Approving needs attendee rows (tickets are issued per attendee). The organizer's action is the existing ownership link on the order page.
- **D5. No new endpoint.** The queue gains one status value on the existing route with the existing organizer access check (event ownership for non-admins). The response shape is unchanged; these rows have no attendee data, so no demographics can leak.

## 4. API contract (changes only)

| Method + path | Auth | Change |
|---|---|---|
| `GET /admin/verifications` | JWT + admin guard; non-admins need `eventId` and event access (unchanged) | New `status` value `details_missing` → `status = proof_submitted`, `attendeesCompletedAt IS NULL`, at least one payment proof and none newer than 30 minutes. Other status values unchanged (still require saved details). `status` is allowlisted: unknown values return **400**. Rows gain `detailsMissing: boolean`. Search also matches the guest email. `page`/`limit` that are not positive numbers fall back to 1/50. One shared definition: `apps/api/src/registrations/details-missing.ts`. |
| `GET /admin/verifications/count` | unchanged | Count also includes `details_missing` orders (same organization scoping). |
| `GET /admin/orders` | unchanged | `status=pending` also matches registrations in `proof_submitted`, normalised to `pending`. Each row gains `detailsMissing: boolean` (registrations: same shared definition; online orders: always false). Buyer email falls back to the guest email. Search also matches the guest email. |

No client-supplied value decides ownership, status or amounts. No database change, no migration, no new env var.

## 5. Tests

- **Web (Playwright, mocked API, in `e2e/checkout-critical.spec.ts`, which Deploy UAT already runs):** in-app user agent: payment page and details step show the note and never the popup, and the buyer finishes; key missing + signed out + `guest=1` → "Your order is in another app", no attendee form, no code request, funnel `key_missing` recorded once; key missing + signed out without `guest=1` → "Sign in to continue" and returns after sign-in; with the key, the order opens normally. The details-first pilot screen is covered by `e2e/guest-order-recovery.spec.ts` (run locally).
- **Admin (Playwright, mocked, `e2e/admin-flows.spec.ts`):** "Paid, details missing" option lists the order with "Details missing" and **Open order →**, no checkbox; the notice appears on another status and switches.
- **API (Jest):** `listPendingVerifications('details_missing')` filter shape; other statuses unchanged; unknown status → 400; guest-email search; `pendingCount` includes them and keeps organizer scoping; the route checks event access for organizers; `listOrders` pending filter (organizer-scoped) and `detailsMissing` flag.
- **WebKit iPhone emulation** of the three paths above.

## 6. Rollout and rollback

Normal route: feature branch → PR into `uat` → UAT check → PR `uat` → `main`. No migration, no flag. Rollback: revert the release.
