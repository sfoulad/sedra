### ERP read client: reports and issued documents

- The ERP gateway client can now ask ERP for a read-only report (`sedra_erp.api.report`, the 14 reports ERP computes from a business's own ledger) and for the merchant-branded PDF of an invoice, credit note or receipt (`sedra_erp.api.document`).
- Report requests are checked against ERP's own rules before anything is sent.
- An issued PDF is accepted only when its SHA-256 matches the hash ERP recorded. ERP issues each document once per language, so callers must store the bytes; later requests return `already_issued` with the recorded hash.
- Internal only: no route, capability or MCP tool uses it yet. The invoice, VAT, banking and purchasing wrappers build on it, so Core keeps no second accounting engine.
