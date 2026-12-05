# ADR 0016: Checkout authentication policy
Status: accepted (2026-11-30, owner decisions; second set of owner decisions the same day). Superseded in part by [ADR 0019](0019-customer-authentication-v2.md) once `SEDRA_CUSTOMER_AUTH_V2=1`: guest checkout is no longer allowed and the per-business setting is ignored.

**Context.** A business can ask customers to sign in before placing an order (settings
`checkout.guest_checkout = false`). The first implementation had a fail-safe: while no customer
sign-in method was live, a "sign-in required" choice was reported as not enforced and guests could
check out. Marketplace carts can contain products from several businesses with different choices.

**Decisions.**
1. **[Superseded by ADR 0019 point 2 once the flag is 1: guest checkout is prohibited, owner 2026-12-04. Kept as the flag-off rollback.]** **Guest checkout is the default for new businesses.** Merchants can explicitly require customer
   authentication. `SEDRA_SIGN_IN_REQUIRED_DEFAULT` stays unset (guest); setting it to `1` changes
   only businesses that made no choice. A business's explicit choice always wins.
2. **A merchant's sign-in requirement is never silently bypassed.** Checkout that cannot meet the
   requirement is prevented and the reason is explained; it is never let through as a guest. The
   original fail-safe is removed.
3. **Marketplace carts follow the strictest policy among participating merchants** (the storefront
   owner and every vendor with an item in the cart), and this is communicated before checkout
   details are collected.

Owner decisions, 2026-11-30 (second set, quoted):
> 2. Verified phone-only accounts should satisfy the mandatory sign-in requirement. Production phone
>    verification must be fully operational, not restricted to test numbers.
> 3. Unverified email-and-password accounts must not satisfy mandatory sign-in until they verify an
>    eligible contact method.
> 4. [Superseded by ADR 0019 point 2 (flag 1): guest checkout is prohibited, 2026-12-04.] Guest checkout remains the default. If a merchant requires sign-in but no eligible authentication
>    method is operational, show a clear warning and prevent activation of that checkout policy. Handle
>    existing configurations safely without silently changing them.
>
> Core remains the authoritative source for authentication availability and verification status.
> Web, Apple and future applications must follow the same rules.

How they are implemented:
4. **Eligible contact (decisions 2 and 3).** When a business requires sign-in, the signed-in cart
   owner's account must have a verified contact (`customerHasVerifiedContact` in
   `lib/foulad/customer-auth.ts`): a sign-in method with a proven email (`methodEmailProven`: email
   code, or Google or Apple with an authoritative email, ADR 0017) or a verified phone
   (`methodPhoneVerified` / `customerHasVerifiedPhone`, #78: a phone method that records a production
   verification of a real number; Firebase test numbers, fictional numbers and phone methods from
   before that record never count). A password-only account is refused with reason
   `contact_unverified`. Customer metadata is never trusted for this (shoppers can write it). The
   check accepts any verified method, not only one equal to the account email: when a proven address
   is already held by an unproven password account, ADR 0017 creates a separate account with a
   placeholder email and keeps the proven address on its sign-in method, and that account must
   qualify.
5. **Operational methods (Core is authoritative).** Checkout's "live" methods are
   `liveSignInMethods()` = `offeredSignInMethods()` in `lib/foulad/customer-auth-status.ts` (#78):
   in production, exactly the production-ready methods (`productionSignInMethods()`: configured,
   validated and switched on with the per-method `SEDRA_EMAIL_PRODUCTION`, `SEDRA_GOOGLE_PRODUCTION`,
   `SEDRA_APPLE_PRODUCTION` and `SEDRA_PHONE_PRODUCTION` switches; email codes also need sending
   budget left). Firebase test numbers are `test_only` and do not count. A positively identified local
   development or test process also counts test-only methods so local flows can be exercised. Clients
   read `methods.<m>.production` and `methods.<m>.status` on `GET /sedra/customer/auth/providers` and
   never decide availability from their own configuration.
   **Phone and the web storefront (safe option).** The Sedra web storefront has no phone sign-in yet
   (no client JavaScript; #80 adds it on sedra.one/account). Until it does, phone does not count
   towards a requirement being satisfiable (`PHONE_SIGN_IN_ON_WEB = false` in `checkout-policy.ts`):
   with phone as the only operational method, `sign_in_available` is false, activation is refused,
   and existing requirements behave as in 7. A verified phone on an account still satisfies a
   requirement (decision 2), for example for app shoppers. Flip the constant when web phone sign-in
   ships.
6. **Activation guard (decision 4).** Setting a business to "sign-in required"
   (`checkout.settings.set { guest_checkout: false }`, app route `POST .../checkout-settings`) while
   no eligible method is operational is refused: `409 conflict`, reason `no_eligible_sign_in_method`,
   with an en/ar message ("You can't require customers to sign in yet: no eligible sign-in method
   (email code, Google or Apple) is available for customers. Guest checkout stays on.").
   Allowing guests (`true`) or returning to the default (`null`) is always accepted. [Superseded by ADR 0019 point 4: `true` is refused with `guest_checkout_prohibited` in every mode, 2026-12-04; `false` and `null` stay accepted.]
7. **Existing configurations (decision 4).** A stored setting is never rewritten. A business that
   already requires sign-in while no eligible method is operational keeps its requirement, and it is
   still enforced: new or unverified shoppers can't check out (`sign_in_unavailable`, never opened to
   guests); signed-in customers who already have a verified email or phone still can. A persistent
   warning is shown to the merchant (`checkout.settings.get` and the app's settings screen:
   `checkout_blocked_reason: "sign_in_unavailable"`, `warning` (English) and `warning_user_message`
   `{ en, ar }`: "This business requires customers to sign in, but no eligible customer sign-in
   method (email code, Google or Apple) is available to shoppers right now, so new or unverified
   shoppers can't check out. Signed-in customers with a verified email or phone still can. Turn off
   the requirement, or wait until a method is available.") and to platform admins (`checkout_policy`
   on `GET /sedra/app/admin/tenants/{id}`, with the same fields). A read-only predeploy script
   (`migration-scripts/checkout-policy-audit.ts`) logs one line,
   `[sedra] checkout policy audit (read-only, nothing changed): {...}`, with the operational methods,
   `requiring_sign_in`, `requiring_without_eligible_method` (businesses where new or unverified
   shoppers can't check out) and their 12-character hashed ids only.

**Enforcement points** (`foulad/apps/backend/src/lib/foulad/checkout-policy.ts`):

| Point | Where | Rule |
| --- | --- | --- |
| Payment-session creation | `POST /store/payment-collections/{id}/payment-sessions`, `checkoutSignInSessionGuard` (customer authentication added to this route, unauthenticated requests allowed) | Same as completion: the requester must be the signed-in customer who owns the account cart, with a verified contact, so nobody else can start a session on someone's cart. Runs before any gateway takes money. Device vending carts never use this route (Core creates their sessions directly). |
| Cart completion (HTTP) | `POST /store/carts/{id}/complete`, `checkoutSignInGuard` | The requester must be the signed-in customer who owns the account cart, with a verified contact. |
| Cart completion (any path) | `completeCartWorkflow` validate hook, `workflows/hooks/complete-cart-guards.ts` | Cart-level rule for payment webhooks and server-side completions (no requester): the cart must belong to a registered customer account with a verified contact (`contact_unverified` otherwise); device vending carts with a server-stored vend transaction for that exact cart are exempt (cart metadata never counts). Skipped when the cart already has its order, decided by the order link alone, not `completed_at` (webhook redelivery returns the existing order). |
| Before checkout details | `GET /store/sedra/carts/{id}/checkout-policy` | Read-only: the effective policy for the cart and the requester. |

The cart's policy is the strictest of its businesses (`checkoutPolicyOfCart`). The business list is
read strictly: if the marketplace listings cannot be read, the read is retried once, then the
request fails closed with `503 unavailable` instead of dropping a vendor's requirement. Strict reading
applies to every marketplace cart, including one where every business is on the default (guest
checkout): while the listings read keeps failing, `POST /store/carts/{id}/complete` and payment-session
creation answer 503 for that cart too. A webhook completion in that state fails, and if the payment was
already captured, `completeCartWorkflow`'s compensation refunds it (see Money safety). Accepted: a
temporary outage must not drop a vendor's requirement.

**A signed-in customer who owns the cart and has a verified contact meets the requirement, so letting
them check out is not a bypass** (lead decision, 2026-11-30). This holds even while no method is
operational (they are already signed in and verified); a signed-in owner without a verified contact
gets `contact_unverified`, everyone else `sign_in_unavailable` while no method is operational and
`sign_in_required` otherwise. `sign_in_available` means "an eligible method is operational"
(`liveSignInMethods()`, see 5).

Medusa's email and password route (`/auth/customer/emailpass`, with `POST /store/customers` to
register) is always open and is not an eligible method. It is reachable from the Sedra storefront UI:
"Sign in with a password" on the sign-in page and `/account/register` create and sign in a customer
with `has_account = true`, without verifying anything. Such an account does not satisfy a requirement
until it verifies an eligible contact (decision 3). Registration still creates the account; the
notice says an email or phone number must be verified before ordering (`registration_note`), and the
storefront links to `/account/register?next=%2Fcheckout` (validated as a safe local path) only while
an eligible method is operational. All wording lives in `CHECKOUT_AUTH_COPY` in `checkout-policy.ts`;
`PASSWORD_REGISTRATION_OPEN` only drives `password_registration`, the note and the link, never
enforcement.

**How a password-only shopper verifies.** The `contact_unverified` message names the operational
methods ("Verify your email or phone number to place your order: sign in with an email code, Google,
Apple or a phone code."), and the storefront's "Verify your email or phone" link opens the sign-in
choices (`/account/login?next=%2Fcheckout`).
- Web: the storefront offers email codes, Google and Apple (it has no client JavaScript, so no phone
  sign-in). Signing in with one of them does not join the unproven password account (ADR 0017): the
  shopper is signed in to the account that holds the verified method (a new one, with a placeholder
  email, when the password account holds the same address). The storefront moves the cart to it and
  checkout continues; the password account's earlier orders stay on that account.
- Apps: phone sign-in, or linking Google or Apple to the signed-in password account
  (`POST /sedra/customer/account/sign-in-methods`, within 10 minutes of sign-in); the account then
  qualifies and keeps its history.

**Production today (2026-11-30).** `GET https://api.sedra.one/sedra/customer/auth/providers` returned
`{"phone":true,"email":false,"apple":false,"google":false}`; phone codes are test numbers only, so no
eligible method is operational. After this change: requiring sign-in is refused for every business;
any business that already requires it is listed (hashed) by the predeploy audit, keeps refusing
checkout with `sign_in_unavailable`, and shows the warning. Owner action: make one eligible method
operational for production shoppers (production phone verification per decision 2, or email codes,
Google or Apple). Today `methods.phone.status` is `test_only`.

**Error codes** (store routes; top-level `code` is always `sign_in_required`, the reason is in
`error.details.reason`, `error.user_message` is `{ en, ar }`):

| Reason | HTTP | `error.code` | Meaning |
| --- | --- | --- | --- |
| `sign_in_required` | 401 | `unauthenticated` | Not signed in; sign in and retry. |
| `cart_not_signed_in` | 403 | `forbidden` | Signed in, but the cart is not this customer's account cart. |
| `sign_in_unavailable` | 403 | `forbidden` | No eligible method is operational: "This store requires a verified account to order, and account verification isn't available right now. Please contact the store." |
| `contact_unverified` | 403 | `forbidden` | Signed-in owner without a verified contact: "Verify your email or phone number to place your order: sign in with an email code, Google, Apple or a phone code." (lists only the operational methods; with none, says verification isn't available and to contact the store). |

Setting refusal: `checkout.settings.set` answers `409 conflict` with reason `no_eligible_sign_in_method`
(decision 4). `no_eligible_sign_in_method`, `sign_in_unavailable` and `contact_unverified` are in
`REASON_USER_MESSAGE` (`lib/foulad/errors.ts`), and the app routes pass the capability's
`user_message` through (`_cap.ts` and the routes that call the pipeline directly), so the app always
receives the en/ar text.

`error.details` also carries `sign_in_methods`, `password_registration` and, when known, `businesses: [{ handle, name }]`
(the businesses that require sign-in). The completion hook throws `not_allowed` with
`Reason: <reason>` at the end of the message.

Cart policy response (`GET /store/sedra/carts/{id}/checkout-policy`, fixed public shape, no
`fields` parameter):
`{ checkout: { sign_in_required, sign_in_available, verified_contact_required, reason: null |
"business_policy" | "marketplace_strictest" | "sign_in_unavailable", businesses: [{ handle, name }],
sign_in_methods, password_registration, may_checkout, refusal_reason (adds "contact_unverified"),
user_message: null | { en, ar }, registration_note: null | { en, ar } } }`.
The Sedra storefront shows the notice above the contact and address form (English and Arabic) and
hides the forms when the shopper cannot check out.

**Money safety.** The session guard refuses before a payment session exists, so for new sessions a
webhook-time refusal is unreachable. Residual case: the policy changes (a business switches to
"sign-in required", or sign-in methods go offline) between session creation and the payment webhook
for a guest cart, or (once this is deployed) a password-only account whose payment session was started
before the deploy. Completion is then refused and no order is created:
- payment already captured (a `successful` webhook captures before completing the cart):
  `completeCartWorkflow`'s compensation (`compensatePaymentIfNeededStep`) refunds it and recreates the
  payment session. The refund is best effort: if the provider refuses it, the error is logged and the
  refund must be made by hand.
- payment only authorized at the provider (an `authorized` webhook): completion authorizes the session
  only after the hook, so Sedra records no payment; the provider's authorization hold is not voided
  by Sedra and lapses on the provider's schedule.
Accepted (review of 2026-11-30); operators see the refusal (`Reason: sign_in_required`,
`sign_in_unavailable` or `contact_unverified`) in the logs. The manual refund and void procedure, with the audit trail, is in
[runbook.md](../runbook.md) ("Payment taken but checkout refused").

**The same residual case for the delivery option** (added 2026-11-30, PR #74). The completion hook also refuses a
cart whose delivery option can no longer be used (`Reason: delivery_option_unavailable`, see
`lib/foulad/delivery-option-guard.ts`): it was disabled, deleted or does not belong to the cart's businesses. The
payment-session and completion routes refuse it up front (409 `delivery_option_unavailable`, after the sign-in
guards), so a webhook-time refusal needs the merchant to change the option between session creation and the
webhook. A captured payment is then refunded by the same compensation, with no order and no message to the
shopper. Accepted; so support can explain the refund, the hook logs a warning (cart, cause, option, business) and
writes an audit row (`checkout.complete.delivery_option_refused`, status `denied`). Same runbook procedure.

**Regression tests.**
- `foulad/apps/backend/src/lib/foulad/__tests__/checkout-policy.unit.spec.ts`: default guest,
  existing configurations unchanged and never rewritten, requirement never dropped, activation refused
  without an operational method (`no_eligible_sign_in_method`) and turning it off always allowed,
  admin summary with the warning, operational methods from Core (test-number phone does not count,
  production phone does), `sign_in_unavailable`, `contact_unverified` (owner, webhook path, cart
  notice, wording by operational methods, registration note), strictest policy, strict listings,
  vending exemption not claimable through cart metadata, refusal shapes.
- `foulad/apps/backend/src/lib/foulad/__tests__/customer-verified-contact.unit.spec.ts`: which methods
  verify a contact (password never; phone only while production-ready).
- `foulad/apps/backend/src/lib/foulad/__tests__/checkout-policy-audit.unit.spec.ts`: the predeploy
  audit is read-only, logs hashed ids only and never fails a deploy.
- `foulad/apps/backend/src/workflows/hooks/__tests__/complete-cart-guards.unit.spec.ts`: the
  registered validate hook (webhook-driven completion), including `contact_unverified`.
- `foulad/apps/backend/src/api/__tests__/checkout-sign-in-middlewares.unit.spec.ts`: the
  registered middleware chain (customer authentication before both guards), session and completion
  guards (only the signed-in owner with a verified contact starts a session or completes), and the
  cart policy route (`contact_unverified` before checkout details).
- `foulad/apps/backend/src/api/__tests__/app-error-user-message.unit.spec.ts`: the app's
  checkout-settings route and `runCap` keep the en/ar `user_message` (Arabic activation refusal).
- `foulad/apps/storefront/test/checkout-notice.test.mjs`: the storefront notice.

**Consequences.** Clients (storefront, Sedra Apple, future apps) read the cart policy and Core's
operational methods before asking for checkout details, and handle 401/403 `sign_in_required` by
reason. Existing password-only shoppers at businesses that require sign-in must verify a contact
first. Customer sign-in methods are platform-wide today, so "operational" is the same for every
business. Release order: #60 (ADR 0017), then #78 (shopper sign-in readiness), then this change, with an
independent security review and full regression testing.
