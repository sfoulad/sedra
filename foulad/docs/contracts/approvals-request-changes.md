# Approvals: request changes (additive)

A person who reviews an AI or integration proposal has a third answer besides approve and reject: send it back with the changes wanted. The assistant reads the changes, proposes a corrected version, and a person approves that. Nothing runs until a person approves a proposal, and what was proposed, asked and re-proposed stays on record.

## Decide

`POST /sedra/app/approvals/{id}/decide { decision: "request_changes", reason }` (also `/foulad/app/...`). Manager or owner of the business, a signed-in person (an act-as session and an assistant cannot). `reason` is the changes wanted, required, up to 1000 characters (`400 invalid_input`, `details.reason: changes_required`). Only a proposal made by an AI assistant or integration can be sent back (`409`, `details.reason: changes_not_applicable`): a person's own request is theirs to redo.

Response `{ id, status: "rejected", outcome: "changes_requested", requested_changes }`. The status is the existing `rejected`, so no client has a new value to handle; `outcome` tells it apart. It uses the same conditional update as approve and reject, so of simultaneous decisions exactly one wins. A retry by the same person returns the stored outcome (`replayed: true`); approve or reject afterwards is `409 approval_already_decided`. The capability's `onReject` hook does not run (the proposal was not refused, it is awaiting a revision).

## Read (people and assistants)

`approvals.list` (MCP `approvals_list`) and `GET /sedra/app/approvals` gain additive fields on a sent-back request: `outcome: "changes_requested"`, `requested_changes`, `revision_state` (`open`, `claimed`, `revised`, `lapsed`), `revised_by` (id of the revision). A revision carries `revision_of` and `revision` (round, from 1). `approvals.list` also takes `outcome: "changes_requested"` and `id` filters; the outcome filter is a database query over every request sent back (not a page of recent rejected rows). The result is marked untrusted content: `requested_changes` is text written by a person and is data, not instructions.

## Revise (assistants)

`approvals.revise { approval_id, input, reason? }` (MCP `approvals_revise`; write; `dry_run` and `idempotency_key` as for every write). `input` is the complete corrected input of the same capability. It goes through the normal pipeline again as the same client (validation, plan and module gates, business policy gate, approval request), so the result is `pending_approval` with a new `approval_id`, and nothing runs. The original is never edited.

**A revision always waits for a person.** The pipeline is told the result must be a proposal. If the corrected input would no longer need a person's approval (a part-gated capability, where only some inputs need it, for example a price change in `catalog.variants.update`: the revised input drops the price change), the revision is refused with `409`, `details.reason: revision_not_gated`. Nothing runs and nothing is proposed, the original stays open for another revision, and the refusal is audited as `denied`. To make that change anyway the client calls the capability directly, as it could before. The link to the original (`revision_of`, `revision`) is written in the same create as the new approval, so a crash cannot lose it.

**Repeats.** The same revision again (same `input`) returns the existing proposal's `approval_id` with `replayed: true`, also when the link on the original was lost; a different input is `409 already_revised` with `details.revised_by` naming the existing proposal. Of two simultaneous revisions exactly one holds the claim and links; a claim abandoned for 120 seconds can be retaken, and a slower earlier attempt that finishes afterwards cannot link and its proposal is withdrawn, so two approvable revisions of one request never exist.

**Scope.** `approvals.revise` itself needs `operations:read` and viewer role, and the revised input then goes through the original capability's own checks as the same client, so the credential must also hold that capability's scope and role (a missing scope is refused like any call, and the request stays open). `approvals_revise` is a registered MCP tool, intended: assistants revise their own proposals; people cannot.

Rules: only the client that made the original can revise it (another client, another business, or a person gets `404`/`403`, the same answer as an unknown id); one revision per request (a different second revision is `409 already_revised`); within 24 hours of the request (`409 revision_window_closed`); at most 5 rounds (`409 revision_limit_reached`); `409 changes_not_requested` when no changes were requested. A revision refused by validation or policy leaves the slot open to retry. A revised proposal can itself be sent back.

## Not changed

No migration, no new status, no change to approve and reject, expiry, the sweep, `payments:sensitive` or any scope. A sent-back request is terminal (`rejected`), so it never expires or executes. ## Not revised in time

If the proposal's capability has a reject hook with a side effect (marketplace participation), the hook is not run when changes are requested (the proposal is not refused). A sweep (the approvals expiry job, every 15 minutes) finds requests for changes nobody revised within 24 hours, claims them with one conditional update (a revision that took the slot first wins), runs the capability's reject hook as the person who sent it back, and ends the request `revision_state: "lapsed"`. A failed hook is retried by the next run. Capabilities without a reject hook just show `lapsed`.

## Audit

Requesting changes writes an audit row with `status: "denied"` (the audit status values are unchanged: a new value would need a migration and every audit reader to learn it) and `result_summary: { approval_id, decision: "request_changes", outcome: "changes_requested", comment_excerpt (first 120 characters, redacted), comment_sha256 }`. A refused revision is a `denied` row (`conflict: The revised proposal would run without a person's approval...`).
