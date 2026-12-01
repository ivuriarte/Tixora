# Gate Ledger — Guest order recovery (never strand a paid order)

**Started:** 2026-11-29
**Branch:** `feat/guest-order-recovery`, from `origin/uat` at `135f2cf`
**One-line description:** Guest orders can always be reopened: the event page shows the real total (service fee included), a signed-in buyer gets guest orders made with their email, the rejection email says what to do, an organizer can send a one-time ownership link, late payments are accepted while seats are free, and (pilot, per event) guests give details before paying. Spec: `docs/specs/guest-order-recovery.md` (rev 3).
**Artifacts:** 3 new routes (`POST /registrations/claim-guest-orders`, `POST /registrations/claim-ownership-link`, `POST /admin/registrations/:id/ownership-link`), 2 new env vars (`GUEST_DETAILS_FIRST_EVENT_IDS`, `GUEST_UNPAID_RETENTION_HOURS`), no migration, no new table, new page `/claim-order`.

| Gate | Date | Git SHA | Agent verdict | Ian's decision | Conditions / notes |
|---|---|---|---|---|---|
| Design | 2026-11-29 | | NOT RUN | PENDING | New/changed screens listed in spec section 7. Funnel change needs a sign-off (design rule 6): the event panel's button label and, on pilot events, the step order. |
| Database | 2026-11-29 | | SKIP | PENDING | No schema change, no migration, no new table (no RLS item). Retention job only anonymises existing columns. |
| API | 2026-11-29 | `68f5d4c` | APPROVE WITH CONDITIONS (with Backend) | PENDING | Conditions S8 (code cap) and R2 (orders with no hold deadline) fixed afterwards; see round 3. |
| Frontend | 2026-11-29 | `68f5d4c` | APPROVE WITH CONDITIONS | PENDING | Conditions N1 to N3 fixed afterwards, N4 to N6 too; N7 (two decimals in `formatPHP`) is older than this work and left. The event-page total is built from the API's per-order `orderFee`; a future per-attendee fee would need a new field. |
| Backend | 2026-11-29 | `68f5d4c` | APPROVE WITH CONDITIONS | PENDING | Round 2 was REJECT; all blocking findings confirmed fixed in round 3. |
| Release | 2026-11-29 | | NOT RUN | PENDING | Two new optional env vars with safe defaults (pilot off). |
| SEO | 2026-11-29 | | NOT RUN | PENDING | `/claim-order` is no-index, no-referrer, disallowed in robots.txt. |

**Decisions:** pending Ian. (Agent verdicts only; no approval is recorded on Ian's behalf.)

## Test rounds

All runs are local, on a mocked API (no real orders or emails).

| Round | What ran | Found | Result |
|---|---|---|---|
| 1 | API tests, typecheck, lint; browser suites | A button 0.0001px under the 44px minimum at 320px wide; the details-saved email link expired with the hold, which would have locked out late payers | Both fixed |
| 2 | Full browser run; backend, frontend and security reviews | Security HIGH: a look-alike email address could claim another buyer's order. Backend REJECT (cleanup could race a late proof, among others). Frontend REJECT (fee worked out in the browser, wrong screen flashing, among others) | All blocking findings fixed in `68f5d4c`. The browser run's other failures were suites that need a live API |
| 3 | The three reviewers re-checked `68f5d4c`; then the final full run | Security: HIGH and both related findings closed; one new LOW (a stranger could use up a buyer's daily code allowance). Backend: two conditions. Frontend: endless spinner without the private key, wrong screen on Back, missing "Try again" buttons | Fixed after the reports, each with a new test. These last fixes were checked by tests and self-review, not by a fourth reviewer pass |

Security review (not a ledger gate): no HIGH or MEDIUM open. Accepted very-low items are in spec section 10.

Final run on this code:

- API: 586 tests, typecheck, lint and build pass.
- Web: typecheck, lint and build pass.
- Mocked browser suites (227 tests): 224 passed, 2 skipped, 1 failed. The failure is the admin test "an unfinished checkout is labelled honestly and its hold can be released": the hold is released and the success message shows, but the confirm popup stays on screen. Unchanged `uat` code (`135f2cf`) fails the same way (1 of 8 runs of the admin suite), and the test passed 75 of 75 times on its own. It is older than this work and is not fixed here.
- The event-setup test "the on-site registration switch turns back when the save fails" failed 7 of 15 times on its own: `uncheck()` raced the app switching the box back on. This branch does not change that screen. The test now uses `click()` with the same checks (30 of 30).

Not covered by automation: the event page panel itself (rendered on the server from the real API), real email delivery, and a real second device. `e2e/guest-order-recovery.spec.ts` is not in the CI workflow, so it only runs when someone runs it locally.

## Post-release hand test on the live site

Released to production by PR #107 (`0485af7`). The tests below ran **after** that release, so they are not a pre-release UAT sign-off, and they do not change any "Ian's decision" cell above. PR #107 states how pre-release UAT was handled.

- **Result:** the repo owner reported "all passed" for tests A to C and their setup. Reported 2026-12-01; the date the tests ran was not stated.
- **Evidence:** the owner's report. The agent did not watch the runs or inspect the test orders. On 2026-12-01 it checked that the public events API did not list the test event.

| Test | What the guide asked the tester to check | Matching item in the list below |
|---|---|---|
| Setup | Create and publish a temporary paid event | 4 (create and publish) |
| A | Guest order: total with service fee on the event page and payment page; reject for amount; read the rejection email on a second device; sign up with the order's email; re-upload; approve; QR ticket email; check-in | 1 (guest), 3, 5a, 5c |
| B | Sign in before checkout; buy, confirm and not get sent back to the details form; approve; ticket email | 1 (already signed in, UAT-15) |
| C | Organizer sends an ownership link; the buyer opens it on a second device and signs in; the same link cannot be used again | 5b |

**Not covered:** referral code (item 2), details-first checkout (item 5d), payment proof after a hold expired, the audit log entry in item 3, and the public-listing check in item 4 (not a separate step in the guide). Production server logs were not read.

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
