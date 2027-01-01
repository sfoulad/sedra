# Connecting AI assistants: OAuth 2.1 login and consent

Status: implemented and tested locally (`tools/e2e/mcp-oauth-acceptance.mjs`). Not deployed yet. All Core API
changes are additive.

> **MCP is merchant-only ([ADR 0015](adr/0015-mcp-merchant-only.md)).**
> - Every MCP connection acts with the business memberships it was granted and nothing else. That includes a
>   connection authorized by an account that is also a platform administrator.
> - Platform-only tools are never listed or callable.
> - Connection credentials are refused by the Sedra app and administration API.
> - Only an owner by membership can connect an assistant.
> - The mandatory regression tests are listed in the ADR. Any change to MCP must keep them passing.

## Endpoint

The canonical MCP URL is **`https://mcp.sedra.one`** (Streamable HTTP at `/`: POST JSON-RPC, GET with
`Accept: text/event-stream`, DELETE to end a session; no redirects). A browser that opens it still sees the landing
page.

`https://mcp.sedra.one/mcp` **remains supported** for existing connections, grants, tokens and registered clients.
Nothing has to be reconnected.

They are two OAuth protected resources (RFC 8707, RFC 9728) served by one authorization server
(`issuer https://mcp.sedra.one`):

| Resource | Protected resource metadata | 401 `WWW-Authenticate` `resource_metadata` |
| --- | --- | --- |
| `https://mcp.sedra.one` | `/.well-known/oauth-protected-resource` | `https://mcp.sedra.one/.well-known/oauth-protected-resource` |
| `https://mcp.sedra.one/mcp` | `/.well-known/oauth-protected-resource/mcp` | `https://mcp.sedra.one/.well-known/oauth-protected-resource/mcp` |

The audience check is strict: a token issued for one resource is refused at the other, and a refresh cannot switch
resources (`invalid_target`). An authorization request without `resource`, and any grant stored before resource
binding, belongs to `…/mcp`, where those clients started. A Sedra API credential sent directly as a Bearer token
(developers) is not an OAuth token: Sedra checks it on every call, and it works at either endpoint.

## The flow

1. In Claude, ChatGPT or another MCP client, the person adds `https://mcp.sedra.one`.
2. The client discovers the authorization server (`/.well-known/oauth-protected-resource` and
   `/.well-known/oauth-authorization-server`), identifies itself with a Client ID Metadata Document or registers
   dynamically (`/register`), and opens `/authorize` with PKCE S256 and `resource=https://mcp.sedra.one`.
3. **Sign in with the Sedra account**: email code, Google or Apple (when the web clients are configured), or a mobile
   number (only when Sedra enables merchant phone sign-in). This uses the existing Sedra identity (Core `/sedra/app/auth/*`).
   There is no separate identity system and no paid service.
   - A person already signed in on the gateway skips this step. The gateway keeps only an opaque session id in an
     HttpOnly, Secure, SameSite=Lax `__Host-` cookie. The Sedra refresh token stays server-side in KV (AES-GCM sealed
     with `SESSION_ENCRYPTION_KEY`) and rotates on use; refresh is single-flight per session.
   - Lifetime: 7 days idle, 30 days absolute. A cached Sedra access token is reused for at most 5 minutes.
   - Before showing consent and again before approving, the gateway checks the session with Core
     (`/sedra/app/me`). Signing out in the Sedra app, "sign out everywhere", a phone change, account deletion or a
     different signed-in person ends the gateway session at once.
   - "Not you?" is a POST with the page's CSRF token. It ends the gateway session and revokes the Sedra session
     (`POST /sedra/app/auth/logout`).
   - Every form post carries the authorization's CSRF token and must be same-origin. The exceptions are the identity
     providers' cross-site posts, which are bound to the browser that opened the authorization instead: the
     `GET /authorize` response that CREATES an authorization (and only that response, since its state id was just
     generated there) adds it to a 10-minute `__Host-sedra_login` cookie (HttpOnly, SameSite=None; Secure) listing the
     authorizations this browser opened (newest first, at most 5, so two tabs each keep theirs). Pages that merely
     name an existing state (`/authorize/resume`, `/authorize/consent`, sign-in error pages) never add to it, so a
     link to an attacker's state cannot plant a binding. "Not you?" re-binds the same authorization only for the
     browser whose own session was consenting to it (same-origin post with the CSRF token).
     - Apple's form_post: its `state` must be listed in that cookie, and the ID token's nonce must match.
     - Google's post (fixed `login_uri`): the ID token's `nonce` is SHA-256(raw nonce) (lowercase hex; the page gives
       Google only this commitment) and names the authorization (looked up server-side). That authorization must be
       listed in the cookie and `g_csrf_token` must match its cookie. The gateway then sends Core the RAW nonce, which
       no token contains; Core checks `token.nonce == SHA-256(raw)`, as for Apple.
     A provider token replayed into another browser therefore signs nobody in (no login CSRF or session swap).
     A successful Google or Apple sign-in uses up the authorization's nonces (the `gnonce:` lookup is deleted and both
     nonces are cleared): the same token cannot be posted again, and "Not you?" gets fresh nonces.
   - Email sign-in codes are rate-limited per IP and per authorization.
   - Anonymous KV-writing starts (`POST /register`, `GET /authorize`, MCP-SEC-02) are guarded in this order: per-client rate
     limit (`ANON_RATE_LIMITER`, 30 a minute, keyed on the exact IPv4 or the IPv6 /64); for `/register` a streamed body read
     capped at 16 KiB and metadata validation, for `/authorize` the library's request validation and the redirect policy;
     only then the daily budget: a share per client (`ANON_DAILY_PER_IP`, default 10, 429) and a total (`ANON_DAILY_BUDGET`,
     default 150, 503). Refused or invalid requests spend nothing. The counts are per isolate (no extra call), so the real
     total is at most budget x isolates and a recycled isolate starts over; one `/authorize` can cost about 3 KV writes of
     the 1,000 a day allowance. Failure mode: valid starts from many distinct IPv4 addresses or IPv6 /64s can still spend the
     total (new connections get 503 until UTC midnight; open sessions, refreshes and authenticated traffic are untouched);
     the usage monitor alerts on KV writes. Anonymous work never counts toward the hard stop in `monitor.ts`.
   - Fail closed: on https, without `SESSION_ENCRYPTION_KEY` (32+ characters) every sign-in is refused with a 503
     page before anything reaches Core, so production never stores plaintext Sedra tokens. Connect codes still work.
4. **Consent** shows:
   - who is asking. The first line is something that can be checked; a self-declared name is never the heading:
     - **Verified**, only for a pinned `client_id` URL (`VERIFIED_CIMD_CLIENTS` in the gateway's `security.ts` and Core's
       `ai-authorization.ts`, kept in sync) used with a pinned redirect URI: Claude (`claude.ai`), Claude Code
       (`claude.ai`, loopback) and ChatGPT (`https://chatgpt.com/oauth/client.json` returning to
       `https://chatgpt.com/connector_platform_oauth_redirect`). ChatGPT's published document is also re-fetched and
       compared at authorization time. Whole hosts are not trusted, and a name, logo or hostname never verifies. Full
       model, what "verified" does and does not assert: [mcp-client-verification.md](mcp-client-verification.md).
       ChatGPT's per-app forms (`https://chatgpt.com/oauth/<callback id>/client.json`) and dynamically registered
       clients show as unverified.
     - **Unverified app published at <host>**: any other CIMD client, including other paths on a platform's host.
     - **Unverified app: name provided by the app itself**: a dynamically registered client, whatever its redirect host.
     - The name the app gave (control and bidi characters removed), and "Returns to: <redirect host>" as information.
       Loopback redirects get a warning. Client logos and links are never shown.
   - the businesses the person may connect (owners only; others are shown with the reason)
   - access level: read only, or assistant
   - permissions, which can be unticked
   - what always stays human
   - expiry: 30, 90 or 180 days, or 1 year
   - when the person already connected this same app to a business (same `client_id` and return host; never matched
     by name, never someone else's connection, "you connected this same app N×"), a choice:
     **Replace the existing connection** (pre-selected) or **Add another connection**. The gateway always sends the
     choice (`connection_mode`); Core treats a request without one as `add`, the behaviour before this choice existed.
5. **Allow**: the authorization is claimed atomically first (a Durable Object per authorization). Core creates the
   AI connection (an ordinary scoped `ai_assistant` API client, owner only, audited) as **pending**: its credential
   authenticates nowhere yet. The credential goes straight into the gateway's encrypted OAuth grant. The assistant
   gets an OAuth access token bound to the resource it asked for, never the Sedra credential. If the OAuth grant
   cannot be completed after Core approved, the gateway disconnects the new connection again.
   - Web (https) redirect URIs: Allow answers `303` to a same-origin **Connected** page that continues at once to
     the registered redirect URI (meta refresh, no script; the URL is exactly the one the OAuth library built, with
     `code`, `state` and `iss`) and shows a "Continue to <app>" button. A slow assistant callback therefore never
     leaves the consent page and its Allow button on screen. Loopback and app-scheme redirect URIs keep the direct
     `302`. **Deny**: the redirect carries `error=access_denied` and `state`.
   - **Repeated Allow** (double tap, browser re-submit, or a second tap because the callback was slow): the same
     outcome as the first, never a second code or connection, and only for the same browser: the same gateway
     session (session cookie, still signed in, same person), the same login-binding cookie, the authorization's CSRF
     token, and within 60 seconds. A repeat that arrives while the first is still running waits for its outcome.
     For web callbacks the repeat leads to the same Connected page, which carries the code only until the assistant
     exchanged it (after that it only says "Connected"); a double tap is exactly the case where the browser shows
     only the second answer. For loopback and app-scheme callbacks a repeat never carries the code: it says the
     approval was already sent. Anything else stays `expired` (`state_not_found` or `already_claimed`).
   - **Refresh and revocation take effect at once.** Workers KV caches a read in each location for 60 s, and a read
     just after a write can bring back the old value and keep it. The OAuth library keeps grants and tokens in KV, so
     on KV alone a refresh right after the code exchange could fail ("Invalid refresh token") and a revoked token or
     grant could still be accepted for up to a minute. The gateway therefore keeps every `grant:<connection>:*` and
     `token:<connection>:*` record also in one Durable Object per connection (`kv:<connection>`, `consistent-kv.ts`),
     written before KV and read first; a deleted record stays deleted there. KV serves only records written before
     this existed. If the object cannot be reached, the request fails rather than read a possibly stale KV copy.
   - **Token validation and abuse controls** (exact token shapes, signed grant user ids, the legacy registry,
     per-connection limits, monitoring, usage alerts, cost and rollback) are a permanent engineering standard:
     [security-standards.md](security-standards.md#mcp-gateway-token-validation-and-abuse-controls).
   - **A connection disconnected in the Sedra app** is refused on the very next request: tool calls by Sedra itself,
     and MCP `initialize` and `tools/list` because the gateway re-checks the credential with Sedra for them (401
     `invalid_token`; Sedra unreachable keeps the session usable). A refresh is refused too (`invalid_grant`).
   - **No orphaned credential when the gateway loses a grant.** The OAuth library deletes a grant on its own for a
     replayed code (RFC 6749 4.1.2), a refresh token revoked by the client, or `invalid_grant` from the refresh
     check. The grant is the only holder of the connection's credential, so when the connection's Durable Object sees
     the library delete a grant it held, it releases the connection in Core (`POST /sedra/agent/connect/release`,
     signed with `MCP_GATEWAY_SHARED_SECRET`; at most three attempts, 10 minutes apart; a `404` from Core is not
     retried): disconnected and audited
     (`ai.connections.revoke`, reason `oauth_grant_revoked`). A failure is logged as `mcp_grant_release_failed` with
     a reference and the connection id. This includes grants issued before the object existed: the library deletes a
     grant only after finding it.
   - **Activation at code exchange**: when the assistant exchanges the code at `/token`, the gateway calls
     `POST /sedra/agent/connect/activate` with the pending credential and the caller's IP signed as for every Core
     call; only then is the connection active, the owners notified, and the connections it replaces disconnected
     (audited `ai.connections.revoke`, reason `replaced`). Activation is a compare-and-set: of two concurrent
     exchanges one activates and the other is a no-op; one that loses to a revoke or a credential rotation is
     refused (`409`), and the token exchange fails with `invalid_grant`. Limits: 10 a minute per credential, 600 a minute per caller IP.
     Core refusing (expired, revoked, the person no longer owns the business) fails the exchange with `invalid_grant`;
     Core unreachable gives `temporarily_unavailable` and the code can be retried.
   - **Never exchanged** (the browser stopped, the assistant failed): the pending connection expires 12 minutes after
     approval (the 10-minute code lifetime plus a margin). The `sedra-expire-pending-ai-connections` job (every 5
     minutes) disconnects it, audited `ai.connections.pending_expired`. It never authenticated.
   - One authorization request is one connection: the gateway sends an `idempotency_key` derived from the
     authorization id, and Core returns the same connection for the same key (with a new credential while it is
     still pending; refused with `already_authorized` once it is active). A repeat whose choices differ (access,
     permissions, expiry, replace) withdraws the unused pending connection and creates one with the new choices.
   - **Deploy order: Core first, then the gateway.** Core keeps every earlier request working (no `connection_mode`
     means `add`; pending only with `activate_on_exchange`), and a gateway with these fields needs a Core that
     accepts them.
6. The connection appears in the Sedra app, where permissions can be changed and it can be disconnected at any time.
   Permission changes apply on the assistant's next call (Core checks every call). The gateway advertises
   `tools.listChanged`: once the session's usable tools differ from what it last listed (for example View changed
   to Edit), it sends `notifications/tools/list_changed` with its next answer (the catalogue is re-read at most every
   minute), so the assistant lists its tools again without reconnecting.

The **one-time connect code** from the Sedra app stays as an alternative, under "Have a connect code from the Sedra
app?". Developers can still use a Sedra API credential.

### When the authorizing person loses access

Connecting an assistant is an owner's decision. When the person who authorized a connection is removed from the
business (`team.members.remove`, platform admin membership changes), stops being an owner (`team.members.set_role`, an
invitation that changes their role), or deletes their account, the AI connections they authorized for that business
stop at once: revoked, or, for a connection that also serves another business, removed from this business only.
Audited as `ai.connections.revoke_on_access_change`; the remaining owners are notified. Developer (`integration`)
credentials are not changed.

Not covered (one-off maintenance scripts, run by operators, not product paths): `migration-scripts/harden-production-access.ts`
(it removes or re-roles memberships while hardening production access) and `lib/foulad/demo-purge.ts` (it deletes
demo businesses' memberships). They do not revoke AI connections. An operator running them must review and revoke
affected AI connections in the Sedra app (AI & Integrations) or the admin API afterwards. Marketplace vendor seat
cleanup (`marketplace-cleanup.ts`) is also not covered: vendor seats cannot authorize AI connections.

Unchanged: PKCE, tenant isolation, merchant phone requirements (staff phone enforcement applies to consent), business
verification and the commercial lock (they apply to every call), and human-approval policies (money, publishing, bulk
prices, deletions and cancellations become approvals). Active business policies are enforced against assistants on
`promotions.create` and `catalog.prices.bulk_update`, failing closed where a policy applies ([business-policy-gate.md](business-policy-gate.md)).
`payments:sensitive` can never be granted to an assistant.

## Core contracts

| Endpoint | Who | Purpose |
| --- | --- | --- |
| `GET /sedra/app/auth/providers` | public | Additive: `email.available`; `phone { available, production, config, start, verify }` (Core endpoint paths; no Firebase web configuration, ADR 0018) |
| `GET /sedra/app/auth/phone/config` | public | Merchant phone status, reCAPTCHA Enterprise site key and `app_check.web` (public values the phone page needs for App Check) |
| `GET /sedra/app/ai/permissions` | public | Access levels, every permission (en/ar) and what stays human-only |
| `GET /sedra/app/ai/authorization-options?client_name&client_id&redirect_uri` | signed-in person | `client { name, identity (verified_domain \| unverified), verified_domain, verified_platform, metadata_host, redirect_host, client_id }`; `businesses[] { tenant_id, name, role, can_authorize, reason (owner_only, business_suspended, phone_verification_required), existing_connections[] }` (same `client_id` and redirect host only); `access_levels[] { key, label, role, default, scopes[] { scope, en, ar, group, covers[] }, areas[], tools }`; `human_only[]`; `expiry_days` |
| `POST /sedra/app/ai/authorizations` | owner, people only | `{ tenant, access: read_only \| assistant, scopes?, intersect_scopes?, expires_in_days?, client { name, client_id, redirect_uri }, replace_connection_id?, connection_mode?: replace \| add, idempotency_key?, activate_on_exchange? }` returns the credential **once** plus `connection { id, name, access, scopes, role, expires_at, status: pending \| active, group_key, tenant }`. `scopes` omitted means the whole access level, except with `intersect_scopes` (consent pages), where it is required; missing there, or an empty list for any caller, is `no_scopes`. `connection_mode: replace`: the person's own active connections of the same assistant (`group_key`) in this business are disconnected when the new one is active; `add`, or no `connection_mode`, keeps them (`replace_connection_id` names one explicitly). `activate_on_exchange`: created pending (see Allow above). `idempotency_key` (16 to 128 of `A-Za-z0-9_-`): the same key returns the same connection. Reasons: `scope_not_allowed`, `no_scopes`, `business_suspended`, `tenant_forbidden`, `already_authorized`. |
| `POST /sedra/agent/connect/activate` | MCP gateway token endpoint (`Authorization: Bearer` the pending credential) | `200 { id, status: "active" }` (also for an already active connection). `401` unknown credential; `409` `revoked` or `pending_expired`; `429` over 10 a minute per credential or 600 per caller IP. A pending credential authenticates nowhere else (`401`, reason `connection_pending`). |
| `POST /sedra/agent/connect/release` | MCP gateway only (`x-sedra-release-ts`, `x-sedra-release-sig` = HMAC-SHA256(`MCP_GATEWAY_SHARED_SECRET`, `release:<id>.<unix seconds>`), at most 60 s old) | `{ id }`: disconnects an OAuth or connect-code AI connection whose grant the gateway lost. `200 { id, status: "revoked" }` (idempotent), `401` bad signature, `404` other credentials. |
| `GET /sedra/app/businesses/{t}/ai/connections` | owner | `{ connections: [AIConnection] }`, see below |
| `POST /sedra/app/businesses/{t}/ai/connections/{id}` | owner | `{ access?, scopes?, name? }` changes the access level or permissions. It takes effect on the assistant's next call. |
| `POST /sedra/app/businesses/{t}/ai/connections/{id}/revoke` | owner | Disconnect. The credential stops working immediately; the assistant's next call fails. |
| `POST /sedra/app/businesses/{t}/ai/connections` | owner | Create a connect code (alternative method) |
| `team.members.remove`, `team.members.set_role` | owner | Additive result field `ai_connections_disconnected` |

### Connections list (`AIConnection`), for the Sedra apps

Compatible with Sedra for iOS builds 12 and 13: every earlier key keeps its type, and richer data is only under new
keys. Dates are ISO 8601 strings.

| Key | Type | Meaning |
| --- | --- | --- |
| `id`, `status` | string (required) | `status`: `active`; `waiting_for_assistant` (a connect code not yet redeemed); `code_expired`; `expired`; `revoked`. No new values: builds 12 and 13 show only `active` and `waiting_for_assistant` (as "Waiting for sign-in"). An OAuth approval that was never activated is **left out** of the list: still waiting for the code exchange (until the apps can show it as its own state, APL-182), withdrawn because the choices changed, or expired. It never authenticated; the audit log keeps it. |
| `name`, `client_name`, `kind` (`oauth`, `api_key`), `access` (`read_only`, `assistant`), `role`, `connected_at`, `last_used_at`, `expires_at`, `created_at`, `platform`, `identity`, `verified_domain`, `metadata_host` | string or null | as before (`metadata_host` is new, same type) |
| `scopes` | string[] | the permission ids |
| `method`, `redirect_host`, `authorized_by` | string or null | `authorized_by` is the authorizing person's user id |
| `lifecycle` | string, new | normalized: `pending`, `active`, `expired`, `revoked` |
| `access_detail` | object or null, new | `{ key, role, label { en, ar } }` |
| `permissions` | array, new | `[{ scope, en, ar, group }]` in the person's words |
| `group_key` | string or null, new | the assistant: `client_id` + `\|` + redirect host. The same key means the same app (for "connected N×" and spotting duplicates); null for connect codes and developer keys |
| `authorized_by_me` | boolean, new | the signed-in owner authorized it |

Notifications: `type: "ai_connection"` with `tenant_id`, `deep_link: "sedra://business/{tenant}/ai"` and
`route: "business.ai"` (connected; and disconnected because the authorizing person lost access).

MCP coverage: connection management is human-only (`EX.credentials`), and the consent itself happens outside MCP.

### Verified identity is attested by the gateway

Core records a client as verified (`identity: verified_domain`) only when the call is signed by the gateway: headers
`x-sedra-client-cimd` (the URL-encoded client_id), `-ts` and `-sig` (HMAC-SHA256 with `MCP_GATEWAY_SHARED_SECRET` over
`cimd:<client_id>.<unix seconds>`, at most 60 s old), meaning the OAuth library resolved that client_id through its
metadata document. The client_id must also be pinned (`VERIFIED_CIMD_CLIENTS`). A direct API call (for example from
the Sedra app or a script) can never claim a verified identity. Until the secret is set, Core records every client as
unverified, although the gateway's consent page still shows its own verified line for pinned CIMD clients.

### Client IP for rate limits

Core takes the caller's IP from one helper, `clientIp(req)` (`lib/foulad/client-ip.ts`), used by every limiter. It
never trusts `cf-connecting-ip` or the left-most `x-forwarded-for` (api.sedra.one is a direct Railway CNAME, so a
caller could choose them). Order: the gateway's forwarded IP (`x-sedra-client-ip`, `-ts`, `-sig`: HMAC-SHA256 with
`MCP_GATEWAY_SHARED_SECRET` over `<ip>.<unix seconds>`, at most 60 s old); then the right-most `x-forwarded-for`
entry (the one appended by the platform proxy in front of Core; everything to its left is whatever the client sent);
then the socket address. Until the secret is set, sign-ins through the gateway share the gateway's address budget
(safe, but stricter).

**An arbitrary client-supplied `X-Real-IP` is never trusted by default.** `SEDRA_TRUSTED_IP_HEADER` (Core env, unset
by default) can name one proxy header to trust after the signed gateway IP, for example `x-real-ip`, but only once
production has shown that the platform overwrites it (use the diagnostics route below). `cf-connecting-ip` and
`x-forwarded-for` cannot be configured this way; `none` or unset means no such header.

### Client IP diagnostics (reserved test path)

`GET /sedra/app/diagnostics/client-ip` (also `/foulad/app/…`) shows how Core sees the caller's own request, to prove
the trust order without assumptions.

> Updated 2026-11-30: since #33 and #43 the developer secret is accepted only in local development and tests, and
> `FOULAD_DEV_AUTH_SECRET` has been removed from production. The QA credential is not accepted here, so this route
> never answers on production (it returns the framework's unknown-route 404). The production check described in the
> last bullet below can no longer be run this way; run it against a local or development backend, or add a
> separately reviewed production path.

```
curl -s http://localhost:9000/sedra/app/diagnostics/client-ip -H "x-sedra-dev-secret: $DEV_SECRET" \
  -H "X-Real-IP: 1.2.3.4" -H "X-Forwarded-For: 5.6.7.8"
```

- Guarded by the developer secret (`FOULAD_DEV_AUTH_SECRET`, 32+ characters, local development and tests only), sent in the `x-sedra-dev-secret`
  header, never in the URL, and never echoed. Without it (secret unset, header missing or wrong) the route does not
  answer: the request falls through to the framework's own unknown-route 404, identical to a path that does not
  exist. The developer sign-in itself keeps its 404 / 401 behaviour. 10 requests per minute, counted only after the
  secret matched (a 429 would otherwise reveal the route).
- Returns only this request's view: `ip`, `source` (`gateway_signed`, `trusted_header`, `x_forwarded_for_rightmost`,
  `socket`), `trusted_header`, `gateway_signature_configured`, `socket_address`, and `candidate_headers` (the
  caller's own `x-real-ip`, `x-forwarded-for`, `cf-connecting-ip`, `true-client-ip`, `forwarded`, `x-railway-edge`
  and gateway IP headers as received). Nothing is stored or logged, and nothing about other users is returned.
- Expected in production: the forged `1.2.3.4` and `5.6.7.8` never appear as `ip`. If `x-forwarded-for` arrives as
  `5.6.7.8, <your real address>`, the platform appends, and the default order is correct. Only if `x-real-ip` shows
  your real address despite the forged one may `SEDRA_TRUSTED_IP_HEADER=x-real-ip` be set.

## What OAuth sign-in validates (and where it is tested)

| Check | Where | Tests |
| --- | --- | --- |
| Authorization state: single use, bound to the browser | Gateway: KV state, atomic `AuthzClaim` claim before Core; `__Host-sedra_login` cookie for Apple and Google posts; CSRF token and same-origin check for every other post | `oauth-flow.test.mjs` (single use), `consent-double-submit.test.mjs` (repeated Allow: same outcome, same browser only), `login-binding.test.mjs`, `qa-apple-login-csrf.test.mjs`, acceptance (double submit, login CSRF) |
| Nonce bound to the authorization | Gateway keeps a random raw nonce per authorization and gives the provider only its commitment, lowercase hex SHA-256(raw), for both Apple and Google; it sends the raw nonce to Core. Core requires `token.nonce == SHA-256(raw)` (timing-safe) for every Apple audience and for every Google web client (`GOOGLE_WEB_AUDIENCES`, the storefront client and, always, the Sedra MCP web client), matched on `aud` or `azp`. The token carries only the hash, so someone holding a leaked web-client token cannot read the value Core asks for: posting the token with its own nonce claim, or with none, to the app or customer sign-in or linking routes is refused. The iOS client keeps its behaviour (nonce optional, compared as sent). | `login-binding.test.mjs`, `provider-signin.test.mjs`, `provider-tokens.unit.spec.ts` |
| Issuer | Core: Apple `https://appleid.apple.com`; Google `https://accounts.google.com` or `accounts.google.com` | `provider-tokens.unit.spec.ts` |
| Audience of the ID token | Core: `APPLE_AUDIENCES` (Services ID and app ids), `GOOGLE_AUDIENCES` (web and iOS client ids; `azp` must be listed too) | `provider-tokens.unit.spec.ts`, `mcp-provider-identity.unit.spec.ts` |
| Same account as the app (provider `sub`), no takeover by an unverified or non-authoritative email | Core `userForIdentity` | `mcp-provider-identity.unit.spec.ts`, `provider-account-linking.unit.spec.ts` |
| Buttons and provider posts fail closed without a well-formed id | Gateway | `provider-signin.test.mjs` |
| Signature | Core: provider JWKS, RS256 only | `provider-tokens.unit.spec.ts` |
| Account linking by email | Core: the `(provider, sub)` is the identity. A new Google or Apple sign-in joins an existing account by email only when the email is proven (Google: Gmail, or Workspace with `hd` equal to the domain; Apple: private relay, icloud.com, me.com, mac.com); otherwise `409 link_required` (`cause: email_not_authoritative`), nothing created, and the sign-in page shows Core's message ("Sign in with your usual method, then add Google from My Profile"). Linking then happens from a signed-in session (`POST /sedra/app/me/identities/{provider}/link`, audited). Same policy as the apps and shopper accounts ([ADR 0017](adr/0017-provider-identity-linking-policy.md)) | `provider-account-linking.unit.spec.ts` |
| Access-token audience at the MCP resources | Gateway: exact resource match (`/` or `/mcp`); refresh cannot switch | `routing.test.mjs`, acceptance (strict audience), the compatibility run |

## Gateway configuration

`wrangler.jsonc` vars (public identifiers, reviewed in git; never a client secret or private key). Owner setup steps: [auth-configuration.md](auth-configuration.md).
- `GOOGLE_WEB_CLIENT_ID` = `159424665790-ppahc0jvo883a5gf6k11rhd8altb8sl2.apps.googleusercontent.com`: a Google
  OAuth **Web application** client. Authorized JavaScript origin: `https://mcp.sedra.one`. Authorized redirect URI:
  exactly `https://mcp.sedra.one/authorize/google` (the sign-in page posts there, with no query string; the
  authorization is found from the ID token's nonce and must be listed in the `__Host-sedra_login` cookie). The same
  client id must be in Core `GOOGLE_AUDIENCES` (alongside the iOS client id); Core always treats it as a web
  audience, so its tokens are accepted only with the raw nonce whose SHA-256 they carry.
- `APPLE_SERVICES_ID` = `com.sedra.web`: a Sign in with Apple **Services ID** (primary App ID `com.sedra.app`, same
  team) with domain `mcp.sedra.one` and return URL `https://mcp.sedra.one/authorize/apple`. It must be in Core
  `APPLE_AUDIENCES` (alongside `com.sedra.app`). The App ID itself is not accepted here: Apple refuses web sign-in
  for an App ID, so the gateway hides the button for it.

Only ID tokens are used (no authorization code exchange), so neither provider needs a client secret. A button is
shown only when its id is well-formed AND Core lists the provider in `/sedra/app/auth/providers` (fail closed); the
POST handlers refuse everything when the id is not configured. Pages that load Google Identity Services send
`Referrer-Policy: strict-origin-when-cross-origin` (Google checks the page origin; only the origin is sent, never the
authorization's query string); every other page sends `no-referrer`.

### Account identity (Google and Apple)

Core maps a provider sign-in to a Sedra user by `(provider, sub)` only, never by the client the token was issued to
(`userForIdentity` in `apps/backend/src/lib/foulad/app-auth.ts`; tested in `mcp-provider-identity.unit.spec.ts`):
- Apple's `sub` is per developer team, so `com.sedra.app` (iOS) and `com.sedra.web` (MCP) give the same `sub` and
  reach the same account. Google's `sub` is per Google account, identical for the iOS and web clients.
- First sign-in with a provider: if the email is PROVEN (verified, and the provider is authoritative for it: Google
  Gmail or Workspace with a matching `hd`; Apple relay or Apple domains) and a Sedra user whose own email is proven has
  it (for example an email-code account), the identity links to that user. A verified but non-authoritative email at
  an existing account gets `409 link_required` (nothing created); otherwise a new user is created, with a synthetic
  `@users.sedra.invalid` address unless the email is proven. See [ADR 0017](adr/0017-provider-identity-linking-policy.md).
- Apple private relay addresses are verified by Apple and become the account email; they never match a real address.
- A platform administrator's account is never linked automatically (`link_required`).
- Audiences are additive comma lists: adding the web ids does not change iOS sign-in.

### Deploying Google and Apple sign-in (CORE-030)

Order matters: Core must accept the web audiences before the gateway shows the buttons.

1. Core (Railway, owner): `GOOGLE_AUDIENCES` contains the iOS client id AND the web client id; `APPLE_AUDIENCES`
   contains `com.sedra.app` AND `com.sedra.web`. Check (read-only): `curl -s https://api.sedra.one/sedra/app/auth/providers`
   lists `google` and `apple`.
2. Google Cloud console: the web client has the origin and redirect URI above; the OAuth consent screen is
   **In production** (in Testing only listed test users can sign in) with `sedra.one` as an authorized domain.
3. Apple Developer: the Services ID `com.sedra.web` has Sign in with Apple enabled, primary App ID `com.sedra.app`,
   domain `mcp.sedra.one`, return URL `https://mcp.sedra.one/authorize/apple`.
4. Make sure the two ids are not also Worker secrets (a var and a secret with the same name conflict):
   `cd foulad/apps/mcp-gateway && npx wrangler secret list` must not list `GOOGLE_WEB_CLIENT_ID` or `APPLE_SERVICES_ID`.
5. Deploy from `foulad/main` after merge: `cd foulad/apps/mcp-gateway && npm ci && npx wrangler deploy`.
   The output lists `env.GOOGLE_WEB_CLIENT_ID` and `env.APPLE_SERVICES_ID` among the bindings.

Verification after deploy (no sign-in needed for 1 to 4):
1. Start an authorization (Claude: add the custom connector `https://mcp.sedra.one`; or open
   `https://mcp.sedra.one/authorize?...` from any MCP client). The page shows "Continue with Google" and the Apple
   button; the browser console shows no CSP violation.
2. Response headers of that page: `content-security-policy` contains `script-src https://accounts.google.com/gsi/client
   https://appleid.cdn-apple.com/.../en_US/appleid.auth.js` (`/ar_SA/` on an Arabic page), `frame-src https://accounts.google.com/gsi/`; `referrer-policy`
   is `strict-origin-when-cross-origin`.
3. The Google button renders as a Google iframe (not an "origin not allowed" error).
4. Fail closed: `curl -si -X POST https://mcp.sedra.one/authorize/google -d credential=x` and
   `curl -si -X POST https://mcp.sedra.one/authorize/apple -d state=x` both answer 400 "Your session expired" (with a
   reference) and set no `__Host-sedra_sid` cookie.
5. Sign in with Google using an account that already uses Sedra in the iOS app with Google: the consent page shows
   the same name and the same businesses as the app (same account, no new user).
6. Same with Apple (including a "Hide My Email" account): same account as the iOS app.
7. Approve with a test business, check that the connection appears in the Sedra app (AI & Integrations), then revoke it.
8. If anything fails: remove the two vars (or revert the PR) and `npx wrangler deploy` again; the buttons disappear
   and connect codes keep working. Core audiences can stay (additive, harmless).

Secrets (`wrangler secret put`), to be set by the owner:
- `MCP_GATEWAY_SHARED_SECRET` (32+ characters): the same value as Core's `MCP_GATEWAY_SHARED_SECRET` (Railway). It
  signs the person's IP and the verified-client attestation.
- `SESSION_ENCRYPTION_KEY` (32+ characters): seals the Sedra session tokens kept in KV. **Required in production**:
  on https without it, sign-in is refused (503) instead of storing plaintext tokens. Changing it signs everyone out
  of the gateway (not out of their assistants). Local http development may run without it.

Bindings added: `AUTH_RATE_LIMITER` (10 per minute per key) and the `AuthzClaim` Durable Object (migration `v2`).

Without the Google and Apple ids (or with a malformed id), those buttons are hidden and email codes still work, provided production email
delivery is configured (`RESEND_API_KEY` and `SEDRA_EMAIL_FROM` in Core).

Phone sign-in appears automatically when Core enables merchant phone verification (`SEDRA_PHONE_VERIFICATION=1` with
Core-sent SMS configured, ADR 0018). The page `/authorize/phone` loads no Firebase Auth: only the Firebase app and App
Check builds and the reCAPTCHA Enterprise loader. It posts the phone number to `/authorize/phone/start`, and the
gateway asks Core to send the code (`POST /sedra/app/auth/phone/start`, with the shopper's signed IP, the reCAPTCHA
token pair and the App Check token). The code page posts to `/authorize/phone`, which signs in through
`POST /sedra/app/auth/phone/verify` `{ verification_id, code }`. The page reads its public keys from
`GET /sedra/app/auth/phone/config` (Core's `FIREBASE_WEB_API_KEY`, `FIREBASE_WEB_APP_ID`, `FIREBASE_APP_CHECK_SITE_KEY`,
`SEDRA_PHONE_RECAPTCHA_SITE_KEY`); it shows no phone form unless that config is on and complete (fail closed). The
page's CSP allows no Identity Toolkit or securetoken host.
Add `mcp.sedra.one` to the reCAPTCHA keys' domains and to `SEDRA_PHONE_RECAPTCHA_HOSTNAMES`. It is off in
production.

## Sign-in and consent pages

Server-rendered by the gateway (`src/pages.ts`, strings in `src/i18n.ts`), Midad style, English and Arabic.

- **Language**: `?lang=en|ar` (a link on the page; remembered in the `__Host-sedra_lang` cookie), else the assistant's
  OAuth `ui_locales` (kept with the authorization), else `Accept-Language`, else English. Arabic pages are
  `<html lang="ar" dir="rtl">` in Tajawal.
- **Provider buttons** follow the page language: Google's GIS button gets `data-locale`, and the page loads Apple's
  JS for that locale (`/en_US/` or `/ar_SA/appleid.auth.js`); the CSP lists exactly that one Apple URL. Both
  buttons are 320 x 40, pill shaped, white with an outline; each brand draws its own logo and label. Pages that load
  Apple JS allow `font-src data:` (Apple embeds its button typeface); no other page does.
- **Read only** greys out every write permission without script: CSS `:has()` swaps each write checkbox for a
  disabled, unticked stand-in while Read only is selected (switching back to Assistant shows the original again).
  The real checkboxes are still posted, so the gateway drops every non-`:read` scope when access is not `assistant`
  (`scopesForAccess`) and Core intersects again (`intersect_scopes`, viewer role). When nothing is left (for example
  only greyed-out writes were ticked), the page asks again ("Choose at least one permission") without calling Core;
  the gateway always sends an explicit, non-empty list.
- **Permissions** are grouped (Catalog, Inventory, Orders, Customers, Promotions, Reports, Website, Bookings,
  Business memory and AI workforce, Operations) in `<details>`, described in plain language; the scope ids are in a
  collapsed "Technical details".
- **What the assistant can do** (additive Core fields `access_levels[].areas`, `access_levels[].tools` and
  `access_levels[].scopes[].covers`, from `lib/foulad/ai-consent-coverage.ts`): per area (orders, payments, finance,
  bank accounts, expenses, quotations, purchasing, customers, helpdesk, products, stock, promotions, campaigns, website,
  bookings, marketplace, reports, business memory, AI workforce, plan and billing, business) how many things the
  assistant can **view**, **change** itself, or only **propose for your approval**. The counts are computed from the
  capability registry with the same rules as the MCP tool list (`merchant-only.ts` usableBy), so the page cannot claim
  more or less than the tools the granted scopes and role allow: every offered tool counts once, under the one scope that
  grants it (`__tests__/ai-consent-coverage.unit.spec.ts`). Each permission lists what it opens up, for the selected access
  level. A `:read` scope never grants a change: customer record changes need `customers:write`, preview links and
  domain checks need `storefront:write`, and a credential holding only read scopes, or seated as viewer, neither runs
  nor proposes a change. `operations:read` lists `approvals.revise`, which needs the original capability's scope, and
  says so in its own text; the spec fails for any new one. An older Core without
  these fields shows the previous page.
- **Why Manager at most**: an AI connection works at Viewer (Read only) or Manager (Assistant) level, never Owner, even
  when the owner connects it (`lib/foulad/ai-connections.ts` `ACCESS`, applied by `authorizeAssistant` in
  `ai-authorization.ts` through `issueApiClient`). Owner-only capabilities (team and permissions, connections, payment
  gateway settings, domains, subscription changes, reversing bank matches) therefore stay with people, and the sensitive
  payments scope (`payments:sensitive`) is never granted (`presetScopes`). The page explains the effect under Access. The cap is unchanged by this work, and no written rationale for it was found in the code history, ADR 0015 or the policy documents; the page copy only describes what the cap does (owner decision: confirm or reword).
- **Listed but refused**: `customers_notes_update` stays in the tool list only because it is in the published baseline (removing a published tool is a breaking change); it needs the people permission `customers.manage`, so every assistant call is refused with 403 `missing_permission`. The consent page does not count it as something the assistant can do. Hiding it needs an owner decision and a baseline change (`LISTED_THOUGH_REFUSED` in `merchant-only.ts`).
- **Error pages** say what happened (session expired, request blocked because it did not come from this page,
  Sedra unavailable, not configured, invalid request, credential not accepted) and show a random reference
  (`XXXX-XXXX-XXXX-XXXX`). The gateway logs it with a fixed reason code as
  `{"event":"mcp_authorize_error","ref":...,"kind":...,"reason":...,"status":...,"path":...}` in Workers logs; no
  state id, token or form value is logged or shown. A cancelled Apple sign-in is a notice on the sign-in page.

## Local testing note

`wrangler dev` presents requests as the production custom domain unless started with `--local-upstream`. Run it like
this (both endpoints are then `http://localhost:8790` and `http://localhost:8790/mcp`):

```
npx wrangler dev --port 8790 --local-upstream localhost:8790 --var FOULAD_API_URL:http://localhost:9000 --var PUBLIC_URL:http://localhost:8790
GATEWAY=http://localhost:8790 DEV_AUTH_SECRET=... node tools/e2e/mcp-oauth-acceptance.mjs
MCP_URL=http://localhost:8790/ node --test test/mcp-e2e.test.mjs test/oauth-flow.test.mjs   # and again with /mcp
```

With this branch's Core, also set `CORE_ACCESS_REVOCATION=1` for the acceptance check on removing an owner.
