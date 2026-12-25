# Act as Business: contract for Sedra Apple

Status: **Beta. Deployed (sfoulad/sedra PR 281, production version bd759a6), disabled by default.** Every act-as route
answers 404 until the owner sets `SEDRA_ACT_AS_ENABLED=1`; build against this contract and do not ship the screens as live until Core announces it is enabled. Additive only: no existing field, route or MCP tool is removed or renamed.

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

Signing out ends the administrator's grants (additive, no field changes): `POST /sedra/app/auth/logout`, revoking the calling session, `POST /sedra/app/me/sessions/revoke-all` with `keep_current: false`, and an administrator revoking the person's sessions all set `ended_at` on every open grant of that person (`end_reason: "signed_out"` or `"sessions_revoked"`) and write a `platform.act_as.end` audit row. A later sign-in then gets `act_as_ended` for that grant and starts a new one.

**Session binding (additive).** A grant is bound to the session it was started from and is usable only from that session: presented from any other session of the same administrator it is `403 act_as_invalid`. Starting again from a different session ends the grant bound to the old session (`end_reason: "ended"`) and returns a new grant (`already: false`). A grant also ends (`end_reason: "session_revoked"`) when its session ends by refresh-token reuse, by being revoked from another session, by sign-out everywhere that keeps only another session, or by a phone-number change. Ending is idempotent and audited once. The administrator's revoke of a person's sessions answers `503`, `reason: session_cleanup_incomplete` (retry) if cleanup could not finish.

**Financial downloads are refused while acting (owner decision 2026-12-22).** Invoice and quotation PDFs, expense receipts, payment receipts and attachments, and party-level or ledger-level reports (`finance.erp_report` other than the aggregate reports vat, vat_return, closed_periods, cash_flow, trial_balance, profit_and_loss, balance_sheet, fixed_assets, budget_vs_actual, cost_center_pl, product_profitability) answer `403`, `reason: act_as_financial_download`, before anything is read or issued. Each attempt writes an audit row `act_as.download_denied` (kind and id only). Aggregate reads stay available.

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
  `payments.refund_record`, `payments.reverse`, `orders.returns.receive`, `expenses.record`, `invoices.issue`, `banking.manage`,
  `purchasing.manage`, `vat.manage`) are reported `allowed: false`, `source: act_as_restricted` in the permission
  listings. Reads of the same data stay allowed. Apple: hide or disable these actions while a grant is active. A registry test fails when a new non-read capability
  whose name or title mentions payment, refund, payout, commission, invoice, expense, bank, billing, subscription or
  VAT is neither blocked nor allow-listed with a reason.

## Enabling and the kill switch

Act as Business is **off by default** (owner decision 2026-12-09). It is enabled only with `SEDRA_ACT_AS_ENABLED=1`
(also `true`, `on`, `yes`) on the Core service. Any other value, including `0`, and an unset variable, is off, which is
also the emergency kill switch and takes effect on the next request. While off, start, end and list answer
`404 not_found`, and the `X-Sedra-Act-As` header is ignored, so a running session stops at once. Apple: treat 404 on
`POST /sedra/app/admin/act-as` as "not available"; do not show the entry point.
