Approval decisions are now atomic. `decideApproval` claims a pending approval with a single conditional update, so of two
simultaneous decisions (approve+approve, approve+reject) exactly one wins and the other receives a 409 `conflict`
(`details.reason: approval_already_decided`); the approved capability runs at most once. A repeat of the same decision by the
same approver returns the stored outcome (`replayed: true`) without running anything again, and a second decision while the
approved request is still executing is refused with `details.reason: approval_in_progress`. A claimed approval whose
reject hook or requester check fails is returned to pending. Additive: the response shape of a first decision is unchanged.
Covered on real Postgres by `integration-tests/http/approval-concurrency.spec.ts`.
