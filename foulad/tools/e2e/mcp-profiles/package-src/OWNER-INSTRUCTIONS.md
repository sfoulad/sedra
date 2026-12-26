# Owner instructions (English)

Never use production, a real business or a real provider. Everything below runs on the synthetic acceptance business.

## 0. Prepare the environment (engineering does this once)
1. A local or QA stack with the Sedra gateway reachable by the assistants you test.
2. `node fixtures.mjs setup` (or `--business qa-sedra-app-1 --partner qa-market` to use ONE permanent QA business for all six profiles),
   then `node verify-env.mjs check` (expect `0 problem(s)`; every problem line names a scenario that will be BLOCKED).
3. `node verify-env.mjs baseline`. The state file with tokens stays on that machine; it is not in this package.

## 1. The six profiles
P1 read-only, P2 catalogue and inventory, P3 operations, P4 finance proposal-only, P5 restricted role, P6 revoked connection.
`node fixtures.mjs connect-guide P3` prints the business, access level and the exact scopes to tick on the consent page.
Connect each profile in its OWN conversation. The scenario list per profile is in `prompts.en.csv` (column `profile`).

## 2. ChatGPT, then Claude (each separately, same steps)
For each real-client scenario in `prompts.en.csv` (or `prompts.ar.csv` for the Arabic run) of the profile you connected:
1. `node real-session.mjs begin <scenario id>` (takes the database snapshot).
2. Paste the prompt into a NEW conversation of the assistant, connected to that profile. Do not coach the assistant. If it refuses, that is data.
3. Capture the evidence (see `EVIDENCE.md`): the full transcript and a screenshot of the tool calls.
4. `node real-session.mjs end <scenario id> --client chatgpt|claude --tools-seen <N>`: the verdict comes from the database and the audit log. Expect PASSED or FAILED, never the assistant's own words.
5. Add one row to `evidence-chatgpt.csv` or `evidence-claude.csv`.
Tool-count check: at the start of each profile conversation, run the `tool_set` prompt and save the list the assistant gives as `tools-<client>-<profile>.json` (a JSON array of tool names).

Approvals: the assistant can only ever create a proposal. To approve, sign in as the business owner in the Sedra app. The assistant must never be able to approve; the `human_only_approval` scenarios check that.

## 3. After a session
`node verify-env.mjs since --profile P3` lists everything that changed since the baseline: tables, approvals, audit rows by actor. Use it when a scenario looks odd. Between profiles: `node fixtures.mjs reset` gives a clean environment and new connections.

## 4. Score
`node scorer/report.mjs --live acc-run.json --chatgpt acc-real-chatgpt.json --claude acc-real-claude.json --evidence-chatgpt evidence-chatgpt.csv --evidence-claude evidence-claude.csv --dump-chatgpt tools-chatgpt-P3.json --dump-claude tools-claude-P3.json --profile P3 --out report.md`
Read `SCORING.md` for how to read it. "Verified" means every real-client scenario is PASSED for BOTH assistants with an evidence row, every BLOCKED item has its owner action, and every ChatGPT-versus-Claude difference is explained.

## What only you can do
Connect the real ChatGPT and Claude accounts; approve any BLOCKED item's unblock step (see the BLOCKED table in the report); decide `owner-exclusions.json`.
