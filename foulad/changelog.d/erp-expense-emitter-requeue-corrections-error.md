accounting: expense emitter follow-up (still off by default)

- The 7-day "not ready" clock is cleared when a held row is requeued and on any answer other than "not ready", so a requeued row is no longer held again at once.
- On a failed `erp_corrections` lookup the expense list omits `erp_corrections` and returns only `erp_corrections_error` (an empty array can no longer read as clean).
- Reconcile and corrections cursors are validated as a real timestamp plus a plain id, not just a timestamp-shaped prefix.
