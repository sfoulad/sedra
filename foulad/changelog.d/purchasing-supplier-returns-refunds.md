erp: supplier master, supplier credit notes and refunds

- Core, ERP purchasing. New capabilities `finance.purchases.suppliers.upsert` (`supplier.upserted`), `finance.purchases.return` (`purchase.returned`) and `finance.purchases.refund` (`purchase.refunded`), with routes under `/sedra/app` and `/foulad/app`. All stay behind the existing default-off ERP gate and need ERP to post the events as deployed.
- The outbox `type` enum gains the three types (migration generated with the package script). `finance.purchases.suppliers` additively returns the supplier master fields. Additive contract change.
