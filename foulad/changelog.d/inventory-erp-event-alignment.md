accounting: inventory movements are held under the ERP's confirmed event types (flag and delivery stay off)

- Core: adjustment, count, opening and reversal movements are now held with the exact ERP payload for `inventory.adjusted`, `inventory.counted`, `inventory.written_off` and `inventory.reversed` (reason `erp_not_deployed`); sale and return movements keep their own ERP paths and stay held. The outbox type list gains the five ERP inventory types (additive migration). Nothing is sent: the delivery job still picks only `pending` rows and SEDRA_ERP_INVENTORY_EMITTER is unchanged.
