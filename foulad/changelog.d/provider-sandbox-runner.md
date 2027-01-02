provider sandbox acceptance runner: plan mode, safety guard and provider-independent scenarios

- New runner in `tools/e2e/provider-sandbox/` with scenarios for the eight payment areas, an allowlist of provider test hosts, a guard that refuses live keys, production-looking backends, real merchants and provider runs in CI, and per-run evidence JSON without secrets.
- Plan mode makes no network calls and is what CI runs. Stand-in mode starts the existing local gateway suites; provider mode checks the preflight only (no credentials exist yet). No provider is contacted.
- The existing gateway acceptance scripts are unchanged. Operating notes: `docs/provider-sandbox-runner.md`.
