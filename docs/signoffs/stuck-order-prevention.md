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
| Release | 2026-12-03 | a187953 (uat) | APPROVE WITH CONDITIONS | Not a gate decision; manual testing waived in chat, quoted in the UAT sign-off below | Conditions: (1) waiver, evidence, rollback and the separate config step stated here and in the release PR (done); (2) prod CI on main green before the details-first switch; (3) the switch is Production only, one event id, and redeploys the existing prod API deployment (no new build); (4) read-only checks right after the switch: pilot event `guestDetailsFirst` true and another paid event false, signed-out pilot page shows "Continue to your details", signed-in shows the old flow, no 5xx on the code send/confirm routes, codes delivered in Resend; (5) watch 72 h: pilot funnel (details started → code confirmed → payment), no new pilot orders under "Paid, details missing", new orders carry an email, support messages. Kill trigger: any code-send error, or no completed checkout for several hours while views continue → remove the id and redeploy the API. Reviewer advice not taken (waived by Ian): one human guest checkout on UAT before the switch. |
| SEO | 2026-12-03 | — | — | — | **Skipped:** `/claim-order` and admin pages are private (not indexed); no public content change. |

## UAT sign-off

- **Build:** uat `a187953` (feature commit `f70f2f4`, PR #114).
- **Date:** 2026-12-03.
- **Tester:** automated CI plus Claude (agent). **No human tester.**
- **Owner's waiver (verbatim, in chat, 2026-12-03):** "Let us bypass any manual test and proceed with any steps forward"
- **Scenarios run:**
  - Locally: API 604/604, lint, typecheck, pre-push gate; Playwright with a mocked API: checkout-critical, guest-order-recovery (details-first journey end to end), admin-flows, WebKit, checkout-dead-end, guest-hold, member-hold.
  - Deploy UAT run 47118172165 on `a187953`, all jobs green (migrate no-op, build, smoke, browser regression, admin regression including the live real-database suite). The customer code job is skipped by a repository variable, as on every run.
  - Details-first on UAT (`*`, set by Ian in Vercel, API redeployed): the UAT event API reports `guestDetailsFirst` true for the paid event and false for a free one; signed out, the UAT event page shows "Continue to your details", the "How it works" line and the ₱50 fee in the total. Nothing was submitted.
- **Not covered:** any human end-to-end checkout with details-first (the email code step is not proven outside mocked tests; it uses the same code email as today's guest confirm step); a real device; the new claim screen with a real link.
- **Rollback:** code: revert the release merge (or promote the previous Vercel deployments); no migration, no SQL. Config: remove the pilot id from `GUEST_DETAILS_FIRST_EVENT_IDS` (Production, `api` project) and redeploy the API.

## Notes

1. **Approvals.** Ian approved the plan in chat on 2026-12-03 ("Yes, build 4 and 5") and said earlier the same day not to touch any current records. He has not given a decision on each gate, so the "Ian's decision" cells say so. Agent verdicts are recorded as they came back.
2. **Fix 4 is configuration.** Details-first was built, reviewed and released on 2026-11-29 (`docs/signoffs/guest-order-recovery.md`); only `GUEST_DETAILS_FIRST_EVENT_IDS` changes. The Vercel project settings are not reachable from this session, so Ian sets the variable. Ian set `*` for UAT on 2026-12-03 and waived the UAT hand test (rollout step 1) the same day.
3. **Funnel (design rule 6).** Details-first changes the order of checkout steps for the pilot event. It uses the funnel steps already defined for it in the November release; no new funnel step. Watching the pilot's funnel is part of rollout step 2.
