# Contract: staff-assisted bookings, interim rules (2026-12-04, option A)

Owner decision 2026-12-04: "For staff-assisted bookings, require an identified customer linked to the business. Do not introduce an
alternative guest checkout path through API credentials." Option A, approved: "Enforce the interim restrictions immediately, following
Guardian's security conditions. For the next Apple build, implement the centralized customer picker and controlled walk-in process.
Staff-assisted transactions must not become a workaround for the permanent prohibition of online guest checkout."
Decision record: ADR 0019, offline amendment, point 6.

Schema changes are additive and the compat suite stays green (`tools/e2e/compat-check.mjs`; the MCP tool baseline only gains the optional
`contact` on `bookings_hold`). What changes is which VALUES Core accepts, per actor. It applies whether or not `SEDRA_CUSTOMER_AUTH_V2`
is on. Existing Sedra app builds keep working: the shipped app sends `guest { name, phone? / email? }` and that is accepted for signed-in
staff.

## By actor

| Actor | `bookings.hold` input | Result |
| --- | --- | --- |
| API credential, AI connection, device | `customer_id` of a customer already linked to the business | Held for that customer. |
| same | `customer_id` unknown, unlinked, or missing | 409 `conflict`, `customer_identification_required` |
| same | `contact` or `guest` (any content) | 403 `forbidden`, `staff_only` (no contact fallback) |
| Signed-in staff (user actor, operator or higher) | `customer_id` of a linked customer | Held for that customer. |
| same | `contact { name?, email?, phone? }`, or its deprecated alias `guest { name, email?, phone? }` (the shipped app) | A phone or an email is required (`staff_identification_required`, 400). A VERIFIED contact of a customer already linked to this business links the booking to them (`identity: "customer"`). Anything else (no match, unverified, a customer of another business) is recorded with `identity: "staff_recorded"` and the typed contact. The response is identical in both cases. No customer and no business-customer link is created. |
| same | `customer_id` unknown or unlinked, or nothing | 409 `customer_identification_required` |

`contact` and `guest` together are a schema error. `dry_run` behaves the same way.

`bookings.confirm` keeps its input (`id`, `accept_policy`). A booking of a linked customer is confirmed by any actor; a `staff_recorded`
booking only by signed-in staff, and it is confirmed WITHOUT an online payment (record any payment offline with `payments.record`). A legacy
guest hold (made before this rule, no identity marker) is refused with `customer_identification_required`. Nothing is ever attached to a
customer here. `bookings.reschedule` and `bookings.assign` carry the booking's identity over unchanged.

## `staff_recorded` bookings (Guardian conditions)

1. They never take an online payment: no payment collection is created; the storefront payment route, the deposit checkout and the
   payment-session middleware refuse with 409 `conflict`, `details.reason: "staff_recorded_no_online_payment"` (flag on or off). Offline
   payment recording stays.
2. They are never attached or claimed without the customer signing in and proving the contact through the existing claim flow. There is no
   auto-link, and the claim flow has no booking-by-contact attach.
3. No storefront or shopper route may read, pay or complete them (not found for any customer session or booking token).

The booking view gains an additive `identity`: `customer`, `staff_recorded`, `legacy_guest` or null. A `staff_recorded` booking shows its
typed contact in the same `guest` shape older bookings use (masked for an AI actor).

## Impact on Sedra Apple and connected assistants

- Sedra Apple (current builds): no change needed; `guest` keeps working for signed-in staff, and the booking becomes `staff_recorded`
  unless the contact belongs to a customer of the business. The deposit cannot be paid online for such a booking.
- Next Apple build: the centralized customer picker (`customers.search` / `customers.list`, then `customer_id`) and a controlled walk-in
  process replace the typed contact; then the contract becomes strict (a linked customer only) and `staff_recorded`, `contact` and
  `guest` on `bookings.hold` are removed in a later, announced change.
- MCP / API credentials: send `customer_id` of a linked customer. `bookings_hold` gains the optional `contact` property (people only); no
  property of any tool is removed, retyped or newly required.

Reason codes: `customer_identification_required` (new), `staff_recorded_no_online_payment` (new), `staff_only` (existing, now also used by
the bookings contact path), `staff_identification_required` (existing).
