# Gate Ledger — Paid orders lost after switching apps (in-app browser)

**Started:** 2026-12-03
**Branch:** `fix/in-app-lost-order`
**Spec:** `docs/specs/in-app-lost-order.md`
**One-line description:** Stop sending in-app buyers to another browser after they pay, show a clear screen (never a new-order form) when an order can't be opened in this browser, and let organizers see paid orders whose attendee details are missing.

| Gate | Date | Git SHA | Agent verdict | Ian's decision | Conditions / notes |
|---|---|---|---|---|---|
| Design | 2026-12-03 | b42a4cf (plan, before build) | APPROVE WITH CONDITIONS | Not explicitly given (see note 1) | Conditions built: plain "in another app" copy; organizer contact as the main action, "Back to event" secondary; account copy "Sign in to continue" + "Already paid? Don't pay again."; amber stay-here note with no button; admin "Open order →" with a 44 px hit area; Buyer column never blank; queue notice with singular/plural, `role="status"`, "Show orders missing details", hidden quietly on error; details-missing empty state; Orders "Details missing" text chip. Loading state is covered by the existing skeleton. |
| Database | 2026-12-03 | — | — | — | **Skipped:** no schema change, no migration. |
| API | 2026-12-03 | b42a4cf (plan, before build) | APPROVE WITH CONDITIONS | Not explicitly given (see note 1) | Conditions built: (A) queue `status` is allowlisted, unknown values return 400; (B) rows carry `detailsMissing`, and the UI decides eligibility from it (no checkbox, no bulk reject); (C) one shared predicate (`registrations/details-missing.ts`) for queue, badge and Orders; (D) Jest tests for the 400, organizer scoping of the filter and the count. Also: guest email searchable; Orders rows `detailsMissing:false` for online orders; `@ApiQuery` enum docs; page/limit that are not positive numbers fall back to defaults. Accepted: Orders "Pending" now also includes `proof_submitted` (the "View pending checkouts" links show these too). |
| Frontend | 2026-12-03 | b42a4cf + uncommitted diff | APPROVE WITH CONDITIONS | Not explicitly given (see note 1) | Conditions built: (a) the "can't open here" screen now returns before the tier lookup, so a tier hidden since payment can no longer send the buyer silently to the event page (test added); (b) no order summary, price, add-on chips or checkout stepper on that screen (it only shows the event); (c) generated `playwright-report/` kept out of the commit. Also built: focus moves to the status filter after "Show orders missing details"; the notice count uses the same date/search filters as the list; the in-app test checks the note on the attendee-details step too. Open (advisory): no test signs in and returns to the account order; the "still once" funnel check uses a short fixed wait. |
| Backend | 2026-12-03 | b42a4cf + uncommitted diff | APPROVE WITH CONDITIONS | Not explicitly given (see note 1) | Conditions built: (1) a buyer still in the normal flow (proof uploaded, typing names) no longer counts as "details missing": the shared definition now requires the latest payment proof to be **over 30 minutes old** (a new upload restarts the clock), applied to queue, badge and Orders alike, with tests; (2) the row-mapping test uses the real `details_missing` path and the search test checks the filter survives a search. Advisory, accepted: Orders "Pending" also lists paid orders awaiting review; `positiveIntOr` parses page/limit in the controller; reject/bulk-reject still accept these orders server-side (the queue just doesn't offer bulk reject for them). |
| Release | 2026-12-03 | 5136098 (uat) | APPROVE WITH CONDITIONS | Not a gate decision; deployment authorized in chat, quoted in the UAT sign-off below | Conditions: Deploy UAT fully green (done, run 142); real-database check of the new admin queries (added to the live admin suite, PR #112); owner's own words on the missing human tester (quoted below); release PR states rollback (no migration, no env, no workflow change; revert the release, promote previous Vercel deployments); prod checks after deploy. Not possible here: a read-only prod count of affected orders (no prod database access from this session), so the nav badge may rise on deploy by the number of paid orders stuck without details. |
| SEO | | | | | **Skipped:** no public metadata, sitemap or indexable content change. |

**Decisions:** see note 1.

## UAT sign-off

- **Build:** uat `5136098` (feature commit `c8795fe`, PR #111).
- **Date:** 2026-12-03.
- **Tester:** automated CI plus Claude (agent). **No human tester.**
- **Owner's authorization (verbatim, in chat, 2026-12-03):** "I allow you to have access to everything. I will be going somewhere and will be out for a while. You do the necessary development cycle, testing (full), audit, debugging and fixing of bugs if necessary, commit and push to github, and deployment to UAT and PROD. Make no mistakes. Focus mode = ON"
- **Scenarios run:**
  - Deploy UAT run 142, all jobs green: migrate (no-op), build check, smoke, browser regression (`checkout-critical.spec.ts`, including the new in-app, key-missing guest/account, hidden-tier and key-present tests, and the logged-in single and bulk checkout tests for UAT-15), admin regression (mocked + live suite), real customer OTP regression.
  - Live on UAT in a desktop browser, with a made-up order id and no key: guest link shows "Your order is in another app" with no form, price or steps; account link shows "Sign in to continue". Nothing was created.
  - Real-database check of the queue filter, badge count and Orders "Pending": added to the live admin suite (PR #112) and run by Deploy UAT.
- **Not covered:** a real in-app (Facebook/Messenger) device; the note was checked with an in-app user agent in Playwright only. No human walk-through of the admin queue on UAT.
- **Known issues:** none found. One unrelated admin hold-release test flaked once locally.

## Notes

1. **Approvals.** Ian approved the plan for fixes 1–3 in chat on 2026-12-03, then delegated the full cycle (build, full testing, audit, fixes, commit, push, deploy to UAT and PROD) while away. He did not give a decision on each gate, so the "Ian's decision" cells say so; agent verdicts and conditions are recorded as they came back.
2. **Funnel (rule 6).** No new funnel step. The existing step `details_step_unavailable` (status `blocked`) gains reason `key_missing` with `guestLink: true|false`, sent once per page view when the attendee-details page has an order id but neither the order's key nor a sign-in. Documented in `apps/api/src/funnel/funnel.constants.ts`. Metadata is not allowlisted server-side, so no API change was needed.
3. **Grace period (backend condition 1).** 30 minutes after the latest proof, chosen because a normal buyer finishes names within minutes of uploading (the three incident orders failed 2–4 minutes after paying, and stayed stuck for days). Organizers therefore see a stuck order at most about 30 minutes late, which is far better than never.
4. **Badge decision.** The admin nav badge (`/admin/verifications/count`) now also counts paid orders with missing details. They need the organizer's action (send the buyer an ownership link) and never expire, so leaving them out hid them. The old unit test that pinned the badge to "ready for review only" was updated with this reason.
5. **Not in scope (separate decisions):** rescuing the two stuck orders, the one-order-per-email-per-event rule for buy-more, switching on details-first, and the ownership-link message shown when the account already has an order for the event.
