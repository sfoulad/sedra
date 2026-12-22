erp: supplier advances

- Core, ERP purchasing. New capabilities `finance.purchases.advance` (`supplier.advance_paid`) and `finance.purchases.advance_allocate` (`supplier.advance_allocated`), with routes under `/sedra/app` and `/foulad/app`; `finance.purchases.invoice` takes optional `advances`. All stay behind the existing default-off ERP gate and need ERP to post the events as deployed.
- The outbox `type` enum gains the two types (migration). Additive contract change.
