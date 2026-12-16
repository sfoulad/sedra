docs: MCP coverage rows and error reasons the code already returns

- Documentation only; no code, route, response or switch changes.
- `docs/mcp-coverage.md`: adds the 23 merchant capabilities that had no row (accounting opening balances and setup configure, finance quotations, invoices, assets, budgets, bank statements, VAT period close, media library) and the helpdesk read exemption; totals now match the capability registry (312). Hand-written limitation notes are kept.
- `docs/contracts/helpdesk.md` and `customer-requests.md`: list the `details.reason` values the code returns that the contracts omitted.
- `docs/contracts/commercial-catalogue.md`: names the response fields `unit` and `provider_prices`.
