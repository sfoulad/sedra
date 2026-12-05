# ADR 0019: Customer authentication v2 (D15)

Status: proposed (owner decisions 2026-12-02). Slice 1 of the D15 delivery: the checkout policy and the retirement of
the guest, email-code and password paths for customers. Later slices are listed at the end. **Nothing in this change
activates anything:** the release flag is off by default, and no paid service, configuration or billing is touched.

**Context.** The owner decided on 2026-12-02 that every Sedra storefront and marketplace checkout needs an authenticated
customer, that the only customer sign-in methods are a mobile number with a one-time code (primary), Sign in with Apple
and Sign in with Google, and that email codes, email and password, and guest checkout leave the customer experience.
Merchant, vendor and platform-administrator authentication does not change. This supersedes the guest default of
[ADR 0016](0016-checkout-authentication-policy.md) (points 1 and 4 of its policy) and the email-centred customer
methods of [ADR 0017](0017-provider-identity-linking-policy.md). The discovery is in the contracts repository
(`analysis/d15-customer-identity-discovery-2026-12-02.md`).

**Decision (slice 1).**

1. **A release flag, default off.** `SEDRA_CUSTOMER_AUTH_V2=1` switches the policy on (`lib/foulad/customer-auth-v2.ts`).
   Unset (or any other value), customer authentication and checkout behave exactly as under ADR 0016. The owner sets
   it only after a method is configured, so production behaviour changes only when the owner enables it.
2. **Guest checkout is prohibited (flag on). Owner decision 2026-12-04, permanent.** "Guest checkout is prohibited across the
   entire Sedra platform." This replaces the 2026-12-03 rule that followed the merchant's policy. Under
   `SEDRA_CUSTOMER_AUTH_V2=1` (and `=qa` for flagged test businesses) `resolveCheckoutPolicy` always requires sign-in:
   a stored `settings.checkout.guest_checkout` is ignored (reported as `stored_guest_setting_ignored`), `source` is
   `platform`, `guest_checkout` is `false`, and the additive `policy` is `sign_in_required`. A cart that belongs to no
   business is held to the same rule, and so is every marketplace cart. The three enforcement points of ADR 0016 follow
   it: payment-session creation, `POST /store/carts/:id/complete` and the `completeCartWorkflow` validate hook (payment
   webhooks and server-side completion included). The owner of the cart must be the signed-in registered customer with a
   verified contact. **Activation order:** the prohibition takes effect when the flag is `1` in production; while the flag
   is off, today's behaviour (ADR 0016, including the stored merchant setting) is the rollback and is unchanged. The owner
   sets the flag to `1` only after a method is configured and this change is deployed.
   - Online bookings follow the same rule: a hold, confirmation, payment or reschedule on the website or marketplace channel needs
     a signed-in customer, free bookings and deposits alike (`assertBookingCustomer`, and `assertOnlineCustomer` in the engine as
     the last stop). A legacy guest hold follows the person who signs in, with the guest access token as proof
     (`attachGuestBookingForCustomer`). This ends the guest booking with a deposit.
   - App API and MCP capabilities cannot complete a shopper cart or confirm a shopper booking; the staff capabilities
     (`orders.create`, `bookings.hold`, `bookings.confirm`) are the offline path (point 6 of the offline amendment below). Bookings
     are not a guest path: under the interim rules of point 6 of the amendment, a booking made by an API credential, AI connection or device names
     a customer already linked to the business, and one typed by signed-in staff is recorded as `staff_recorded` and never takes an online payment.
   - Storefront: `GET /checkout/guest`, the `fos_guest` cookie, the guest branch of the checkout gate and the guest link are removed.
     A leftover `fos_guest` cookie does nothing. The cart cookie and return path survive sign-in, including the SSO retry
     (`fos_sso_retry`, `/account/via/sedra?retry=1`).
3. **Fail closed.** With no operational customer method, a checkout that requires sign-in is refused with
   `sign_in_unavailable` (403) and the merchant warning names the real methods. There is no guest fallback for a
   business, whatever it stored (owner 2026-12-04). Operational methods for the policy are: phone,
   Apple, Google. The `PHONE_SIGN_IN_ON_WEB` constant is removed; phone counts in every mode (the sedra.one phone page exists). A method counts only
   when it is production-ready (ADR 0018 gates still apply), as before.
4. **The guest setting cannot be turned on.** `checkout.settings.set { guest_checkout: true }` is refused with 403 reason
   `guest_checkout_prohibited` in every mode (people, AI connections and API clients alike, at proposal and at execution);
   `false` and `null` (or no value) are accepted and change nothing the server honours. `checkout.settings.get` reports
   `guest_checkout: false` and `policy: "sign_in_required"` under v2 (flag off: the legacy value and
   `policy: "guest_allowed_until_v2"`, so the rollback stays truthful). There is no password account for a guest: customer
   email codes and email/password sign-in and registration stay closed (point 5).
5. **Retired for customers (flag on), in the API and in the storefront.**
   - `POST /sedra/customer/auth/email/start` and `.../verify` (and the `/foulad` aliases): 403
     `customer_sign_in_method_retired`.
   - The stock Medusa customer password routes `/auth/customer/emailpass` (login, `register`, `reset-password`, `update`,
     `callback`) and customer self-registration `POST /store/customers`: 403, same reason.
   - `GET /sedra/customer/auth/providers` reports `email: false` (reason `not_offered_to_customers`) and announces
     `customer_auth_v2: true`; the storefront reads that announcement, hides the password link, the email form and
     "continue as guest", and sends the password pages back to the sign-in choices.
   - `GET /store/sedra/carts/:id/checkout-policy` carries `customer_auth_v2` and reports `password_registration: false`.
6. **Not touched.** Merchant, vendor and platform sign-in (`/auth/user/emailpass`, `/sedra/app/auth/*`, the app email
   code namespace `app`), the MCP gateway sign-in, the store-to-store handoff, Apple, Google and phone sign-in
   themselves, and linking (`account/link/*`, including the `link` email-code namespace, which slice 2 revisits).
   Customer accounts created by email codes or passwords are not deleted or changed; their migration is slice 4.
7. **Exempt, as before:** in-person device vending carts (Core completes them for a device). Booking confirmation
   (token access) and sandbox checkout are unchanged in this slice. The owner's rule covers all storefront and
   marketplace checkouts, so bookings with payment are in scope for a later slice; this needs the owner's confirmation.

**Consequences.**

- Turning the flag on while no phone, Apple or Google method is production-ready closes every checkout. This is the
  intended fail-closed behaviour; the owner enables it after configuration.
- Customers who only had an email-code or password sign-in cannot sign in until slice 4 (the explicit claim) ships; do
  not enable the flag for real customers before then if any exist. Production has no real shopper sign-in method today.
- QA identities that used the email-code test credential cannot sign in with the flag on; the phone test-number path
  replaces it in slice 7. Decided 2026-12-02 (coordinator, slice 7): only
  businesses flagged `settings.test_business = true` (the flag source of qa-visibility.ts and production-metrics, never
  a handle prefix) may count a `test_only` phone method as live; a real business never does. Not part of this slice.
- The merchant tool descriptions of `checkout.settings.get/set` describe the prohibition (2026-12-04).

**Next slices.** (2) Linking and auto-join: no silent join by proven email; phone sessions see their own history, with
step-up only for dormant numbers. (3) International numbers. (4) Migration and explicit claims with an audit trail.
(5) Sign-in UI (EN and AR, resend countdown, WebOTP). (6) Default legal templates. (7) QA path on Firebase test numbers.

## Slices 2 and 4: identity, claims, sessions and data lifecycle (owner decisions 2026-12-02)

All behind `SEDRA_CUSTOMER_AUTH_V2` (off by default; with the flag off nothing below applies and every test of the old behaviour still passes).

1. **No silent join (slice 2).** `signInIdentity` never joins a sign-in to an existing account by email, proven or not. A new
   Apple or Google sign-in whose proven email another account already holds gets its own account (placeholder email, the proven
   address stays on its method) and the answer carries `email_conflict: true, claim_available: true`. A phone number never
   joined by anything but the number (unchanged). Apple, Google and phone can still be added from a signed-in session
   (`account/sign-in-methods`, `account/link/*`), with a fresh proof.
2. **Phone sessions (slice 2).** A number that signs in to an existing account is not dormant (`shopper-phone/identity.ts` refuses
   a dormant number and offers a new account), so the phone session sees the account's own history (`phoneSessionCutoff`
   returns no cutoff). A phone verified by SMS counts as a strong method for the 10 minute step-up. Every `phone_strong` route
   (export, deletion, sign-in method removal, name or email change, order transfer, guest-order claim) now needs a strong
   sign-in within 10 minutes (`auth_time`) for every session type, not only phone sessions.
3. **Explicit claim (slice 4).** `POST /sedra/customer/account/claim/earlier` (and `claim/email-code`): a signed-in session of
   the new method (within 10 minutes) plus a proof of the earlier account (its password, or a one-time code mailed to its
   address) joins the new session's account to the earlier account. The earlier account keeps its orders and history; the
   empty account the new method created is retired; methods, the open cart (criterion 4), saved addresses and business links move.
   A mailed code proves the mailbox, not the account: it is refused for an account whose address nobody proved (409 `claim_email_unproven`; an
   attacker's password registration at the victim's address is never joined by it, and a proven holder wins over such a registration). Wrong proofs
   are limited durably per earlier account (10 a day from any connection, 429 `claim_locked`) and per address and connection.
   A session account that already has orders or reservations is never merged (409 `claim_needs_support`). Audited
   (`customer.account.claimed`, `customer.account.claim_refused`).
4. **Guest orders (slice 4).** `claim-orders` additionally matches a phone verified by SMS only to orders that carry the same VERIFIED number
   (`order.metadata.verified_phone_e164`, written by Core), never a delivery or recipient phone typed at checkout. Core does not stamp that field yet, so
   this path matches nothing until it does. Never at sign-in.
5. **Session.** 30 days rolling, 90 days maximum from the real sign-in (`customer-session.ts`). The refresh keeps `auth_time`; after
   90 days it answers 401 `session_expired`. The storefront cookies follow in the sign-in UI change.
6. **Data lifecycle.** Inactive accounts are closed after 24 months without a sign-in, with a 30 day notice (`INACTIVE_CLOSE_MONTHS`,
   `INACTIVE_NOTICE_DAYS`); closing is the customer's own erasure, order and reservation records stay. Sign-in security records
   (customer sign-in audit entries with masked numbers, SMS counters) are purged after 12 months. A legal or security hold
   (`SEDRA_RETENTION_HOLD=1`, or `metadata.sedra_retention_hold` on a customer) pauses both. Accounts with no verified email (phone only) are never auto-closed (owner decision); they can ask for deletion with a strong sign-in. See `docs/privacy-retention.md`.
   Marketing consent defaults to false everywhere and is not touched by sign-in.

## Slices 3 and 7: SMS plan, international numbers, QA path (owner decisions 2026-12-02)

Behind `SEDRA_CUSTOMER_AUTH_V2`; off: unchanged.

1. **SMS plan, enforced by Core.** Firebase Phone Authentication, 500 SMS a month at most 25 a day. With the flag on, `loadPhoneSmsSettings`
   cuts the stored daily and monthly limits to 25 and 500 on every send (unset = the plan), and the platform admin cannot raise
   them (`sms_cap_exceeded`). The per-number, per-IP, per-source, reCAPTCHA, cooldown and circuit-breaker limits are unchanged.
   Usage against the plan is reported: the platform-admin overview carries `plan` (sent, percent, thresholds 50/80/100% = 250/400/500), and
   each threshold is recorded once a month as the audit entry `platform.shopper_phone.usage_threshold`. Google Cloud budget alerts
   (owner console) are separate and do not stop spending; this does. Production SMS stays off until the owner activates it.
2. **International numbers.** Owner correction 2026-12-04 (supersedes "Bahrain first"): mobile OTP supports all six GCC countries (BH, SA, AE, KW, QA, OM) from launch with the flag on, with the per-country prices and the daily and monthly caps unchanged. Every NON-GCC country needs a platform admin to list it in
   `extra_countries` (SMS settings; the Firebase SMS region policy must list it too), because each country adds price (estimated
   at the top of Google's range, 0.46 USD) and toll-fraud exposure. The phone field defaults to the shopper's explicit choice, then
   the merchant's country (server-side: `settings.country`, the verified identity's country, the time zone, the currency), then the
   storefront region, the locale and Bahrain. None are enabled by default.
3. **QA path.** Only a business flagged `settings.test_business = true` (never a `qa-` handle alone) counts a `test_only` phone method
   as live; a Firebase test number then verifies the contact of a cart whose businesses are all flagged, and an account created with
   a test number carries `sedra_qa_identity` (it can buy only from test businesses). A real business never accepts either; a mixed
   marketplace cart is held to the stricter rule. No SMS is ever sent for a test number.

## Booking deposits and final-confirmation revalidation (criterion 8; owner decisions 2026-12-02)

Behind `SEDRA_CUSTOMER_AUTH_V2`; off: unchanged. This resolves point 7 of slice 1: booking deposits are in scope.

1. **No guest payment bypass.** Starting a booking payment, creating a payment session on the booking's collection (or any payment
   collection without a cart) and confirming a deposit or full-payment booking need a signed-in customer who owns the booking
   (401 `sign_in_required`, 404 for another customer's booking). The engine (`startPayment`, `confirmHold`) refuses a booking without
   a customer as the last stop. (Until 2026-12-04 a guest could still HOLD a slot; now the online hold needs a customer too. A legacy hold follows the person who signs in, with the
   guest access token as proof (`attachGuestBookingForCustomer`). Superseded by the 2026-12-04 decision (point 2): free bookings need a customer too.
2. **Revalidation before the final confirmation.** `POST /store/sedra/carts/:id/checkout-confirmation` recomputes prices, discounts, tax,
   delivery fees and stock from Core's authoritative data and returns the snapshot, `can_confirm` and a one-time token (15 minutes,
   bound to the cart, the customer and the snapshot's fingerprint). Payment-session creation and cart completion require it in
   `X-Sedra-Checkout-Confirmation`. If anything changed: 409 `total_changed` / `stock_changed` / `payment_amount_changed` /
   `confirmation_required`, an EN/AR explanation (both totals and the causes), a fresh `details.confirmation`; nothing is ordered or
   charged until the shopper confirms again. The payment amount must equal the revalidated total for cash on delivery and every online
   method. Completion is idempotent (a cart with its order replays it; concurrent completions of one cart are serialized by a lock) and the
   completion workflow's validate hook re-checks the fingerprint right before the order is created, so a price change during confirmation
   forces reconfirmation. In-person device vending carts are exempt (Core completes them).

## Slice 5 and 6: sign-in UI and default legal templates (owner decisions 2026-12-02)

Storefront behaviour is behind the same flag (the storefront reads `customer_auth_v2` from Core; flag off = the earlier pages, tested).

1. **Premium mobile-first sign-in, EN and AR.** Mobile number first (central page `sedra.one/account/signin/phone`, which holds the SMS
   protections), then Apple and Google as equal alternatives; no email, no password, no guest entry. International numbers: a country selector
   that opens on the merchant's country (Core resolves it server-side from the store key; the store also passes it as `cc` to the central page),
   the number typed nationally or with `+`. The code step is its own page (`/account/signin/phone/code`): `autocomplete="one-time-code"`,
   numeric keyboard, WebOTP where the browser supports it, and a resend countdown that starts where the server says (the SMS cooldown);
   without scripts it still works. Its only script is one inline nonce script and its policy is `script-src 'nonce-...'` with `connect-src 'none'`
   (no third-party host); the number page keeps the ADR 0018 hosts (Firebase App Check, reCAPTCHA) and nothing else; no tracking, no analytics.
   State between steps is in short-lived HttpOnly cookies, never in the URL. Errors are mapped from Core's reason codes to translated
   sentences; Core's text is never shown. WebOTP needs an origin-bound SMS (`@sedra.one #123456`); Core does not control Firebase's message
   format, so it may not trigger (autofill from the keyboard still works).
2. **Return to the same cart.** The store remembers the return path (`fos_next`, validated local path) and tells the central page it holds a cart
   (`cart=1`); the cart cookie never leaves the store. After the handoff the store attaches the cart to the account (existing behaviour) and
   returns to the page the shopper left (the checkout). A claim (`/account/earlier`) moves the cart server-side.
3. **Session cookies.** `fos_ct` and `sedra_ct` last 30 days for a v2 token (14 days otherwise) and are renewed when used more than a day after
   the token was minted (POST `/auth/token/refresh`); after 90 days from the real sign-in the cookie is dropped.
4. **Claim UI.** `/account/earlier` (central account, signed in): the earlier account's email with its password or a mailed code (Core, slice 4).
5. **Checkout reconfirmation UI (criterion 8).** The review step calls `POST /store/sedra/carts/:id/checkout-confirmation`, shows the
   revalidated total and carries the token; the order button is disabled when stock is short or Core cannot confirm. On a 409 the shopper is sent
   back to the review with Core's EN/AR explanation (`fos_reconfirm`, one redirect) and a fresh total.
6. **Default legal templates** (`docs/merchant/legal-templates`): no guest wording; sign-in required; accounts never merged automatically; session 30 days
   rolling and 90 at most; inactive accounts closed after 24 months with 30 days notice; sign-in security records kept 12 months; transaction records kept.
   The Foulad Store's own pages are applied from the owner's `legal-pages-d15.json` at go-live, not by this change.

## Amendment 2026-12-04: offline and assisted sales, and the sign-in dead end

Owner decision 2026-12-04: guest checkout is prohibited for every ONLINE transaction. A sale rung up by business staff (phone
order, walk-in, WhatsApp, point of sale) is the offline path and does not make the customer sign in. It never becomes a guest
checkout either: the staff member identifies the customer.

1. **Identification.** `orders.create` takes `customer_id` (an existing customer of the business) or `contact` (`name`, `email`,
   `phone`; the old `guest` field is a deprecated alias, sending both is invalid). With a contact, a phone or an email is
   required (`staff_identification_required`). `identifyStaffContact` links the order to a central customer ONLY when (a) the
   contact is a VERIFIED contact of that customer (a proven email, or a production-verified phone, the same proofs checkout uses)
   AND (b) that customer is ALREADY a customer of THIS business (`TenantScope.hasCustomer`). In every other case (no match, two
   different matches, or a verified Sedra customer of another business) the order is recorded with the entered contact and
   flagged `identity: "staff_recorded"` (order metadata `identity`, `identity_verified`, `identity_matched_by`, `staff_contact`),
   and the response is IDENTICAL to the no-match case (no `identity` or `customer_linked` difference). An entered contact is
   never treated as verified and never merges accounts. The order then carries no `customer_id`, so `order-placed-tenant` and the
   relationship backfill (`reconcileCustomers`) create no business-customer link. The customer joins this business later only
   through their own proof (the claim flow, or their own sign-in). Guardian review of #216 (B1, 2026-12-04): without (b), one manual
   order would have turned a known number or address into a name, email and phone for any Sedra customer via `customers.get` and `customers.list`.
2. **Who.** Only an authenticated person with the operator role or higher (`requireStaffActor`: `actor.type === "user"`, plus the
   capability's own role gate). A storefront or shopper session, an API credential, an AI connection and a device cannot use the
   `contact` path (`staff_only`, 403); they may only pass an existing `customer_id` of the business. Note (N1, closed by point 6):
   `bookings.hold` follows the same rule: `contact` (and its deprecated alias `guest`) is human staff only; API credentials, AI
   connections and devices send `customer_id` of a linked customer.
3. **Residual risk.** None from linking: because only an existing customer of the business can be linked, the contact path is not an
   enumeration oracle. Staff can still see the customers their business already has, as before.
4. **Sign-in dead end (v2).** A shopper whose Google or Apple sign-in carries an email that is not authoritative for the
   provider, over an existing account at that email, no longer meets `link_required` under v2. Core creates a NEW central
   identity with a placeholder email (ADR 0017), marks `email_conflict` and `claim_available`, and the hub sends the person to
   `/account/earlier` with the message "We found an earlier account with this email. Recover it to see your previous orders."
   (Arabic: the same sentence in Arabic). There is no auto-join: ownership is proven only through the claim flow
   (`customer-claim.ts`: signed-in session within 10 minutes plus a password or an emailed code, lockout, audit). The way back to
   the cart is kept (`next`) and a skip link continues without recovering. With the flag off, `link_required` is unchanged.
5. **GCC mobile OTP (owner correction 2026-12-04).** All six GCC countries (BH, SA, AE, KW, QA, OM) are supported from launch,
   flag off or on; Bahrain stays the default country, per-country prices and the 25 a day and 500 a month caps are unchanged;
   `extra_countries` only adds non-GCC countries. **US condition:** the US stays on the Firebase SMS allowlist only for the
   fictional QA numbers (555-01XX); no real +1 number may ever be sent an SMS. The SMS settings save refuses the US and every NANP
   country with `phone_country_not_allowed`, and `parseShopperPhone` ignores such entries even if already stored.
6. **Staff-assisted bookings: interim rules (owner decisions 2026-12-04).** Original decision, verbatim: "For staff-assisted bookings,
   require an identified customer linked to the business. Do not introduce an alternative guest checkout path through API
   credentials." Option A, verbatim: "A - approved. Enforce the interim restrictions immediately, following Guardian's security
   conditions. For the next Apple build, implement the centralized customer picker and controlled walk-in process. Staff-assisted
   transactions must not become a workaround for the permanent prohibition of online guest checkout."
   - **API credentials, AI connections and devices.** `bookings.hold` accepts `customer_id` only, and that customer must already be
     linked to the business (`TenantScope.hasCustomer`); otherwise 409 `conflict`, `customer_identification_required`. `contact` and
     `guest` are refused with 403 `staff_only`. There is no contact fallback.
   - **Signed-in human staff** (`actor.type === "user"`, operator or higher, the `requireStaffActor` check of `orders.create`). `contact`
     is accepted, and `guest` as its deprecated alias (the shipped Sedra app sends `guest { name, phone? / email? }` and keeps working). A
     phone or an email is required (`staff_identification_required`). `identifyStaffContact` links the booking ONLY to a VERIFIED contact
     of a customer ALREADY linked to this business. Otherwise the booking is recorded with `identity: "staff_recorded"` and the typed
     contact (stored in the booking's `guest` column with `identity: "staff_recorded"` and a null token; no migration). The response is
     IDENTICAL in both cases (no existence oracle). No customer and no business-customer link is ever created.
   - **Guardian's conditions on `staff_recorded` bookings.** (1) They never take an online payment: no payment collection is created,
     `startPayment` and the deposit checkout refuse with 409 `staff_recorded_no_online_payment` (also at the payment-session
     middleware, flag on or off); offline payment recording (`payments.record`) stays. (2) They are never attached or claimed without
     the customer signing in and proving the contact through the existing claim flow; there is no auto-link, and the claim flow has no
     booking-by-contact attach, so today they stay as recorded. (3) No storefront or shopper route may read, pay or complete them
     (`ownBooking` answers not found; the guest token path cannot match their null token).
   - **Unchanged.** Shoppers (sign-in required), reschedule and reassign carry identity over, and no walk-in customer-creation path is
     built. Legacy guest holds (no identity marker) are not confirmable by staff.
   - **End state (next Apple build).** The centralized customer picker and a controlled walk-in process replace the typed contact; then the
     `staff_recorded` variant and the `contact` / `guest` inputs of `bookings.hold` are removed and the rule becomes strict (a linked
     customer only). The interim rules are removed when Sedra Apple ships that build and old app builds are no longer supported.
7. **QA test numbers under `SEDRA_CUSTOMER_AUTH_V2=1` (exception to ADR 0018 point 6, Guardian conditions).** Production runs `1`, where the
   QA App Check exemption used to be off, so Firebase test numbers could not sign in for QA. The exemption now also holds under `1`, with
   all of: shopper purpose; the number matches `FICTIONAL_TEST_NUMBER` exactly (`+1 [2-9]XX 555 01XX`) AND is a configured test number
   (`FIREBASE_TEST_PHONE_NUMBERS`: no prefix match, never a real number, no SMS); mode `qa` or `on`; and a QA request context, set
   server-side only by `qaContextMiddleware` from the publishable key of a business flagged `settings.test_business`, or a valid,
   signed, unexpired QA link (a key alone grants nothing at a real business). A token that is sent is still verified. Rate limits (the
   `t` scope per network and per number) apply on the exempt path; the circuit breaker counts real SMS only and a test number sends none.
   Containment is on the IDENTITY: a customer whose only proof is a test number carries `QA_CUSTOMER_FLAG` and can never be handed off to,
   linked to, check out at, pay at or book at a real business (`assertQaCustomerAllowed`, now also at `startHandoff`, `exchangeHandoff` and
   `POST /store/foulad/customers/link`), `qaPhoneContactVerified` (checkout-policy.ts) lets such an identity satisfy checkout only for
   carts made up entirely of flagged test businesses, and `claimEarlierAccount` refuses a QA session so it can never merge into a real
   customer's central account. The US stays out of the countries offered. The exemption is visible: one log line per use under `1` and
   `qa_exemption` in the admin phone status. **Removal condition:** remove it when Firebase App Check can be satisfied by the automated QA
   clients or the QA flows no longer use phone sign-in.
