- Finance: `finance.purchases.suppliers` (`GET /sedra/app/businesses/{tenant}/finance/purchasing/suppliers`, MCP
  `finance_purchases_suppliers`, manager or owner, Beta) lists the business's suppliers from its supplier bills:
  `supplier_id` = `party_id` of the supplier statement. `erp-finance-reports.md` now defines `party_id` definitively:
  the Sedra customer id (`customers[].id`) for the customer statement, the bill's `supplier_id` for the supplier statement.
