Approval decisions are now atomic. `decideApproval` claims a pending approval with a single conditional update, so of two
simultaneous decisions (approve+approve, approve+reject) exactly one wins and the other receives a 409 `conflict`
(`details.reason: approval_already_decided`); the approved capability runs at most once. A repeat of the same decision by the
same approver returns the stored outcome (`replayed: true`) without running anything again, and a second decision while the
approved request is still executing is refused with `details.reason: approval_in_progress`. A claimed approval whose
reject hook or requester check fails is returned to pending. Additive: the response shape of a first decision is unchanged.
Covered on real Postgres by `integration-tests/http/approval-concurrency.spec.ts`.

Recovery of interrupted decisions reuses the existing `foulad-expire-approvals` job (heartbeat) and the audit log. Before the
approved capability starts, the approval is marked `result.execution = "started"`. A claim that never started (nothing ran) is
returned to pending by the sweep. A claim that started but has no recorded outcome after 30 minutes is uncertain: it becomes
`failed` with `result.execution = "uncertain"`, an audit row `approval_execution_uncertain` (visible in `operations.failed`) is
written, and it is never run again automatically. A claim can be released to pending only while no execution has started.
Stored outcomes: `executed` = completed, `failed` = failed (`result.execution: "failed"`) or uncertain (`result.execution: "uncertain"`).

Hardening (R3 review): the `result.execution = "started"` marker is one conditional write (still approved, same approver,
no result yet); if it matches no row (a stalled process whose claim was released and taken by someone else) the capability is
not invoked and the replay-or-conflict outcome is returned. If the execution or the recording of its outcome throws, the row is
recorded as failed + uncertain at once instead of staying approved. Every expiry (decision path, `foulad-expire-approvals`,
`foulad-expire-test-approvals`) is a SQL update guarded by `status = 'pending'`, and the claim refuses an expired request, so
expiry can never overwrite a claimed approval. The sweep ages a running execution from `result.started_at` and records
uncertain only for rows whose `result.execution` is `started`. A rejection whose reject hook did not finish (crash after the
claim) is finished by a retry of the same rejection by the same approver (hooks must be idempotent; marker `result.reject_hook`).
The sweep does not run reject hooks (they need the approver); those rows are completed by the approver's retry.
An approved execution refused with `details.reason = "refund_in_progress"` (a reason kept in `NO_SIDE_EFFECT_RETRYABLE_REASONS`;
nothing ran) is released by one conditional update (`approved`, `result.execution = started`, the claimant) back to `pending`
with `decided_by`, `decided_at` and `result` cleared and its notification re-opened; the approver gets a 409 `conflict` with
that reason and can retry. The refusal stays audited by the invoke audit row. Every other `ok: false` still ends `failed`, and
an exception after possible side effects still ends uncertain.
