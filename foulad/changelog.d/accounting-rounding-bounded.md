fix(accounting): bound the one-fil discrepancy report

- accounting.sync_status loaded every reconciled document of a business to find one-fil items. Exactly matched rows are now excluded in SQL and at most 50 items are read; count and open_count still cover all of them. Response shape unchanged.
