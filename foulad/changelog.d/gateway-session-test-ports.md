tests: remove three sources of CI flakiness (gateway session tests, event-loop health spec)

- Tests only; no runtime, contract or deploy change.
- mcp-gateway: the widget embed-script test no longer rewrites src/widget-assets.ts while `wrangler dev` (session-binding suite) watches src/, which reloaded the dev server under in-flight requests. The session-binding suite now picks free ports per run and fails with an explicit message if the dev server ever reloads during the run.
- backend: the event-loop health spec waits for the sampler to record ticks before and after its deliberate block instead of fixed sleeps. The 300 ms assertion is unchanged.
