# Business policy enforcement gate

Status: implemented on `feat/business-policy-gate` (PR 59); not deployed until merged. The policy library, `memory.policies.*` and
`memory.policies.check` are already on main. This gate is the enforcement hook in the capability pipeline.
Code: `apps/backend/src/lib/foulad/business-policy-gate.ts`, call site `pipeline.ts` (`runGate`).

## What it does

For write capabilities that have a policy adapter (`promotions.create`, `catalog.prices.bulk_update`), the pipeline checks the
call against the business's active, checkable policies (`business-policy.ts`).

| Caller | Violation of a `block` policy | Violation of a `warn` policy |
| --- | --- | --- |
| Machine actor (api_client, device, system: any actor type other than `user`) | Refused: 403 `forbidden`, `details.reason = policy_violation`, `details.violations` | Allowed, `meta.policy_warnings` |
| Person (`user`) | Allowed, `meta.policy_warnings` | Allowed, `meta.policy_warnings` |
| Approved execution (a person approved the proposal) | Allowed, `meta.policy_warnings` | Allowed, `meta.policy_warnings` |

Default: ON (owner decision for PR 59). It acts only where an applicable active policy exists for the business and capability. No
applicable policy (or only guidelines) means no behaviour change. Capabilities without an adapter, and every read, never reach the
policy store.

## Where it sits in the pipeline

After authentication, scope, rate limit, tenancy and role, permission, suspension, plan and module gates, and input validation; for a
real write also after the idempotency-key check and the replay lookup; before any approval request, handler or other side effect.
A dry run evaluates the gate before its preview (it has no idempotency record), so assistants learn early. Consequences:

- A replay (same key and request) returns the stored response with status `replayed` and is not re-evaluated: a stored success never
  turns into a refusal, and a replay adds exactly one audit row (`replayed`).
- A refusal is not stored as an idempotency record: retrying with the same key after the policy or the call changes is evaluated again.
- An approved execution is never refused by the gate (it only warns), so approval replays cannot be double-refused. The pipeline's
  approval status transition already prevents a second execution.

## Fail closed

Each checked write does one fresh, time-limited (2 s) read of the business's active policies. It is never cached for decisions, so a newly
activated policy applies at once. If the policy evaluation cannot complete for a machine actor:

| Situation | Result |
| --- | --- |
| Policy read fails or times out, last read of this business and capability (same process, at most 5 minutes old) showed no applicable policy | Allowed, logged |
| Policy read fails or times out, last read showed an applicable policy | Refused |
| Policy read fails or times out, nothing known (cold process, or the last read is older than 5 minutes) | Refused (residual case: a policy might apply) |
| Read worked, adapter errors or times out | Refused |
| An applicable policy is malformed (invalid params), or a policy row has an unknown rule type | Refused |
| The read returns 200 active policies (the read cap, so the set may be truncated) | Refused (`policy_malformed`), warning logged. Silently ignoring policy 201 onward would fail open |

A refusal is 403 `forbidden`, `details.reason = policy_check_unavailable`, `details.cause` one of `store_unavailable`, `store_timeout`,
`adapter_error`, `adapter_timeout`, `policy_malformed`. People and approved executions are not refused by an evaluation failure (the gate
never refuses them); the failure is logged.

## Emergency disable

- Whole deployment: `SEDRA_DISABLE_POLICY_GATE=1` (Railway variable, redeploy), like every release switch (`feature-flags.ts`). When a
  running process first sees the switch changed it writes one audit row (`policy.gate.global_disabled` / `policy.gate.global_enabled`,
  actor `system:policy-gate`), and a process that starts with the switch set logs a warning at boot
  (`[business-policy] policy gate DISABLED at boot ...`, `src/loaders/policy-gate-boot.ts`). The change itself is an infrastructure
  change and cannot be audited in the app: the Railway variable history is the evidence of when it was changed or reverted, and a
  re-enable is not otherwise audited (each instance writes at most one audit row at its first checked write after a restart).
- One business: `POST /sedra/app/admin/policy-gate { tenant, disabled, reason }`, platform administrators only, never offered to MCP,
  merchants or assistants. Sets the business setting `policy_gate_disabled`. Idempotent (repeating the state returns `changed: false`
  and writes nothing). Every call is audited (`policy.gate.disable` / `policy.gate.enable`, with the reason). `GET ?tenant=` shows both
  switches. A switched-off gate also ends fail-closed refusals for that business.
  The audit row is written first and a failed audit write fails the call, so a change cannot succeed unaudited. The route needs the
  database: during a database outage the only escape is the global environment variable (a restart).

## Audit

Every refusal is a `denied` audit row of the capability with `error` (`forbidden: ...`) and
`result_summary.policy_gate = { outcome: refused_violation, policy_ids }` or `{ outcome: refused_unavailable, cause }`.

## Overhead (measured, in-memory store; excludes the database query)

Gate cost per checked write: no policy 3 us, one policy 6 us, 200 policies (the read cap) 207 us. These figures are CPU only and
exclude the indexed database read that every checked write adds; that read is not measured here. Non-checked capabilities and reads: zero
(no store read). The single added database read is the indexed `foulad_business_policy` lookup by tenant and status (limit 200) that
`memory.policies.check` already performs. Lists are capped at 200 active policies.

## Known limits

- The independent R3 security review is still required before merge.
- The global switch is an environment variable; its change is audited only when a process observes it.
- The last-known state is per process memory: every restart or new instance starts cold, so during a store outage a cold process
  refuses assistants on checked writes (`promotions.create`, `catalog.prices.bulk_update`) until a read succeeds.
- During an outage a business whose last read (same process) showed no applicable policy is allowed for up to 5 minutes
  (`STALE_OK_MS`); a policy activated inside that window is not enforced until the store is back.
- The per-business disable route needs the database. In a database outage the only escape is `SEDRA_DISABLE_POLICY_GATE=1` (restart).
- A business with 200 or more active policies is refused for assistants (see Fail closed) until policies are reduced or the gate is
  switched off for it.
- Approval previews carry `policy_warnings` when a warning applies, so the approver sees them next to the proposal.
