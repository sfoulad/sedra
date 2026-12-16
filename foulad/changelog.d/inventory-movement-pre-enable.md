accounting: inventory movement ledger hardening before enablement (flag stays off)

- Core: a fulfilment's lines are folded to one sale movement per inventory item (two lines of one item, or kit components, no longer collide or undercount). A permanent movement conflict is held visibly (failed audit entry) instead of being retried forever by the event bus.
- The movement table is insert-only in the module service too: create, update, delete, soft-delete and restore are blocked for it. Reconciliation reads in pages, checks a running balance (sale and return rows no longer mask a break) and stock_after = stock_before + quantity, compares effective times with the latest in the series (with a tolerance, reversals excluded) and gives repaired outbox rows their dependency. No API changes.
