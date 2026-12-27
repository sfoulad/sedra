# Approvals: decision audit visibility (additive)

Who decided an approval, in what capacity, when and through which channel, shown to the people and assistants that may read approvals and the audit log. Everything here is additive: no existing field changes shape, no migration, no new status.

## What is recorded, and when

When a person decides (approve, reject or request changes) and wins the single conditional claim, the pipeline appends one audit row: capability `approvals.decide`, `action_class` `sensitive`, `status` `success`, `actor_type`/`actor_id` of the decision-maker, `channel` `app` or `web` (plus the existing `.qa` suffix for a QA session). `result_summary` holds `{ approval_id, decision, decision_audit }`. `decision_audit` is written at that moment and never inferred later:

| Field | Meaning |
| --- | --- |
| `decided_by.id` | opaque user id of the decision-maker (never an email, phone or auth identity) |
| `decided_by.type` | `member`, `owner`, `platform_staff`, `qa_test` (the types `system` and `ai_assistant` exist for completeness and can never be recorded as a decision-maker, see below) |
| `decided_by.role` | the role held in that business at that moment (membership role), or `platform_admin` for platform staff without a seat |
| `decided_at` | the instant of the claim |
| `source` | `app` (the Sedra app API route `/sedra/app` and `/foulad/app`), `web` (the Core admin route `/admin/foulad`), `api` reserved |
| `requested_by` | id and type (`ai_assistant`, `person`, `platform_staff` for act-as, `qa_test`, `system`) of the requester, from the approval row. A person requester is typed `person`: the role they held when requesting is not recorded |
| `decided_by_requester` | the same person requested and decided |
| `payload_hash` / `revision` | sha256 of the approved input (as stored, canonical JSON) and the revision round when it is a revision |

The completed run adds `executed_at` to the approval's `result` (existing JSON column) and links its own audit row with `result_summary.approval_id` when the run returns an object. Reject and request-changes rows keep the audit rows they always had.

No name, email, phone, IP or device id is stored in this snapshot. A display label is resolved when a view is built.

## What is shown

One allow-list projection (`approval-decision-audit.ts`, `decisionBlock`) is used on every surface and is built from named fields. Surfaces:

- `GET /sedra/app/approvals` (and `/foulad/app/approvals`): `decision` and `is_test` on each approval; owners also get `rapid_decision` (see below).
- MCP and app `approvals.list`: `decision` and `is_test` on each row.
- MCP and app `operations.audit_log`: `is_test` on every row; rows of an approval-gated action (pending, decision, executed run) carry `approval` (the same block). New optional input `is_test` (boolean).
- `operations.activity`: events carry `is_test`, and `approval` when they belong to an approval.
- Platform staff: `GET /sedra/app/admin/audit` (rows gain `approval_id`, `approval`, `is_test`; new query `is_test=true|false`), `GET /sedra/app/admin/approvals` and `GET /admin/foulad/approvals` (`decision`).

The block (a snapshot is used only while it still matches the approval row, same person and instant; otherwise the row reads as not recorded): `recorded`, `decision` (`approve`, `reject`, `request_changes`, `expired`), `decided_by { id, label, type, role }`, `decided_at`, `executed_at`, `requested_at`, `requested_by { id, label, type }`, `decided_by_requester`, `source`, `payload_hash`, `has_payload_hash`, `revision`, `is_test`. Assistants get `payload_hash: null` with `has_payload_hash: true` (an unsalted hash of the input would let them test guesses at fields minimised elsewhere); people and platform staff get the hash.

## Minimisation

- Who sees a name (`audienceFor` in `approval-decision-audit.ts`): platform staff see names for everyone. Owners and managers of the business see the name of a current member of that business (a decision, a requester). Viewers, operators and vendor-seat users see the decision, its time and a role label (`owner`, `manager`, ...) but never a person's name. Assistants (MCP, API credentials) get only a generic label (`Business owner`, `Team member`, `Manager`, `Sedra support`, `Test identity`, `AI assistant`) with the opaque id. A name that cannot be tied to a current member (a decision recorded before the snapshot existed, a requester who holds no seat) is not shown to merchants.
- Platform staff are never named to merchants or vendors: their decisions and act-as requests read `Sedra support` and carry no id (`id: null`) outside the platform view.
- Owner decision (not stated in the earlier contract, applied here as the safer rule, to be confirmed by the owner): viewers and vendor seats see a role label instead of a name.
- Email, phone, IP and device identifiers of the decision-maker never appear in any of these views; tests assert the raw bodies.
- Decisions on test businesses stay hidden from non-QA actors by the existing QA visibility rules; this change widens nothing.

## Historical rows

An approval decided before this was recorded has no snapshot. It is shown with `recorded: false` and the explicit string `not_recorded` for `decision`, `decided_by.type`, `decided_by.role`, `source`, `payload_hash`, `decided_by_requester` and (when it completed) `executed_at`. `decided_by.id` and `decided_at` come from the existing columns, as they always did. Nothing is backfilled. An `expired` approval, and a revision withdrawn because another took its place (`superseded_revision`), are shown as the system's outcome (`decided_by.type: system`, labels `Expired automatically`, `Withdrawn automatically`), not a person's decision. A historical decision-maker is labelled `Decision-maker` (not guessed from anything).

## Who can decide

Only a signed-in person can decide: `decideApproval` refuses API clients (assistants), `system` and `device` actors, and act-as sessions. Test and QA identities decide only through QA sessions and are typed `qa_test`. No scheduled job or retry decides: `expire-approvals` only moves pending requests to `expired`, and the interrupted-decision sweep only returns a claim to pending or records an uncertain outcome. The same person may still request and approve their own request when it was a person's sensitive action; that is not refused by this change and is made visible with `decided_by_requester`.

## Test and QA marker

`is_test` uses the rules of the platform reports (`production-metrics.ts`: `qaApprovalSql`, `qaAuditSql`: test business, `.qa` channel, flagged identity) plus a flagged decision-maker on the approval, computed when the view is built. `operations.audit_log { is_test }` and `GET /admin/audit?is_test=` keep only test rows (`true`) or only production rows (`false`); omitting them changes nothing.

## Rapid approvals (owners, read only)

`rapid_decision { rapid, rapid_in_hour }` on `GET /approvals` for owners: `rapid_in_hour` counts approvals the same decision-maker decided within 30 seconds of their creation within one hour of this one in the page returned; `rapid` is true at 5 or more. It is computed from timestamps already fetched, stores nothing and changes no decision.
