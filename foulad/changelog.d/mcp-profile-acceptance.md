tests: acceptance suite for AI connection profiles

- A local and CI suite calls every write tool offered to six synthetic connection profiles through the MCP gateway and checks the database, audit log, tenant isolation, approvals and idempotency (`foulad/docs/mcp-profile-acceptance.md`). Test and documentation only; no product change and no contract change.
