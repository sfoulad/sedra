# Contract: guest checkout is prohibited (2026-12-04)

Owner decision 2026-12-04: guest checkout is prohibited across Sedra. All changes are additive; the compat suite stays green. The
prohibition takes effect by default (`SEDRA_CUSTOMER_AUTH_V2` unset or `1`; `qa` for flagged test businesses only); the explicit opt-out `0` keeps the legacy behaviour (ADR 0016 rollback, development and tests only).

| Surface | Change |
| --- | --- |
| `checkout.settings.get` / `GET .../checkout-settings` | Adds `policy` (`sign_in_required`, or `guest_allowed_until_v2` flag off), `guest_checkout_prohibited: true`, `stored_guest_setting_ignored`. `guest_checkout` is `false` under v2. |
| `checkout.settings.set` / `POST .../checkout-settings` | `guest_checkout` is optional. `true` is refused: 403 `forbidden`, `details.reason: "guest_checkout_prohibited"`, en/ar `user_message`. `false`, `null` and absence are accepted. |
| `GET /store/foulad/tenant` | `checkout` adds `policy` and `guest_checkout_prohibited`. |
| `POST /store/carts/:id/complete`, payment sessions | 401 `sign_in_required` for a cart without a signed-in owner under v2, whatever the stored setting. |
| Store booking routes (hold, confirm, payment, reschedule) | 401 `sign_in_required` without a customer under v2, free bookings included. |
| `bookings.hold`, `bookings.confirm` (staff-assisted, interim) | API credentials, AI connections and devices: `customer_id` of a linked customer only (403 `staff_only` for `contact` / `guest`; 409 `customer_identification_required`). Signed-in staff: `contact` (or `guest`, the shipped app) links a verified contact of a customer of the business, otherwise the booking is `staff_recorded` with an identical response, takes no online payment (409 `staff_recorded_no_online_payment`) and is invisible to shopper routes. See [staff-booking-identification.md](staff-booking-identification.md). |
| `orders.create` | Adds optional `contact`; `guest` is a deprecated alias. Errors `staff_identification_required` (invalid_input) and `staff_only` (forbidden). Response adds `identity` and `customer_linked`. |
| `POST /sedra/customer/auth/complete` | Adds `claim_available` (boolean) when the sign-in could not join an earlier account. |
| SMS settings (`extra_countries`) | Save refuses the US and every +1 (NANP) country: `invalid_input`, `details.reason: "phone_country_not_allowed"`. |

Reason codes: `guest_checkout_prohibited`, `sign_in_required`, `sign_in_unavailable`, `staff_identification_required`, `staff_only`,
`customer_identification_required`, `staff_recorded_no_online_payment`, `phone_country_not_allowed`. Retired: `guest_checkout_not_available`.
