# Gate Ledger — Preventing paid orders that cannot be finished

**Started:** 2026-12-03
**Branch:** `fix/stuck-order-prevention`
**Spec:** `docs/specs/stuck-order-prevention.md`
**One-line description:** Ask guests for their details before they pay (switch on the existing details-first checkout, pilot first), and give organizers and buyers a clear message when an ownership link cannot work because the account already has an order for the event.

| Gate | Date | Git SHA | Agent verdict | Ian's decision | Conditions / notes |
|---|---|---|---|---|---|
| Design | 2026-12-03 | — | — | — | **Skipped:** one new message screen on an existing page, using the existing card layout; copy checked in the frontend gate. |
| Database | 2026-12-03 | — | — | — | **Skipped:** no schema change, no migration. |
| API | 2026-12-03 | 54d2fe8 + uncommitted diff (reviewed after build) | APPROVE | Not explicitly given (see note 1) | No blocking conditions. Built from advice: `@ApiResponse(409)` with the new codes on both routes. Accepted: refusals are not counted toward the 5-a-day link limit (route throttle still applies); codes are plain strings, as for the existing email-mismatch code. |
| Frontend | 2026-12-03 | 54d2fe8 + uncommitted diff | APPROVE | Not explicitly given (see note 1) | No blocking conditions. Built from advice: "If you don't have another email address, message the organizer" line; the CI test now checks focus, that the link secret is not kept in the browser and the address bar; the admin test checks the new help sentence. |
| Backend | 2026-12-03 | 54d2fe8 + uncommitted diff | APPROVE | Not explicitly given (see note 1) | No blocking conditions. Built from advice: a test for an email with no account (link still sent, no order lookup). Known gap, older than this change: the claim's one-order check runs just before (not inside) the owner-change transaction, so a second checkout finishing at the same instant could leave two active orders on one account. |
| Release | | | | | |
| SEO | 2026-12-03 | — | — | — | **Skipped:** `/claim-order` and admin pages are private (not indexed); no public content change. |

## Notes

1. **Approvals.** Ian approved the plan in chat on 2026-12-03 ("Yes, build 4 and 5") and said earlier the same day not to touch any current records. He has not given a decision on each gate, so the "Ian's decision" cells say so. Agent verdicts are recorded as they came back.
2. **Fix 4 is configuration.** Details-first was built, reviewed and released on 2026-11-29 (`docs/signoffs/guest-order-recovery.md`); only `GUEST_DETAILS_FIRST_EVENT_IDS` changes. The Vercel project settings are not reachable from this session, so Ian sets the variable. The UAT hand test (rollout step 1) needs a human, because the confirmation code arrives by email.
3. **Funnel (design rule 6).** Details-first changes the order of checkout steps for the pilot event. It uses the funnel steps already defined for it in the November release; no new funnel step. Watching the pilot's funnel is part of rollout step 2.
