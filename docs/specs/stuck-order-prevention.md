# Preventing paid orders that cannot be finished — spec

Status: **approved by Ian in chat, 2026-12-03** ("Yes, build 4 and 5"). Follows `docs/specs/in-app-lost-order.md` (fixes 1–3, live).

## 1. Problem

Fixes 1–3 removed the in-app pop-up that pushed buyers into another browser and made stuck orders visible to organizers. Production data from 2026-12-03 (read-only queries, no customer details recorded here) shows what is still not prevented:

1. **Guests pay before we know who they are.** On payment-first checkout a guest's email and attendee names are saved only *after* payment. If anything goes wrong in between, the order has money but no email: nobody can reach the buyer, and the buyer cannot open the order anywhere else. Six such orders exist today across two events.
2. **Stuck buyers try again.** One event shows four stuck one-ticket orders within about 70 minutes, followed by a fifth that went through; another shows a stuck order followed two days later by a matching one. The organizer has to work out which payment belongs to which order.
3. **A buyer who already has an order pays first and is refused afterwards.** One order per account per event is a deliberate rule. A guest's attendee emails are only checked at the details step, which on payment-first comes after payment.
4. **The ownership link fails with the wrong message.** The claim refuses an account that already has an active order for the event, but the buyer is told "This order is already on another account", and the organizer is not told at all. Two links for one order were wasted this way.

## 2. What changes

### Fix 4 — details before payment (configuration only)

Turn on **details-first** (built and released 2026-11-29 in `docs/specs/guest-order-recovery.md`, switched off in production). With it, a signed-out guest enters the attendee details and confirms their email with a code **before** paying. Every paid order then carries a verified email and names, so:

- no paid order can be left without details (problem 1);
- the buyer can open the order on any phone by signing in with that email, so there is no reason to start again (problem 2);
- the duplicate-email check runs before payment, so a buyer who already has an order is stopped before paying (problem 3).

It is switched on per event with `GUEST_DETAILS_FIRST_EVENT_IDS` (API). No code, no migration. Signed-in buyers, free events and add-on events are not affected.

Rollout:
1. **UAT:** add the UAT test event's id, redeploy the UAT API, and run a full guest checkout with details-first (needs a human: the confirmation code arrives by email).
2. **Production pilot:** add only the one event where this happened (on sale until February 2027). Watch the checkout funnel and the "Paid, details missing" queue for a few days.
3. **Everyone:** set `*` once the pilot looks right (a separate go-ahead).

Rollback: remove the id (or empty the variable) and redeploy the API. Orders already created keep working: details-first only changes the order of steps for new checkouts.

### Fix 5 — clear ownership-link refusals (code)

**API**
- `sendOwnershipLink` (organizer): before counting or sending anything, if an account with that email already has another active order (pending payment, proof submitted, pending approval or verified) for the event, refuse with **409** `{ code: 'OWNERSHIP_LINK_ACCOUNT_HAS_ORDER', message: "This email's account already has an order for this event, so the link would not work. Ask the buyer for a different email address they own." }`. No link is stored, no email sent, the daily count is unchanged.
- `claimByOwnershipLink` (buyer): the same situation now returns 409 with code `OWNERSHIP_LINK_ACCOUNT_HAS_ORDER` and plain instructions. "Another account owns this order" returns 409 with code `OWNERSHIP_LINK_ORDER_TAKEN`. Messages for other cases are unchanged; the link is still not used up by either refusal.

**Web**
- `/claim-order`: new screen for `OWNERSHIP_LINK_ACCOUNT_HAS_ORDER`: "Your account already has an order for this event", the signed-in email, "Your payment is safe. Don't pay again.", and "Ask the organizer to send the link to a different email address you own". "Go to my events" stays as the secondary action. Other 409s keep the existing "already on another account" screen.
- Admin order page, ownership-link card (order with no email): one extra sentence: "If they already have an order for this event, it must be a different email they own (one order per account per event)." The server's refusal is shown in the card as other refusals already are.

## 3. Design decisions

- **D1. Refuse early, not late.** The organizer check uses the same rule as the claim (`hasOtherActiveRegistration`), so a link that is sent can be claimed unless the account gets another order in between.
- **D2. Nothing new is revealed.** The organizer only learns that an email has an order *for their own event*, which they can already see in their admin. An email with an account but no order for the event gets no different answer from one without an account.
- **D3. The one-order rule is unchanged.** Whether an existing buyer may buy more tickets for the same event is a separate policy decision (not in scope).
- **D4. Not in scope:** warning organizers about repeated payment screenshots (needs a database change and its own review), buy-more policy, rescuing existing orders (Ian, 2026-12-03: do not touch current records).

## 4. API contract (changes only)

| Endpoint | Change |
|---|---|
| `POST /admin/registrations/:id/ownership-link` | New 409 `OWNERSHIP_LINK_ACCOUNT_HAS_ORDER` before anything is sent or counted. |
| `POST /registrations/claim-ownership-link` | 409 responses now carry `code`: `OWNERSHIP_LINK_ACCOUNT_HAS_ORDER` (new wording) or `OWNERSHIP_LINK_ORDER_TAKEN` (same wording). |

No new routes, DTOs, env vars or tables.

## 5. Tests

- **API (Jest)** `registrations.service.guest-order-recovery.spec.ts`: organizer refusal (codes, nothing sent, nothing counted, the exact active-order query); an existing account with no other order still gets a link; claim refusal codes for both 409 cases, link not used up.
- **Web (Playwright, mocked API)**: `checkout-critical.spec.ts` (in CI) and `guest-order-recovery.spec.ts`: the new claim screen; `admin-flows.spec.ts` (in CI): the organizer sees the refusal and no "Link sent".
- **Details-first:** the existing `guest-order-recovery.spec.ts` journey (not in CI) is run locally before the pilot, plus the UAT hand test in rollout step 1.

## 6. Rollout and rollback (fix 5)

Normal release (feature → uat → main). No migration, no env change. Rollback: revert the release commit.
