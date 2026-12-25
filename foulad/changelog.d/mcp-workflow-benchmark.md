tooling: offline MCP workflow benchmark (`tools/e2e/mcp-benchmark/`): scenario catalogue (33 scenarios, English and Arabic), scorer CLI, UI checklist and manual protocol for live runs (`docs/mcp-benchmark.md`); no runtime change, no model call.

- The scorer reads transcripts only; it makes no network request and needs no key. Live ChatGPT, Claude and Claude Code runs are made by the owner on synthetic QA businesses and scored with the same tool.
- Not yet wired into `foulad-ci.yml` (a CI change is R3); the one-step addition is in `docs/mcp-benchmark.md`.
