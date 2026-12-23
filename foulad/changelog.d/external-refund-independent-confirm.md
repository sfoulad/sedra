payments: independent confirmation of externally recorded provider refunds

- `payments.refund_external_confirm` now refuses, server-side and audited, a confirmation by the person who recorded the refund or who proposed it (AI proposals run as the approving person, so the proposer is kept as provenance in the note). Reasons: `cannot_confirm_own_record` (403), `no_independent_confirmer` (409, a business with no other person who can confirm; add another owner), `human_confirmer_required` (403, AI and API credentials). No bypass; the pending state still changes nothing until an independent confirmation.
- The provider-verified path (the provider confirms by reference and amount) is unchanged.
- Additive contract note: external refund records and the `finance.reconciliation` pending list gain `requested_by` and `independent_confirmation_required`; `recorded_by` was already present. No flag changes; live payment activation stays off.
