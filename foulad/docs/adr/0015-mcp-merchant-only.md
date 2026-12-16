# ADR 0015: Sedra MCP is a merchant-facing capability only
Status: accepted (owner decision, 2026-11-30)

(Numbers 0012 to 0014 are taken by branch `docs/governance-ai-policy-2026-11-30`.)

## Decision

Sedra MCP is exclusively a merchant-facing capability.

- No Platform Admin or Super Admin tools are offered through MCP.
- An account that is both a platform administrator and a merchant operates strictly within its merchant permissions
  over MCP.
- People select and switch between the businesses they are authorised to manage.
- The existing owner, manager, operator and viewer permissions are respected.
- Business isolation and approval requirements are enforced in Sedra Core.
- Platform-wide revenue, merchant directories, infrastructure settings and administrative operations are never exposed.
- No privilege escalation through MCP tokens or tool calls.
- The same rules apply to Claude, ChatGPT and every future MCP client.
- Platform administration stays exclusively in Sedra's authorised administration interfaces (the Sedra app's
  administration screens on `/sedra/app/admin/*` and the platform console on `/admin/*`).

## Rationale

An MCP connection is a long-lived credential held by a third-party assistant and exposed to prompt injection from
business and customer content. Its blast radius must be one business and one role, chosen by that business's owner.
Platform powers (every business, platform revenue, customer directories, infrastructure) are never needed to run a
business, and they would turn one leaked token or one injected instruction into a platform-wide incident. Keeping
the rule in Core, not only in the gateway, means a header-capable client calling the Agent API directly, a future
gateway, or a gateway bug cannot widen access.

## Enforcement points

1. **One Core guard** (`apps/backend/src/lib/foulad/merchant-only.ts`):
   - `merchantOnlyActor` drops platform administration (and QA-reviewer powers) and keeps only the business memberships.
   - `actorFromApiKey` (`actor.ts`) always returns it for `sdr_ai_`, `sdr_int_` and legacy `fos_` credentials. Every
     OAuth grant of the MCP gateway carries one of these.
   - `invoke` (`pipeline.ts`) applies it again to every machine actor and to every request on the `mcp` channel,
     whoever the actor is.
   - There is no platform-administration scope. `platform:read` is the merchant's own "which businesses and features
     can I use".
2. **Platform-only capabilities.** They are refused with 403 by the pipeline. They are not described in the
   credential's catalog (`GET /sedra/agent/capabilities`, `platform.capabilities`), and the gateway never lists or
   calls them (`mcpCapabilities` in `apps/mcp-gateway/src/tools.ts`).
3. **Role-aware listing.** A capability is `usable` only when one of the credential's businesses grants its minimum
   role (`usableBy`). Core still checks the exact business, role, permission, module and status on every call.
4. **Administration routes refuse credentials.** `appActor` (`lib/foulad/app-auth.ts`), used by every `/sedra/app/*`
   route (through `appRoute` and directly, as app invoke and the payment attachment route do), answers 403
   `api_credential_not_allowed` to any API or connection credential before any session lookup. This includes all of
   `/sedra/app/admin/*`, which also requires a platform administrator session. `/admin/*` accepts only Medusa user
   sessions (401 for a credential).
5. **No credential beyond membership.**
   - Issuing a credential (`issueApiClient`), the OAuth consent (`authorizationOptions`, `authorizeAssistant`, in
     Merchant View), connect codes and connection changes (`updateConnection`) evaluate the person by their
     memberships only. The owner who issues for their own business is the consenting owner, so that key is active.
   - The platform administration console is the only other way to issue, and it needs the business owner's explicit
     consent (next section).
6. **Approvals stay in Core.**
   - Sensitive and money capabilities called by a credential only create approval requests (`pipeline.ts`).
   - `decideApproval` accepts only a person. No capability decides approvals.
   - A proposal made by a credential is decided with the approver's merchant permissions (`merchantOnlyActor`): a
     platform administrator who is not a member cannot approve it, and an approved money action runs without platform
     powers.
   - `rebuildRequester` refuses revoked, expired and pending requesting credentials.
7. **Every client is treated the same.** Client identity (verified CIMD or not) only changes labels on the consent
   page and in the app. It never changes scopes, roles or tools.

## Console-issued credentials: explicit merchant-owner consent

Owner requirement (2026-11-30): console issuance stays for legitimate merchant onboarding, subject to explicit
merchant-owner consent. Implementation: `lib/foulad/api-client-consent.ts`. The state lives in the credential's
existing JSON column (`scopes.pending`, `scopes.console`), like connect codes, so there is no migration.

- **Every console key starts pending, whatever the administrator's own memberships.**
  - Routes: `POST /sedra/app/admin/api-clients` and `POST /admin/foulad/api-clients` (platform administrators only;
    the second checks `requirePlatformAdmin`).
  - The request carries a required `purpose`, the requested scopes and role per business, and the key's expiry. The
    issuer is recorded.
  - The key has no business memberships until approval. `actorFromApiKey` and `rebuildRequester` refuse it, so it fails
    on the Agent API, over MCP and in approvals.
- **The owner reviews, then approves, reduces or rejects.**
  - `GET /sedra/app/businesses/:tenant/api-clients/requests` shows the requested permissions and role, purpose, issuer
    (name and email) and expiry.
  - `POST …/api-clients/:id/approve { scopes?, role? }` approves as requested or with fewer scopes or a lower role.
    Approval never grants more than was requested.
  - `POST …/api-clients/:id/reject` rejects the request.
  - These are people-only app routes for owners by real membership. Platform-administrator status counts for nothing,
    and credentials are refused, so none of this is reachable over MCP.
- **Concurrent decisions.** Each decision is a compare-and-set on the request's revision (one conditional UPDATE), so
  two owners deciding at the same moment cannot both finalize. The loser is asked to reload, and a business never gets
  a second membership row.
- **Several businesses.** Each business's owner decides for that business. The key gets only the scopes every approving
  business allowed. If no business approves, the key is revoked.
- **Expiry.** Pending requests expire after 7 days (`PENDING_TTL_DAYS`).
  - An expired request cannot be approved, and an expired expansion never blocks a new console change: it is expired
    (audited) first.
  - When it is next touched (approval or listing), an expired activation revokes the never-used key, and an expired
    expansion is dropped.
- **Changes.** `POST /sedra/app/admin/api-clients/:id/change { purpose, scopes?, tenants? }` handles later changes.
  - Reductions (fewer scopes, a lower role, fewer businesses) apply immediately, even when the same change also asks
    for more.
  - Anything wider (a new scope, a higher role, another business) goes back to the owners of the affected businesses,
    or of all of them when scopes are added. The current grant keeps working, and nothing extra applies until they
    approve.
- **Revocation.** Owners revoke immediately with `POST …/api-clients/:id/revoke`. Core checks the key on every call, MCP
  included, so the next call fails. Administrators can still revoke.
- **Audit and notification.**
  - Audit events: `api_clients.console_issue`, `api_clients.approve` (granted and requested), `api_clients.reject`,
    `api_clients.reduce`, `api_clients.change_requested`, `api_clients.request_expired` and `api_clients.revoke`.
  - Each event records the actor, business, key id and scopes, never a secret.
  - The business's owners are notified when a request is created.
- **MCP.** Platform administrator privileges never carry into MCP execution (enforcement point 1).

## Business switching

- **Today:** one connection serves exactly one business.
  - OAuth consent and connect codes create one membership.
  - `select_business` only sets the session's default `tenant`, and Core checks it against the connection's own
    memberships on every call. A business outside the grant answers `tenant_forbidden`, exactly like an unknown one.
  - To work on several businesses, a person connects the assistant once per business. In Claude this means one
    connector per business, or reconnecting with another business chosen on the consent page.
  - Credentials issued by the platform administration console may list up to 50 businesses. Each business's owner
    approves its part, and the same rules apply.
- **Follow-up design (not implemented):** one grant covering several businesses.
  - **Consent:** lists the businesses the person owns, each with its own access level. Core creates one membership
    per chosen business and records `authorized_by` per business.
  - **Revocation:** `revokeConnectionsAuthorizedBy` already detaches one business from a multi-business connection
    when its authorizer leaves.
  - **Switching:** `select_business` stays a default only. The tool list is filtered per selected business (role and
    modules), and the gateway sends `notifications/tools/list_changed` after a switch.
  - **Limit:** no business can be added to a grant after consent without a new consent by that business's owner.
  - **Before building:** owner approval of the consent page, a migration-free data shape (memberships already support
    it), and the tests below extended to two businesses with different roles.

## Mandatory tests

Any future MCP change must keep these passing:

- **Core unit tests:** `apps/backend/src/lib/foulad/__tests__/mcp-merchant-only.unit.spec.ts`. They cover the guard,
  the platform-only refusal and catalog, platform-wide data, roles, isolation and switching, and approvals (merchant view
  of the approver; expired, revoked and pending requesters). They also cover issuance and OAuth consent for
  administrators, the refusal on the app and administration API, and console consent:
  - a pending key is refused on every path;
  - administrators cannot approve;
  - an owner can approve, reduce or reject, and never beyond the request;
  - expiry blocks approval;
  - expansion goes back to the owner, and reductions apply at once;
  - revocation is immediate;
  - every event is audited, and owners are notified.
- **Gateway tests:** `apps/mcp-gateway/test/merchant-only.test.mjs`. They cover tool listing, platform-only calls, and
  the absence of any client-specific path.
- **End-to-end checks MO1 to MO7:** `tools/e2e/mcp-merchant-only-checks.mjs`, run by the MCP regression suite
  (`tools/e2e/mcp-acceptance.mjs`) locally and in CI, and on production test businesses with the QA identity (read-only
  checks and refusals; MO7 runs locally only and includes a pending console key refused on the Agent API and over
  MCP).

A new capability that is not tenant-scoped must be added to the reviewed list in the unit test, after a review for
platform-wide data.

## Consequences

- The MCP tool list no longer includes tools the connection's role always refused. Examples are `domains_add` and
  `business_profile_update` for Assistant access, and manager-level reads for Read-only access.
- An account that is also a platform administrator now sees its own businesses on the consent page. Previously it saw
  none. It can no longer connect a business it does not own.
- The merchant credential screen (`/sedra/app/businesses/:tenant/api-clients`) requires ownership by membership.
- Console issuance requires a `purpose`. Keys it issues stay unusable until the business's owner approves them in the
  Sedra app, which needs the owner review screen in Sedra Apple.
