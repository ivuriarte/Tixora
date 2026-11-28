# Gate Ledger — Guest order recovery (never strand a paid order)

**Started:** 2026-11-29
**Branch:** `feat/guest-order-recovery`, from `origin/uat` at `135f2cf`
**One-line description:** Guest orders can always be reopened: the event page shows the real total (service fee included), a signed-in buyer gets guest orders made with their email, the rejection email says what to do, an organizer can send a one-time ownership link, late payments are accepted while seats are free, and (pilot, per event) guests give details before paying. Spec: `docs/specs/guest-order-recovery.md` (rev 3).
**Artifacts:** 3 new routes (`POST /registrations/claim-guest-orders`, `POST /registrations/claim-ownership-link`, `POST /admin/registrations/:id/ownership-link`), 2 new env vars (`GUEST_DETAILS_FIRST_EVENT_IDS`, `GUEST_UNPAID_RETENTION_HOURS`), no migration, no new table, new page `/claim-order`.

| Gate | Date | Git SHA | Agent verdict | Ian's decision | Conditions / notes |
|---|---|---|---|---|---|
| Design | 2026-11-29 | | PENDING | PENDING | New/changed screens listed in spec section 7. |
| Database | 2026-11-29 | | SKIP | PENDING | No schema change, no migration, no new table (no RLS item). Retention job only anonymises existing columns. |
| API | 2026-11-29 | | PENDING | PENDING | |
| Frontend | 2026-11-29 | | PENDING | PENDING | |
| Backend | 2026-11-29 | | PENDING | PENDING | |
| Release | 2026-11-29 | | PENDING | PENDING | Two new optional env vars with safe defaults (pilot off). |
| SEO | 2026-11-29 | | PENDING | PENDING | `/claim-order` is no-index, no-referrer, disallowed in robots.txt. |

**Decisions:** pending Ian. (Agent verdicts only; no approval is recorded on Ian's behalf.)

## Test rounds

(Filled in as each round completes.)

## UAT checks before `uat` to `main`

1. Golden paths twice: guest, and already signed in before checkout (UAT-15).
2. Referral: apply a code, discount server-calculated, snapshot stored.
3. Admin verification: approve a registration, ticket issued, audit written.
4. Event creation: create, publish, visible on the listing.
5. Guest order recovery:
   a. Reject a guest order (amount does not match). The email shows the total and the difference advice. Open its button signed out, sign up with the same email: the order opens with "Re-upload Payment Proof".
   b. On the admin order page of a guest order, send an ownership link; open it in another browser, sign in with that email: the order opens.
   c. Event page shows "Service fee" and "Total to pay" including the fee.
   d. With the UAT pilot event id in `GUEST_DETAILS_FIRST_EVENT_IDS`: full details-first checkout; the "Your details are saved" email link opens the payment page on a second device; upload goes straight to the confirmation page; the order is in the admin queue with details.

## Notes
