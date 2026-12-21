Bank statement allocation, Core side (contracts issue 39, final v1), behind the existing ERP flags (nothing is sent while they are off)

- New permission banking.reconcile and capabilities finance.bank.allocate, finance.bank.allocation.correct, finance.bank.allocation.reverse (all approval-gated, act as business refused) with reads finance.bank.statement_lines and finance.bank.allocations; routes under /sedra/app and /foulad/app.
- Three new ERP outbox event types (bank.allocated, bank.allocation_corrected, bank.allocation_reversed), mirrored in the contract validation; the outbox type constraint is extended by a generated migration.
- payment.reversed journals can now be allocated and cleared. ERP's machine code is kept on every permanent non-200 answer that carries one.
- Contract and Apple operations: docs/contracts/bank-allocation.md.
