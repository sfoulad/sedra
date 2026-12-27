qa: MCP acceptance profiles, authored catalogue and owner acceptance package

- Test tooling only (tools/e2e/mcp-profiles, one backend unit spec); no product behaviour changes.
- Catalogue of 1819 scenarios for every write capability: valid inputs, expected database outcome and audit expectation authored from the capability input schemas; no pending state. Five statuses (PASSED, FAILED, BLOCKED, UNTESTED, NOT_APPLICABLE) per tier; a feature that is off, a missing provider or fixture is BLOCKED, never not applicable unless the owner excludes it (owner-exclusions.json).
- Three evidence tiers kept apart everywhere: OFFLINE (stub), LIVE (scripted runner on a real stack), REAL CLIENT (ChatGPT and Claude separately, with an evidence row).
- One synthetic acceptance business (deterministic seed plan, idempotent reset, six connection profiles, verify-env.mjs checks independent of the assistant); uses a permanent QA business with --business.
- Acceptance package (docs/mcp-acceptance-package, built by build-package.mjs): English and Arabic owner instructions and prompts, evidence template and the scorer.
- Coverage gate unit spec also validates every authored input against the capability's own schema.

- The same profiles drive a sweep of every offered write on a local or CI stack (`tools/e2e/mcp-profiles/write-sweep.mjs`), with a CI step.
