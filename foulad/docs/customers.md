# Sedra customers

## Model

A customer has one platform-wide Sedra identity. It is the Medusa `customer` record (`has_account = true`), and the customer signs in with Medusa's customer authentication (email and password today). Sedra does not keep a second identity system and does not use Foulad ID.

A business relationship is the `foulad_tenant` ↔ `customer` link. When a business records data of its own, it also has a `foulad_customer_relationship` row holding:
- notes,
- marketing consent, with its source and time,
- communication preferences,
- loyalty data (reserved).

A customer who shops at five businesses is one customer with five relationships.

**Customer authentication v2 (D15, [ADR 0019](adr/0019-customer-authentication-v2.md); release flag `SEDRA_CUSTOMER_AUTH_V2`, on by default since 2026-12-05 (unset, empty or `1` is on); `0` is an explicit opt-out for development and tests only, and `=qa` applies it to test businesses only, see "D15 QA mode" below):** checkout needs a signed-in customer with a verified contact by default, and guest checkout is available only where the business explicitly sets `guest_checkout: true` (owner decision 2026-12-03; a marketplace cart follows its strictest business); the only customer sign-in methods are a mobile number with a code, Apple and Google; email codes, email and password sign-in and registration are closed for customers (API and storefront); with no method live a checkout that requires sign-in is refused (`sign_in_unavailable`), never opened to guests. Merchant and platform sign-in are unchanged. The rest of this section describes the legacy behaviour (`SEDRA_CUSTOMER_AUTH_V2=0`).

**Guest checkout is prohibited (owner decision 2026-12-04, [ADR 0019](adr/0019-customer-authentication-v2.md) point 2).** With sign-in-first on (the default; `SEDRA_CUSTOMER_AUTH_V2` unset or `1`) every online checkout, marketplace carts and online bookings included, needs a signed-in customer with a verified contact; a stored `guest_checkout` setting is ignored and `checkout.settings.set { guest_checkout: true }` is refused with `guest_checkout_prohibited`. Checkout is never opened to guests, also not while customer sign-in is unavailable (it is then refused with reason `sign_in_unavailable`). Sales rung up by staff (phone, walk-in, point of sale) are the offline path: staff identify the customer by phone or email, linked only through a VERIFIED contact, otherwise flagged `staff_recorded`. While the flag is off the earlier behaviour of [ADR 0016](adr/0016-checkout-authentication-policy.md) is the rollback. Older guest records (`has_account = false`, from before the flag) remain. Guest records are never merged into accounts by name or email, because customer emails are not verified yet. They stay separate and are reported as "ambiguous" until a claim flow with email verification exists.

## Who sees what

| Caller | Can see |
| --- | --- |
| The customer (`/store/sedra/account*`) | Their own identity and the list of businesses they shop at, with their own orders, bookings and consents (data export). Never merchant notes. |
| A business (`/sedra/app/businesses/{t}/customers*`) | Only customers linked to it, and only its own orders, bookings, totals, notes and consent. Below the manager role, contact details are masked. A customer of another business returns 404. |
| A platform administrator (`/sedra/app/admin/customers*`) | The directory, plus per-business counts and dates. Never merchant notes or order contents. Every read is audited. |

Isolation is enforced in the queries: every business query joins through that business's links or sales channels.

## Counting

`totals.unique_registered_customers` counts accounts once. `totals.business_relationships` counts each customer once per business. Do not add the two together.

## Cross-domain sign-in

Merchant stores run on different domains, so cookies are never shared between them. To carry a session from one store to another:

1. The destination store creates a PKCE `code_verifier` and keeps it.
2. The store where the customer is signed in calls `POST /store/sedra/auth/handoff {host, code_challenge}` with the customer's token. The result is a one-time code that is valid for 120 seconds and works only for that host.
3. The destination store calls `POST /store/sedra/auth/handoff/exchange {code, code_verifier, host}` with its own publishable key. The result is a customer token for that store, and the customer is linked to that business.

Codes are single use. A code presented for a different host or business fails. Shopper accounts and merchant administration accounts (Apple or Google, via `/sedra/app`) stay separate systems.

Storefront integration is pending. The storefront worker does not yet do the redirect dance, so customers currently sign in on each store with the same credentials.

## Migration

`POST /sedra/app/admin/customers/reconcile {dry_run}` produces an audited report. With `dry_run: false` it links customers who ordered or booked at a business but have no link yet; running it again changes nothing. Nothing is merged or deleted. Customer IDs, orders and bookings stay as they are.

## Deletion

`POST /store/sedra/account/delete-request {confirm: "DELETE"}`:
- erases the name, email, phone and addresses,
- removes sign-in,
- clears merchant notes and preferences.

The customer ID, orders and bookings stay, because merchants need them for financial and tax records. Review the privacy policy and the applicable data protection rules (for example Bahrain PDPL) before commercial launch.

## Sedra customer accounts (2026-11-29)

One Sedra account for shoppers on every Sedra store (independent stores, marketplaces, reservation sites), in the single central customer database. Shopper sign-in methods are Medusa auth identities with actor type `customer`, separate from merchant and platform users. Foulad ID is not used.

**Sign-in** (`/sedra/customer/auth/*`, no store key needed):

| Method | Status | How |
| --- | --- | --- |
| Email code (passwordless) | Available once an email provider is set: Resend (`RESEND_API_KEY`, `SEDRA_EMAIL_FROM`), or Cloudflare Email Service when `SEDRA_EMAIL_PROVIDER=cloudflare` with `CLOUDFLARE_EMAIL_ACCOUNT_ID`, `CLOUDFLARE_EMAIL_API_TOKEN` and `SEDRA_EMAIL_FROM` (see `lib/foulad/email.ts`). Development logs the code; reserved test addresses with the developer secret get it back (automated tests). | `POST email/start {email, locale}` then `POST email/verify {email, code}`. 6 digits, 10 minutes, 5 attempts, one code per 30 s, attempts counted before comparing; per-IP, per-address, daily and monthly sending limits, see `shopper-auth-readiness.md` 3.1 (`lib/foulad/email-code-limits.ts`, `email-budget.ts`). |
| Apple | Pending configuration: a Services ID (`CUSTOMER_APPLE_SERVICES_ID`, also in `APPLE_AUDIENCES`), `APPLE_TEAM_ID`, `CUSTOMER_APPLE_KEY_ID`, `CUSTOMER_APPLE_PRIVATE_KEY`, and the return URL `https://api.sedra.one/sedra/customer/auth/apple/callback` | Web: `GET apple/start?return_to=` (redirect, form_post callback). Apps: `POST id-token {provider: "apple", id_token, nonce}`. |
| Google | Pending configuration: a web OAuth client (`CUSTOMER_GOOGLE_CLIENT_ID` in `GOOGLE_AUDIENCES`, `CUSTOMER_GOOGLE_CLIENT_SECRET`), redirect `https://api.sedra.one/sedra/customer/auth/google/callback` | Web: `GET google/start?return_to=`. Apps: `POST id-token`. |
| Phone (Firebase, through Core) | `CUSTOMER_PHONE_SIGNIN=1`, `FIREBASE_PROJECT_ID`, the server key `FIREBASE_AUTH_SERVER_API_KEY` and the reCAPTCHA site key. Test numbers (fictional range) only, and not offered, until `SEDRA_PHONE_PRODUCTION=1` AND the platform admin's SMS activation within limits (ADR 0018, default off). Numbers from BH, SA, AE, KW, QA and OM only. Core sends the SMS (ar/en) after its limits and its own reCAPTCHA assessment; App Check required. A phone session follows the step-up rules below (403 `step_up_required` for older data, changes and links). A real number's Firebase token sent to `id-token` is refused (`phone_flow_required`). | Web: `sedra.one/account/signin/phone`. API: `GET phone/config`, `POST phone/start {phone, country?, locale?, recaptcha:{token, assessment_token, version, client}}` (+ `X-Firebase-AppCheck`), then `POST phone/verify {verification_id, code}` (+ `X-Firebase-AppCheck`); `link: true` adds the number to the signed-in account (a strong, recent sign-in: see Step-up). |

`GET auth/providers` reports which methods are on, and `customer_auth_v2` (true when sign-in-first is on, which is the default; `email` is then always false for customers). The four booleans (`email`, `apple`, `google`, `phone`) mean "offer this method to shoppers": true only in production (email, Google and Apple as soon as they are configured, with no approval switch since 2026-12-05; phone only with `SEDRA_PHONE_PRODUCTION`, the SMS activation and its safeguards), or for test-only methods in local development. `methods.<method>` gives `available` (Core accepts it), `production`, `status` (`production`, `test_only`, `off`), `proves` and, when not production, `reason`. Checkout counts only offered methods. See `shopper-auth-readiness.md`.

Linking rules:

- A sign-in method is identified by its provider subject: a known Google or Apple `sub` always signs in to its customer.
- The provider identity linking policy applies ([ADR 0017](adr/0017-provider-identity-linking-policy.md), identity.md):
  a new method joins an existing account (matched case-insensitively) only through a **proven** email (verified, and
  the provider is authoritative: Gmail or Workspace with a matching `hd`; Apple private relay, icloud.com, me.com,
  mac.com; email codes), and only when the account's own email is proven by one of its methods (an email code, or a
  proven provider email). A stock email-and-password registration proves nothing, so such an account is never joined
  by another sign-in and claims no guest orders. A proven sign-in at that address gets its own account instead
  (placeholder email, `email_conflict: true` in the response, audited as `customer.account.email_conflict` for
  support); the person can claim their guest orders, and support can move the address later with a fresh proof
  (`POST account/email-recovery/proof`, then the admin recovery; see runbook "Shopper email recovery").
  A later proven sign-in at the same address (another method of the same person) joins that account, never the
  unproven one, and creates no second placeholder account.
- Any other email and a registered account at it: `409 link_required` (`cause: email_not_authoritative`), en/ar
  message, nothing created. The web redirect flow returns to the account page with `?error=link_required`, which shows
  that message. Without a registered account at that email, a new account is created with a placeholder email
  (`…@customers.sedra.invalid`); the provider email stays on the sign-in method with `email_authoritative: false`.
- Adding a method from a signed-in session: `POST sign-in-methods {provider, id_token, nonce?}` needs a sign-in within
  the last 10 minutes (`403 recent_auth_required`; read from the token's `auth_time`, which Sedra's customer tokens
  carry and the store handoff keeps; a token refreshed by `/auth/token/refresh` has none and counts as not recent), refuses another account's method (`409 identity_in_use`), never
  merges, and is audited (`customer.sign_in_methods.link`, `…link_refused`). The account web page has no "add a
  method" button yet (follow-up).
- **Step-up (SMS ownership is not enough; ADR 0017).** Linking, unlinking, a name or email change, account deletion,
  the data export and guest-order claims need a sign-in within 10 minutes with a strong method (email code, or
  Google/Apple/password with a proven email): `403 step_up_required` with `methods` otherwise. A phone session sees
  only data created since its own sign-in (`sf_since`): on an older account, order, reservation and address lists,
  the profile, sign-in methods, preferences, wishlist and saved cart are refused, single items created before the
  sign-in are refused, and it can never request a link code. Its orders and payments use only an email it enters
  for the cart (the account's older email is cleared: `400 checkout_email_required` until one is entered). Tokens carry `auth_time`, `sedra_amr` and `sf_since`
  (kept by refresh and the store handoff).
- **Adding a sign-in method to an existing account** (owner decision 2026-11-30: no silent merging; proof of ownership;
  the same rules for web, Apple and future apps). Every link needs a sign-in within the last 10 minutes AND a fresh,
  successful sign-in with the method being added. The method attaches to the signed-in account (its orders and history
  stay), nothing is merged, and a method that belongs to another account, or an email address another account already
  holds a proven method for, is refused (`409 identity_in_use`). Every attempt is audited
  (`customer.sign_in_methods.link`; every failure as `link_refused` with its reason code only). A first sign-in with
  an email that is already another account's proven method (for example its secondary address) joins that account
  instead of creating a duplicate.
  - Web (sedra.one/account, "Sign-in and security"): Google and Apple by redirect in link mode:
    `POST account/link/start {provider, binding_hash}` returns the provider URL; the callback verifies the token and
    returns a one-time code (2 minutes) to `/account/security/link/complete`; `POST account/link/complete {code,
    binding}` attaches the method only for the same signed-in shopper and the same browser (`binding` is a random
    secret in an HttpOnly cookie; Core keeps only its SHA-256). Email address: `POST account/link/email/start {email}`
    sends a LINK code (its own namespace, never valid for signing in; the email says it adds the address to an
    account), then `POST account/link/email/verify {email, code}`.
  - Apps: `POST sign-in-methods {provider: apple|google|phone, id_token, nonce?}` (phone: a Firebase phone token), or
    the email-code routes above.
- Guest orders are claimed (`claim-orders`) only with a proven email of a sign-in method (`email_authoritative`;
  older methods are judged by the same rules from what they stored).
- Nothing is merged on an unverified or unproven email.
- The last sign-in method cannot be removed.

Tokens are ordinary Medusa customer JWTs, so `/store` routes (carts, checkout) work unchanged.

**Store and central sign-in.** Stores never share cookies across domains:

1. A store sends the visitor to `https://sedra.one/account/authorize?host=<store>&challenge=<PKCE>&return=<store>/account/sso`. The host is `sedra.one/<address>` or the store's own domain.
2. Once signed in, the central account creates a one-time code (`POST /sedra/customer/auth/handoff`, 120 s) bound to that store.
3. The store exchanges it with its verifier (`POST /store/sedra/auth/handoff/exchange`).

**My Account API** (`/sedra/customer/account/*`, customer token). With a store's publishable key, views are limited to that store; without one, they cover every Sedra store:

| Area | Endpoints |
| --- | --- |
| Profile | `profile` (name, phone, preferred language, email read-only, sign-in methods) |
| Addresses | `addresses` and `addresses/{id}`: label, area, block, road, building, flat, postal code, instructions, map point, default |
| Orders | `orders`, `orders/{id}`: payment state, outstanding, offline payment instructions, delivery status, tracking. `orders/{id}/request {kind: cancel or return, reason}` goes to the business (notified once, assigned to sales or support), which decides; `requests[]` shows its status (requested, in_review, accepted, declined, resolved) with `status_label {en, ar}` and `updated_at`, never staff ids or internal notes (contract `contracts/customer-requests.md`). `orders/{id}/reorder` |
| Reservations | `bookings` |
| Wishlist | `wishlist` (add on a store), `wishlist/{id}` |
| Marketing consent | `preferences`: consent per business, set only by the customer; transactional messages are separate |
| Cart recovery | `cart` (per store) |
| Guest orders | `claim-orders`: attaches guest orders only for emails the customer has proved |
| Sign-in methods | `sign-in-methods` (list, link Apple/Google, remove except the last) |
| Privacy | `export`, `delete {confirm: "DELETE"}`: personal data erased; stores keep their order records |

**Storefront.** Every store (all themes) has an account icon and the "Continue with Apple / Google / Email" sign-in, plus My Account pages:

- orders with payment and delivery status, requests and buy again;
- reservations, addresses and wishlist;
- profile;
- "Save to wishlist" on product pages;
- signed-in checkout that fills in known details and offers saved addresses. Guest checkout is prohibited (2026-12-04).

`https://sedra.one/account` is the central account: orders and reservations across stores grouped by store, addresses, wishlist, profile, sign-in and security (methods, data export, deletion), and marketing consent per store.

**Merchants** keep seeing only their own customers and their own orders and bookings (`/businesses/{t}/customers`). AI assistants see the same through `customers_search` and `customers_get`, with masked contact details and no consent changes.

**Not yet available**:

- active-session listing and "sign out everywhere": customer tokens are stateless, so revoking needs a session store;
- profile photos for shoppers;
- notification sending (order and booking emails need the email provider);
- map pickers (the coordinates fields exist).

## D15 identity rules (flag `SEDRA_CUSTOMER_AUTH_V2`, ADR 0019)

- A sign-in never joins an account by email. An earlier account (email and password, email code, guest orders) is claimed explicitly with `POST /sedra/customer/account/claim/earlier` (signed-in session within 10 minutes plus the earlier account's password or a mailed code); the earlier account keeps its orders and history, and the duplicate the new method created is retired.
- Phone sessions see their account's own history; sensitive actions need a strong sign-in within 10 minutes.
- Sessions last 30 days rolling, 90 days at most. Inactive accounts close after 24 months with a 30 day notice (`docs/privacy-retention.md`).

## Sign-out ends the session on the server (additive, 2026-12-03)

- `POST /sedra/customer/account/sessions/revoke` (alias `/foulad/customer/account/sessions/revoke`; customer bearer token; no body, `{}` accepted, any other field is 400; any session type, phone sessions included) ends ALL of the signed-in customer's sessions: every device, every Sedra store (custom domains included), sedra.one, and any copied token. The customer comes from the verified token only. Response: `{ revoked: true, valid_after: <unix seconds>, identities: <n> }`; `Cache-Control: no-store`; audited as `customer.sessions.revoke`.
- Storage: `app_metadata.sedra_tokens_valid_after` on the customer's auth identities (server-only; the same marker support recovery uses). It never moves backwards. No data-model change, no migration.
- Enforcement is central: every `/store/*` and `/sedra|foulad/customer/*` request that carries a customer bearer token, token refresh (`/auth/token/refresh`) and the store handoff exchange refuse a token whose sign-in time (`auth_time`, else `iat`) is not after the marker: 401, standard error envelope, `details.reason: "session_revoked"`. A refreshed or handed-off copy keeps its original `auth_time`, so it stays refused. Sign-in routes (`/auth/*`, except the handoff start) are never blocked by an old token. Granularity is one second: a sign-in in the same second as the sign-out counts as before it.
- Refresh and cookie sessions: `POST /auth/token/refresh` checks every customer token against the marker (with or without `auth_time`) before Medusa's stock refresh. Customers have no cookie sessions: `POST /auth/session` refuses a customer token (401 `details.reason: "customer_session_unsupported"`) and the guard refuses a customer cookie session, so no session can outlive a sign-out.
- Storefronts: every sign-out route (hub, store at `sedra.one/<address>`, store on its own domain) calls the revoke endpoint with the current token first (best effort: if it fails, cookies are cleared anyway and the failure is logged), then clears its cookies. A store that gets 401 for a call carrying the customer token (`session_revoked` or any other 401) drops `fos_ct` and `fos_cart` and treats the visitor as signed out, so a store on a custom domain ends its session on its next authenticated call.

## QA with Firebase test numbers (D15, flag on)

On qa-shop and qa-market (flagged `settings.test_business`) sign in with a number from `FIREBASE_TEST_PHONE_NUMBERS` (fictional +1 NXX 555-01XX): no SMS is sent, no cost. The account is a QA identity and can buy only from test businesses; a real business refuses it. Production SMS stays off until the owner activates it; limits are 25 a day and 500 a month (`docs/adr/0019`).

## D15 QA mode (`SEDRA_CUSTOMER_AUTH_V2=qa`)

Lets the owner test D15 end to end on the isolated QA businesses (`qa-shop`, `qa-market`) on a real phone without changing checkout for any real business.

- **Scope.** Every D15 behaviour (mandatory sign-in, no guest, booking deposits need sign-in, final-confirmation revalidation, session lifetime, no silent linking, claim, step-up) applies only to a business flagged `settings.test_business = true` (a `qa-` handle alone does not count), to a cart or marketplace cart made up ONLY of such businesses (a mixed or empty cart is as off), and, for identity-level behaviour that has no business to look at, to a **QA-context request**: a store request carrying the publishable key of a flagged test business, or a central request (sedra.one/account) carrying a valid QA link. A real business's key is never a QA context. Platform-wide SMS settings (25/day, 500/month cap) apply whenever the switch is not off, so `qa` never loosens them; the plan-usage report stays with `1` (all six GCC countries are supported from launch, owner correction 2026-12-04). Account lifecycle jobs stay off in `qa`.
- **Values.** `1` = on everywhere (unchanged); `qa` = as above; unset, `0` or any other value = off.
- **QA storefront link.** `POST /sedra/app/qa/storefront-link { business, ttl_minutes? }` (also `/foulad/app/qa/...`) returns `https://sedra.one/<address>?qa=<token>` for ONE flagged test business. Issued only to platform admins (outside the merchant context), QA sessions or confined developer sessions, and QA reviewers; a real business answers 404. The token is signed (HMAC with a key derived from the server's JWT secret; no new secret), expires (default 8 h, at most 24 h), and Core re-checks on every use that the business is still flagged and active. The Worker stores it in a private cookie and redirects to the clean URL; responses are `X-Robots-Tag: noindex, nofollow, noarchive`, `Cache-Control: private, no-store`, and the resolver call is never edge-cached. It opens a published site, else the draft. It grants no account, session or role, creates no approval or notification, and never opens a real business. Unflagging the business ends every link.
- **Phone sign-in.** In a QA context the phone method is shown and only Firebase test numbers (no SMS) are accepted, whatever production says; real numbers get `phone_test_only`. A session from a test number is a QA identity: it buys and books only at test businesses in every switch mode, and a test number is never added to a real customer's account.
- **Checkout.** Cash on delivery and sandbox payments only: a test business never takes a live payment (`sandbox-only.ts`), live providers stay off.
