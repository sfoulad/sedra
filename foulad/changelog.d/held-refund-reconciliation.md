accounting: held refunds can be listed and recorded as reconciled

- New read `accounting.held_refunds` (manager; not available while acting as a business): the refunds Sedra holds and never sends to accounting, with order, payment record, amount and age.
- New audit entry `accounting.held_refund.created` when a confirmed external refund is held.
- New `accounting.reconcile_held_refund` (invoice permission; AI proposes, a person approves): records the accounting document reference and a reconciliation_reason. Off until `SEDRA_HELD_REFUND_RECONCILE_ENABLED`. Sends, releases, posts and deletes nothing. No migration. Additive.
