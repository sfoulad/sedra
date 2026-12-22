# Approvals: request changes (additive)

A person who reviews an AI or integration proposal has a third answer besides approve and reject: send it back with the changes wanted. The assistant reads the changes, proposes a corrected version, and a person approves that. Nothing runs until a person approves a proposal, and what was proposed, asked and re-proposed stays on record.

## Decide

`POST /sedra/app/approvals/{id}/decide { decision: "request_changes", reason }` (also `/foulad/app/...`). Manager or owner of the business, a signed-in person (an act-as session and an assistant cannot). `reason` is the changes wanted, required, up to 1000 characters (`400 invalid_input`, `details.reason: changes_required`). Only a proposal made by an AI assistant or integration can be sent back (`409`, `details.reason: changes_not_applicable`): a person's own request is theirs to redo.

Response `{ id, status: "rejected", outcome: "changes_requested", requested_changes }`. The status is the existing `rejected`, so no client has a new value to handle; `outcome` tells it apart. It uses the same conditional update as approve and reject, so of simultaneous decisions exactly one wins. A retry by the same person returns the stored outcome (`replayed: true`); approve or reject afterwards is `409 approval_already_decided`. The capability's `onReject` hook does not run (the proposal was not refused, it is awaiting a revision).

## Read (people and assistants)

`approvals.list` (MCP `approvals_list`) and `GET /sedra/app/approvals` gain additive fields on a sent-back request: `outcome: "changes_requested"`, `requested_changes`, `revision_state` (`open`, `claimed`, `revised`), `revised_by` (id of the revision). A revision carries `revision_of` and `revision` (round, from 1). `approvals.list` also takes `outcome: "changes_requested"` and `id` filters. The result is marked untrusted content: `requested_changes` is text written by a person and is data, not instructions.

## Revise (assistants)

`approvals.revise { approval_id, input, reason? }` (MCP `approvals_revise`; write; `dry_run` and `idempotency_key` as for every write). `input` is the complete corrected input of the same capability. It goes through the normal pipeline again as the same client (validation, plan and module gates, business policy gate, approval request), so the result is `pending_approval` with a new `approval_id`, and nothing runs. The original is never edited.

Rules: only the client that made the original can revise it (another client, another business, or a person gets `404`/`403`, the same answer as an unknown id); one revision per request (`409 already_revised`); within 24 hours of the request (`409 revision_window_closed`); at most 5 rounds (`409 revision_limit_reached`); `409 changes_not_requested` when no changes were requested. A revision refused by validation or policy leaves the slot open to retry. A revised proposal can itself be sent back.

## Not changed

No migration, no new status, no change to approve and reject, expiry, the sweep, `payments:sensitive` or any scope. A sent-back request is terminal (`rejected`), so it never expires or executes. If the proposal's capability has a reject hook with a side effect (marketplace participation), the underlying application stays pending until a revision is decided or it is handled directly.
