# Act as Business: contract for Sedra Apple

Status: **Beta. Implemented on branch `feat/act-as-business`, not deployed.** Build against it once Core announces the
deployed commit. Additive only: no existing field, route or MCP tool is removed or renamed.

A platform administrator can work inside one business (mainly to edit its website) **without becoming a member**. The
access is an explicit, audited, time-limited grant. Administrators are never added to the business's team, and the
business's owners can see every session.

## Flow

1. The administrator starts a grant (platform context, recent sign-in): `POST /sedra/app/admin/act-as`.
2. The app sends `X-Sedra-Act-As: <grant id>` together with the normal session on merchant requests for that business.
3. The administrator ends it (`POST .../end`) or it expires after **30 minutes**. Start again for another 30 minutes.

## Endpoints

All also exist under `/foulad/app/...` (legacy path, identical behaviour).

### `POST /sedra/app/admin/act-as`

Platform administrators in the platform context only (not Merchant View, `X-Sedra-Context: merchant` gives `403`).
A recent sign-in is required (`403`, `reason: recent_auth_required`; optional `reauth` as on other sensitive admin
actions). The business must exist; a test business is refused (`404`) unless the caller sees test businesses, and QA
or test-confined sessions may act on test businesses only (`403`, `reason: test_session_confined`).

```json
{ "tenant_id": "ten_... (or handle)", "reason": "3 to 300 characters, trimmed" }
```

```json
{ "grant": { "id": "aag_...", "tenant_id": "ten_...", "business_name": "Act Shop A", "role": "manager",
             "reason": "Edit the website for the owner", "started_at": "...", "expires_at": "..." },
  "already": false }
```

One active grant per administrator and business: starting again returns the existing grant (`200`, `already: true`;
the new reason is ignored). Audit row: capability `platform.act_as.start`, class `sensitive`, channel `admin`,
`result_summary: { grant_id }`. The business's owners get a notification (`data.type: "act_as"`,
`data.kind: "act_as.started"`, specialist `general`; the title carries no reason text, the reason is in the sessions list).

### `GET /sedra/app/admin/act-as`

`{ "grants": [ { "id", "tenant_id", "business_name", "role", "reason", "started_at", "expires_at" } ] }`: my active grants.

### `POST /sedra/app/admin/act-as/{id}/end`

Ends one of my grants now (`ended_by` me, `end_reason: "ended"`). Idempotent: an ended or expired grant returns `200` with
its state. Someone else's or an unknown id: `404`. Response: `{ "grant": { ..., "state": "ended", "ended_at": "..." }, "ended": true|false }`.

### `GET /sedra/app/businesses/{tenant}/act-as-sessions?limit=`

**Owners only** (`403` for managers and everyone else). Newest first, `limit` 1 to 100 (default 20):

```json
{ "sessions": [ { "id": "aag_...", "admin": { "id": "usr_...", "name": "..." }, "reason": "...",
                  "started_at": "...", "expires_at": "...", "ended_at": null, "state": "active | expired | ended" } ] }
```

Not an AI operation: listed as a documented MCP exemption (`docs/mcp-coverage.md`).

## Using a grant

Header `X-Sedra-Act-As: <grant id>` with the normal `Authorization: Bearer <session>` on merchant routes
(`/sedra/app/businesses/{tenant}/...`, `/sedra/app/invoke/{capability}`, `/sedra/app/me`, and the other `/sedra/app/*`
merchant routes). Platform routes (`/sedra/app/admin/*`) ignore it.

While the header is valid the person holds the **manager** role in the granted business only (a higher real role is
kept), with no vendor scope. Permissions are the manager defaults for that business, with no per-person grants or
withdrawals. Other businesses are unaffected. Without the header the administrator still cannot open the business
(`403`, `not_a_member`).

A header that does not validate is refused, never ignored: `403`, code `forbidden`, `error.details.reason`:

| reason | meaning |
| --- | --- |
| `act_as_invalid` | unknown grant, not yours, or not a person session |
| `act_as_expired` | past `expires_at` |
| `act_as_ended` | ended with `/end` |
| `act_as_not_platform_admin` | the signed-in person is not a platform administrator |

## Audit

Every audit row written while acting keeps the administrator as the actor (`actor_type: user`, `actor_id`) and adds the
grant: channel `act_as` and `result_summary.act_as_grant: "<grant id>"` (merged into the row's summary). This holds for
every audit row: capability invocations (including refused ones) and the merchant routes that write audit rows outside
the capability pipeline. The administrator's identity and the impersonation session id are on every row.

## Not allowed

- **Financial writes (owner decision 2026-12-08).** While acting, an administrator cannot record or confirm payments,
  record or reverse refunds, issue refunds, create orders, or write finance, accounting, banking, purchasing, VAT or
  subscription data. The capability is refused: `403`, code `forbidden`, `error.details.reason: act_as_financial_write`,
  and the refusal is audited with the grant. The financial permission keys (`payments.record`, `payments.confirm`,
  `payments.refund_record`, `payments.reverse`, `expenses.record`, `invoices.issue`, `banking.manage`,
  `purchasing.manage`, `vat.manage`) are reported `allowed: false`, `source: act_as_restricted` in the permission
  listings. Reads of the same data stay allowed. Apple: hide or disable these actions while a grant is active. A registry test fails when a new non-read capability
  whose name or title mentions payment, refund, payout, commission, invoice, expense, bank, billing, subscription or
  VAT is neither blocked nor allow-listed with a reason.

## Kill switch

`SEDRA_ACT_AS_ENABLED=0` (also `false`, `off`, `no`) turns the feature off: start, end and list answer `404 not_found`,
and the `X-Sedra-Act-As` header is ignored, so a running session stops at once. It is on when unset. Whether
production should default to off is an owner decision.

- Owner-only actions stay refused by role (`403`), for example removing the business, billing and subscription changes.
- Team members, invitations and permissions; AI connections, API clients and other credentials; payment gateway
  credentials: owner actions, refused.
- Any other business: `403`.
- Deciding approvals: an acting administrator may propose an approval-gated action (for example publishing the
  website) but never decide it (`403`, `reason: act_as_cannot_decide`). The business's owners and managers decide; the
  approved action then runs as the person who approved it.
- Test businesses for a caller who does not see test businesses.
