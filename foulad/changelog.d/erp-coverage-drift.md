docs: ERP coverage matrix and a drift test

- Docs and tests only. `docs/erp-coverage-matrix.md` lists every merchant-facing ERP capability with its ERP, Core, Apple and MCP state, approval, deployment, verification and activation status, from a committed ERP snapshot (`docs/erp-coverage-snapshot.json`, sedra-erp 8ea5a43, refreshed with `tools/erp/erp-coverage-snapshot.py`). A new unit test fails when an ERP report is unclassified, when the matrix and the code allowlists disagree, or when a new ERP capability has no assessment row. No contract or runtime change.
