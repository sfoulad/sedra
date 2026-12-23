erp: the credit_note_open release decision holds until commit

- `accounting.release_held`: the related-refund assessment of a `credit_note_open` hold is now read on the release transaction, under the order's
  credit lock, with those refund rows locked `FOR SHARE` until commit, and judged again with the final re-check before any row is written. A change
  made by a path that does not take the order lock (the reconciliation requeue) waits for the release or voids it (`release_set_changed`).
- The sweep that records hold eligibility reads, judges and writes each hold under the same order credit lock; a busy lock skips the row until the next pass.
- No contract, schema or flag change.
