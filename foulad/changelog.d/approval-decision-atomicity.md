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
