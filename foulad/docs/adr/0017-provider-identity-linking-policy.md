# ADR 0017: Provider identity linking policy (Google and Apple)
Status: accepted (owner, 2026-11-30)

**Context.** Sign in with Google and Sign in with Apple prove a person through a stable subject (`sub`) and also report
an email. Before this decision, any provider-verified email could link a new sign-in to an existing account, become a
new account's email, auto-accept invitations and claim guest orders. A provider can verify an address once yet not be
its authority: a Google or Apple Account can use a third-party address whose ownership has since changed (a former
employee's work address, a recycled domain). Google's guidance says so explicitly
([Verify the Google ID token](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token)) and tells
relying parties to key on `sub` ([OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect)).

**Decision.** One policy, implemented once (`src/lib/foulad/identity-policy.ts`), for merchant and platform accounts
(`app-auth.ts`), shopper accounts (`customer-auth.ts`, `customer-oauth.ts`), the iOS app, the web and MCP.

1. The provider's verified `sub` is the identity. A known `(provider, sub)` always reaches its own account, whatever
   email it carries now, or none (Apple sends the email only at first sign-in). Existing links are never rewritten.
2. An email is **proven** only when verified AND the provider is authoritative for it:
   - Google: `@gmail.com`, `@googlemail.com`, or a Workspace account with `hd` equal to the email's domain;
   - Apple: private relay addresses (`@privaterelay.appleid.com`; unique per user and team, so they only ever match
     the same Apple user) and Apple-owned domains `icloud.com`, `me.com`, `mac.com`;
   - an email code (it proves the address).
   `email_verified` and `is_private_email` are accepted as booleans or strings.
3. Only a proven email may: link a NEW sign-in to an EXISTING account (compared case-insensitively); become a new
   account's email; auto-accept invitations; show pending invitations or pick up a registration invitation; bootstrap
   a configured super administrator; claim guest orders. Only printable-ASCII addresses can be proven or matched
   (case folding maps some non-ASCII letters to ASCII ones).
3a. Joining needs BOTH emails proven: the new sign-in's AND the existing account's own. An account whose email nobody
   proved (a stock email-and-password shopper registration, or a merchant or shopper account created before this
   policy from a third-party Google or Apple address) is never joined by email; it answers 409 link_required.
   - Merchant: the account's email counts when a `sedra_email_proven` marker in the user's metadata equals it
     (written when a proven sign-in carries that address, and at creation), or one of its sign-in rows proves it by
     the domain rules (email code; Google Gmail; Apple relay or Apple domains; rows from before this policy included,
     no data change), or the account was NOT created by a sign-in: an operator, a Medusa admin invitation (emailed
     token, whose email the invitation fixes) or a seed assigned the address: no sign-in row and no app session within
     60 s of the account's creation, and no audited unlink (sessions are never deleted, so unlinking the original row
     changes nothing). An account created by a sign-in whose email proved nothing stays unproven, even if that
     provider account changes its email later. A Workspace account becomes proven at its next Workspace sign-in.
     Merchant users cannot self-register otherwise.
   - Shopper: by an email-code method, or a method whose `email_authoritative` (or, for older rows, the domain rules)
     proves it. Email-and-password registrations prove nothing. When a PROVEN sign-in meets such an unproven account
     at its address, the unproven account is left untouched and the person gets their own account with a placeholder
     email (the address stays taken in the unique (email, has_account) index) and the proven method, recorded as
     `customer.account.email_conflict` for support, who can move the address later. Guest orders follow the proven
     method.
4. An unproven email at an existing account: `409 conflict`, `details.reason = "link_required"`,
   `details.cause = "email_not_authoritative"`, en/ar `user_message`. No account, identity or session is created.
   With no account at that email, a new account is created with a placeholder email, so legitimate users are never
   blocked; the provider email stays on the sign-in method as unproven.
5. Secure linking is done from an authenticated session, with the existing routes: merchant
   `POST /sedra/app/me/identities/{provider}/link`, shopper `POST /sedra/customer/account/sign-in-methods`. Both
   require a recent sign-in, refuse a sign-in owned by another account (`identity_in_use`), never merge, and are
   audited. For shoppers "recent" reads the `auth_time` claim Sedra puts in its customer tokens (kept through the
   store handoff); stock refreshed tokens have none and count as not recent.
6. Platform administrators are never linked automatically, whatever the email. An unproven email is checked first,
   so an administrator's account answers exactly like any other.

**Consequences.** No data migration. A Google Workspace user on a secondary domain (`hd` differs) or an Apple user
with a third-party address links once from a signed-in session. Invitations to such users are redeemed with the
invitation code. Shopper sign-in methods record `email_authoritative`; older rows are judged by the same rules from
what they stored (a Workspace row is treated as unproven). Historical exposure is measured by the read-only, run-once
predeploy script `src/migration-scripts/provider-linking-audit.ts` (aggregates and 12-character sha256 id hashes).
Medusa runs it once even if it is skipped on an error; it can be rerun with `medusa exec`. Any follow-up per item
needs the owner's approval. A victim whose address was pre-registered by someone else gets 409 link_required and
needs that follow-up (support) to recover the address.

**Support-led recovery (owner decision, 2026-11-30).** "Support-led account recovery is approved, provided
ownership is properly verified, recovery is audited, existing sessions are revoked where necessary, and no account
is transferred based solely on a matching email address." Shopper accounts: the claimant creates a one-time proof
code from a sign-in made within 10 minutes with a method that proves the address; a platform administrator (a person
in an app session, never credentials or MCP) previews, then confirms with a reason. Never when the holder has a
verified Google or Apple method for the address (also one stored before `email_authoritative`, such as Google
Workspace) or a verified phone. The holder's address becomes a placeholder and nothing else of that account changes;
its email-and-password (or unverified) methods for the address are removed and its tokens revoked (server-only marker
on its auth identities); the claimant gets the address. The audit row is written first; the code is used atomically
once. Audited with hashed ids; the claimant is emailed and the holder notified in
the account. Procedure: runbook, "Shopper email recovery". Merchant accounts are not covered yet (follow-up).

**Shopper step-up (owner requirement, 2026-11-30).** "SMS ownership alone must never expose a previous owner's
sensitive data. Require additional ownership verification for account recovery, sensitive history and account
changes." Code: `src/lib/foulad/step-up.ts` (reused by phone OTP, #80).

Token claims of every Sedra customer token (stable names and meanings):
- `auth_time`: when the person signed in (seconds). Kept unchanged by refresh (`/auth/token/refresh`, re-minted by
  `customer-token-refresh.ts`) and the store handoff.
- `sedra_amr`: the method of that sign-in: `email_code`, `google`, `apple`, `phone` or `emailpass`. Always derived from
  the provider or the auth identity on the server (sign-in, refresh, handoff exchange), never copied from a token.
- `sf_since`: for a phone sign-in, its own `auth_time`: the start of the session's visibility window. Kept by refresh
  and handoff (a phone handoff without it gets the sign-in time, or now).

A STRONG method is a proven non-phone method: an email code, Google or Apple with a proven email, or email and
password at the account's own proven address.
- `requireStrongRecentSignIn`: a strong sign-in within 10 minutes, for every link (web start and complete, email, app
  token), unlink, a name or email change, account deletion, the data export and guest-order claims. Otherwise
  `403 step_up_required` with `methods` (the strong method kinds the account has), or `403 recent_auth_required`.
- `phoneSessionCutoff`: a PHONE session (its auth identity is a phone method) sees only data created since `sf_since`;
  an account created inside the window shows everything. Gates (`requirePhoneGate`, the customer route option
  `stepUp`, and the store middleware `phoneSessionGuard` with the `PHONE_GATED` table in `api/middlewares.ts`):
  `history` (a list or the profile: refused while the account is older than the window), an item (refused when
  created before the window), `never` (always refused: requesting a link code) and `strong`.
- A phone session cannot add any sign-in method (every link path needs a strong session). A Firebase token from the
  client can link only a fictional test number; a real number needs Core-sent SMS (ADR 0018, #80):
  `409 phone_flow_required`.
- Medusa's stock store routes are covered too (`PHONE_GATED`): orders and their transfers, `/store/customers/me` and
  its addresses (their write responses return the whole customer, so they are gated as history). Stock cart routes
  answer a phone session on an older account with the customer reduced to its id and the account email removed
  (`PHONE_REDACTED`, `phoneSessionCartRedaction`). A cart's saved delivery address must be created in the session.
- Orders and payments of such a phone session never use the account's older email (`phone-checkout-email.ts`):
  every cart it touches is recorded as restricted (server-side); an email it supplies for a cart is recorded after the
  update succeeded; attaching a cart to the account keeps the cart's previous email or none; before a payment session
  and before completion, a cart carrying the account's email that the session did not supply is cleared and answered
  `400 checkout_email_required`; its payment sessions are created without the account (the provider gets the cart's
  email, no customer details, no account holder); and the completeCartWorkflow validate hook refuses such a cart at
  every completion, also a payment webhook's.
- Every customer-authenticated route is covered: `phone-session-routes.unit.spec.ts` walks Sedra's route files and
  Medusa's installed store routes (every file and method), so a new or upgraded route fails until it is classified.

**Guarded by.** `src/lib/foulad/__tests__/provider-account-linking.unit.spec.ts` (route-level: Google, Apple, session
linking, invitations, super-admin bootstrap, shopper sign-in, guest claims, case-insensitive matching, recent
sign-in and audit), `provider-tokens.unit.spec.ts` (token checks), `provider-linking-audit.unit.spec.ts` (the audit),
`account-recovery.unit.spec.ts` (recovery), `shopper-account-linking.unit.spec.ts` (linking and step-up), `phone-session-routes.unit.spec.ts` (every route).
