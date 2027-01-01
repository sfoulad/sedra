# ERP provider fee events (Core side, off by default)

Core mirrors sedra-erp `docs/core-contracts/erp-provider-fees.md` (ERP `endpoint/sedra_erp/fee_events.py`, merged in sedra-erp PR 133). This page is Core's side only: what is built, what is refused before anything is written, and what is deliberately not connected yet. Code: `apps/backend/src/lib/foulad/erp/psp-fee-event.ts` (contract mirror), `psp-fee-build.ts` (pure builders), `psp-fee-emit.ts` (outbox emitter).

## Activation

`SEDRA_ERP_PSP_FEE_EVENTS` is fail closed: only `1`, `true`, `on` or `yes` turns it on, and it is unset in production. With it off the emitter reads nothing and writes nothing (`skipped: psp_fee_events_disabled`). It also needs `erp_sync` on and a ledger for the business (the usual ERP gate). It is listed in the production registry.

There is no route, capability or MCP tool for these events. The emitter takes a decision a person has already approved inside Core; the caller that collects the proposal and the approval is a separate piece of work (open question in the PR).

## The four events

All fields are exactly ERP's; Core sends nothing else (tenant, environment, evidence kind and the decision id stay in the outbox `meta.core`). Money is a decimal string with exactly 3 places, BHD only, never a number, never rounded.

| Event | Fields | Event id (idempotency key) |
| --- | --- | --- |
| `psp_fee.returned` | `date, original_event_id, fee_returned, fee_return_reference` | `pfret_<provider reference>`: the same provider reference is one event whatever the original |
| `psp_fee.corrected` | `date, original_event_id, amount, reason, evidence_reference, proposed_by, approved_by` | `pfcor_<decision id>` |
| `psp_fee.hold_resolved` | `date, held_event_id, outcome (post, dismiss), reason, evidence_reference, proposed_by, approved_by`, with `post` of a held payout also `fee_already_booked` and `receipt_event_ids` (and optionally `distinct_payout_event_ids`) | `pfres_<decision id>` |
| `psp_fee.receipts_settled` | `date, provider, receipt_event_ids, reason, evidence_reference, proposed_by, approved_by` | `pfset_<decision id>` |

Ids are lower case, at most 96 characters of `[a-z0-9_.:-]`; a key with another character, or too long, is hashed. A replay of the same decision is the same row (`exists`); a changed decision under the same id is `refused: idempotency_conflict` and the stored row stands. A decision ERP refused needs a new decision id.

## What Core refuses before writing (nothing is enqueued)

| Rule | Reason |
| --- | --- |
| Not BHD | `unsupported_currency` |
| Amount not an exact 3-place string, not positive | `invalid_amount` |
| The original is not this business's own row (another business's id reads the same), or is a sandbox row seen from production | `original_not_found` |
| A production decision on a sandbox original and the reverse | `original_not_found`, `environment_mismatch` |
| A business with `settings.test_business`, and any row of a gateway whose provider id contains `sandbox`, is sandbox; everything else is production | (classification) |
| The original carries no fee Core knows of, or the fee is already returned or corrected in full | `fee_not_booked`, `fee_exceeds_booked` |
| A provider reference that already returned a fee in this business | `fee_duplicate` |
| Dated before the original | `date_before_original` |
| Missing reason or evidence, or evidence not named by source kind | `evidence_required` |
| Proposer equals approver (ignoring letter case) | `self_approval` |
| Proposer or approver not a person, or not finance authorised | `approval_invalid`, `not_finance_authorised` |
| Proposer is an AI | `ai_proposer_unsupported` |
| Payout eligibility unresolved or unknown | `payout_eligibility_unresolved` |
| A second decision on the same hold | `hold_already_resolved` |
| A hold decision on a payout Core itself still holds (never sent) | `not_sent_to_erp` |

Evidence is `{ kind, id }` and travels as `evidence_reference = <kind>:<id>` (at most 64 characters). `kind` is `provider_api`, `settlement_file` or `manual_with_evidence`. A provider fee source is never assumed: the fee a decision refers to must already be on Core's own record of the original (the receipt's `psp_fee`, a chargeback's `fee`, a payout's `fee_total`), otherwise the decision is refused as `fee_not_booked`. A confirmed return accepts only the two authoritative kinds; a manual decision may also rest on attached evidence. Core never calls a provider.

Payout eligibility is unresolved while a payout of the provider (every provider when unknown) is held by Core, not yet acknowledged, dead-lettered, or acknowledged as held by ERP without an applied decision. It is fail closed. The decision on the held payout itself is not blocked by it, and a dismissal posts nothing.

The approver is the wire actor (ERP refuses a decision whose request actor is not the approver); a confirmed return, which has no approver, is sent as the person who recorded it. The wire carries `actor_type: human` for both people; an AI proposal cannot be represented on the wire, so Core refuses it and a person must take the proposal over before it is sent.

## ERP answers without a document

A dismissal, receipts recorded as settled, and a payout or fee that ERP holds for a person are answered 200 with `document: null` and a `result`. Core acknowledges these (row `applied`, document `(no document)`) and keeps the `result` in `meta.erp_result`; any other document-less answer is still retried.

## Held builders and their intended callers (not connected in this change)

Separate workstream; nothing below is wired to a workflow, route or job here.

| Builder (`erp/settlement-event.ts`) | Event | Intended caller |
| --- | --- | --- |
| `buildSettledWithDetail` | `payout.settled` with `gross`, `fee_total`, optional `adjustment` | a finance import of a verified provider payout file, behind its own activation, after the ERP answers ready |
| `buildChargebackResolvedEvent` | `chargeback.resolved` | the dispute resolution recorded by a finance person from the provider's dispute file |
| `resolutionDecision` | one resolution per dispute | the same caller |

The fee events here depend on those callers for their originals (a payout with a list of receipts, a chargeback with a fee); until they exist, no fee is on record and the fee events refuse with `fee_not_booked`. `payment.reversed` with `fee_returned` is not part of this change.

## ERP coverage snapshot

`docs/erp-coverage-matrix.json` (PR 459) lists the four types as not integrated. When both land, the rows of `event.psp_fee.returned`, `event.psp_fee.corrected`, `event.psp_fee.hold_resolved` and `event.psp_fee.receipts_settled` change `core.state` to `exposed` with a `via`, and `docs/erp-coverage-matrix.md` is regenerated (`UPDATE_ERP_COVERAGE=1`). The snapshot itself does not change.
