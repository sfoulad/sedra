erp: line tax treatment holds mixed delivery, unsupported rates and inclusive drift (flag stays OFF)

- Core: with `SEDRA_ERP_LINE_TAX_CLASS` on, `order.invoiced` is kept as a held outbox row (reasons `held_mixed_delivery_tax`, `held_sku_tax_conflict`, `held_unsupported_tax_rate`, `held_total_drift`) instead of sending what the ERP refuses for good; delivery is one line per invoice with the summed shipping; `prices_include_tax: false` accompanies the per-line classes. Flag off: byte-identical.
- The seven ERP tax-treatment and credit-note codes are pinned as permanent with the code kept. Property tests over random mixes through Medusa's own totals; a recorded-exchange fixture for the ERP bridge. Contract: docs/contracts/erp-gateway.md.
