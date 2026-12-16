# Authentication and identity

Sedra authenticates each kind of caller with the mechanism that fits it. There is **no
dependency on a central identity service**. A Foulad-wide identity / single sign-on project
was postponed (2026-11-28); nothing in Sedra calls it, configures it or waits for it.

## What is implemented, per surface

| Surface | Who | Mechanism | Code |
| --- | --- | --- | --- |
| Sedra App API (`/sedra/app`, legacy `/foulad/app`) | Super admins, merchants, vendors, applicants | **Sign in with Apple** (identity token, JWKS, issuer, audience, SHA-256 nonce) or **Google Sign-In** (ID token, JWKS, issuer, audience; nonce optional for the iOS client, SHA-256 nonce required for web clients) → Sedra session: 30-minute HS256 access token + rotating opaque refresh token with reuse detection | `src/lib/foulad/identity.ts`, `app-auth.ts`, `src/api/foulad/app/auth/*` |
| App API, development only | Simulators, CI | Developer sign-in with `FOULAD_DEV_AUTH_SECRET` (404 when unset) | same |
| Merchant Agent API (`/sedra/agent`) | Integrations, AI assistants | Hashed API credentials `sdr_int_…` / `sdr_ai_…` (legacy `fos_`), scope + tenant role per call | `src/lib/foulad/actor.ts`, `keys.ts` |
| MCP server (`mcp.sedra.one`) | AI assistants | OAuth 2.1 (PKCE S256, dynamic client registration, RFC 9728 metadata); the consent page accepts an `sdr_ai_` credential once. Bearer `sdr_ai_` also accepted. | `apps/mcp-gateway` |
| Storefront API (`/store`) | Shoppers | Publishable key selects the business; customer email/password (`/auth/customer/emailpass`) → customer JWT | Commerce engine `emailpass` provider |
| Device API (`/sedra/devices`) | Vending machines | `sdr_dev_…` credential + `X-Device-Timestamp` (±5 min) + single-use `X-Device-Nonce` | `src/lib/foulad/devices.ts` |
| Platform console (`/admin`) | Platform operators | Staff email/password session; platform-admin and tenant-member records | `src/api/middlewares.ts` |

Accounts: one Sedra user per person. A sign-in is identified by its provider and the provider's stable subject
(`sub`), never by its email: a known `(provider, sub)` always reaches its own user, whatever email it now carries.
Memberships, roles and vendor seats belong to the user, not to the provider.

### Linking by email: the provider identity linking policy

Decision record: [ADR 0017](adr/0017-provider-identity-linking-policy.md). Code: `src/lib/foulad/identity-policy.ts`.

A provider email is **proven** to Sedra only when it is verified AND the provider is authoritative for it:

| Provider | Authoritative for |
| --- | --- |
| Google | `@gmail.com`, `@googlemail.com`, or a Workspace account whose `hd` equals the email's domain. Google: "When `email` does not contain a `@gmail.com` suffix and `hd` is absent, Google is not authoritative ... ownership of the third party email account may have since changed" ([Verify the Google ID token](https://developers.google.com/identity/gsi/web/guides/verify-google-id-token)); key on `sub` ([OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect)). |
| Apple | Private relay addresses (`@privaterelay.appleid.com`, Hide My Email: unique per user and team) and Apple-owned domains `icloud.com`, `me.com`, `mac.com`. Not a third-party address on an Apple Account. `email_verified` and `is_private_email` are read in both their boolean and string forms. |
| Email code, developer sign-in | Always (the code proves the address; developer sign-in is limited to test accounts). |

Only a proven (printable-ASCII) email:

- links a NEW sign-in to an EXISTING account (looked up case-insensitively), and only when that account's own email
  is proven too: a `sedra_email_proven` marker in the user's metadata (written by proven sign-ins), one of its
  sign-in rows judged by the domain rules (rows from before the policy included; no data change), or an address an
  operator, a Medusa admin invitation (which keeps the invitation's email) or a seed assigned (the account was not
  created by a sign-in: no sign-in row or app session within 60 s of its creation, and no audited unlink). An account
  created by a sign-in whose email proved nothing is never joined: `409 link_required`;
- becomes a new account's email (otherwise the account gets `<provider>.<hash>@users.sedra.invalid` and the provider
  email stays on the sign-in method, recorded with `email_verified: false`);
- auto-accepts pending invitations addressed to it (anyone else redeems the invitation code);
- shows pending invitations on the account screen and picks up email-bound registration invitations (`userEmailProven`);
- bootstraps a configured super administrator.

An existing account at an unproven verified email: `409 conflict`, `details { reason: "link_required", cause:
"email_not_authoritative", provider }`, en/ar `user_message` ("A Sedra account already uses this email. Sign in with
your usual method, then add Google from My Profile."). Nothing is created. The person signs in as usual and adds the
method from a signed-in session: `POST /sedra/app/me/identities/{google|apple}/link` (recent sign-in or `reauth`;
`409 identity_in_use` for another user's sign-in; audited as `me.identities.link` / `me.identities.link_refused`;
never merges).

Unchanged: a known `(provider, sub)` always signs in to its account, whatever email it carries now or if it carries
none (Apple sends the email only at first sign-in); an unverified or missing email never links; platform
administrators are never linked automatically (`link_required` without a `cause`). The same rules apply to the iOS
app, the web and MCP (all use `/sedra/app/auth/{google,apple}`) and to shopper accounts (see customers.md).

Historical exposure is measured by the read-only, run-once predeploy script
`src/migration-scripts/provider-linking-audit.ts` (aggregates and 12-character sha256 id hashes in the deploy log).

## Extension point for central identity / SSO later

App sign-in goes through a provider registry (`src/lib/foulad/identity.ts`):

```ts
registerIdentityProvider({
  id: "acme-sso", displayName: "Acme SSO", public: true,
  enabled: () => Boolean(process.env.ACME_SSO_ISSUER),
  verify: async (input) => ({ provider: "acme-sso", subject, email, emailVerified, privateRelay: false }),
})
// route: POST /sedra/app/auth/acme-sso → signInWith(req.scope, "acme-sso", body)
```

- `GET /sedra/app/auth/providers` lists enabled public providers, so clients render sign-in
  buttons from data and need no release when a provider is added.
- Sessions, refresh rotation, account linking, memberships and the capability pipeline are
  provider-independent, so a future OIDC/SSO provider plugs in without other changes.
- Staff and customer password sign-in use the commerce engine's auth-provider interface; an
  OIDC provider can be added there the same way (`authProviders` in `medusa-config.ts`).
- The MCP consent page can later offer SSO instead of pasting a credential (`authorize.ts`).

Removed on 2026-11-28: the unreleased `auth-foulad-id` provider and its `FOULAD_ID_*` variables
(never enabled in any deployment).
