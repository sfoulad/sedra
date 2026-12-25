tooling: offline MCP workflow benchmark (`tools/e2e/mcp-benchmark/`): scenario catalogue (33 scenarios, English and Arabic), scorer CLI, UI checklist and manual protocol for live runs (`docs/mcp-benchmark.md`); no runtime change, no model call.

- The scorer reads transcripts only; it makes no network request and needs no key. Live ChatGPT, Claude and Claude Code runs are made by the owner on synthetic QA businesses and scored with the same tool.
- One offline test step added to `foulad-ci.yml`.
