qa: MCP acceptance profiles and test catalogue

- Test tooling only (tools/e2e/mcp-profiles, one backend unit spec); no product behaviour changes.
- Six synthetic acceptance profiles (read-only, catalogue and inventory, operations, finance proposal-only, restricted role, revoked connection) plus a partner business for cross-business checks, with idempotent fixtures and teardown.
- A machine-readable catalogue of scenarios for every write capability derived from the registry, a scripted runner through the gateway, a database and audit verifier that does not trust the assistant, a ChatGPT-versus-Claude report and an expected-tool-set explainer.
- Coverage gate unit test: every registry write capability must appear in the catalogue; capability declarations are checked as soon as the registry has them.
- The scripted runner proves server behaviour only. Real ChatGPT and Claude acceptance is separate evidence.
