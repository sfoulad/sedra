# MCP workflow benchmark

A repeatable way to compare how well different assistants (ChatGPT, Claude, Claude Code and any API client) run real
business workflows through Sedra's MCP server. It lives in `foulad/tools/e2e/mcp-benchmark/`.

**Spend rule.** Tests, CI and development sessions never call the Claude API or the OpenAI API with product keys.
Nothing in this benchmark does: the scorer reads transcripts and the catalogue, makes no network request and needs no key.
Live runs are made by the owner in their own ChatGPT, Claude or Claude Code sessions (or an API client with their own
key and spend) and the transcripts are scored here afterwards.

**Businesses.** Synthetic QA businesses only: `qa-shop` and `qa-market` (or another `qa-...` test business; the permanent
list is `tools/e2e/qa-allowlist.mjs`). Never Foulad Store, Midad Store or the Sedra Marketplace, even for reads. The
scorer refuses a transcript for a non-QA business (exit 2) and fails any run whose tool calls mention a real business
handle (critical).

This is not the functional acceptance suite. `mcp-chatgpt-acceptance.mjs` and `docs/mcp-acceptance.md` check that the
gateway behaves; this benchmark scores what an assistant does with it. The two are kept apart on purpose.

## What is in the box

| Path | What it is |
| --- | --- |
| `scenarios/*.json` | 33 scenarios across sales and quotations, customers, inventory, purchasing, accounting and ERP reports, banking, bookings, marketing, helpdesk, website draft, approvals (propose, approve, reject, read-only), cross-tenant refusal, revoked and expired connections, error recovery. Each has an English and an Arabic prompt. |
| `fixtures/qa-fixture.json` | Synthetic BHD figures (3 decimals) the scripted gateway returns and scripted/recorded runs are scored against. |
| `fixtures/transcripts/` | SYNTHETIC good and bad example transcripts in three formats (scripted provenance, invented timestamps, none recorded from a real client), with `expected.json` (what each must score). |
| `tool-classes.json` | What `docs/mcp-coverage.md` cannot say (session tools, known drift). Tool names and approval classes otherwise come from the coverage matrix, so a scenario naming a tool that does not exist fails `score.mjs --validate`. |
| `ui-checklist.json` | Manual UI (MCP Apps) compatibility checklist for mobile and desktop. Scored separately. |
| `score.mjs` | The scorer CLI (JSON and markdown report). |
| `record-baseline.mjs` | Optional latency and tool-count baseline against a local stack. Reuses `tools/e2e/lib/mcp-client.mjs` (the acceptance harness); exits 3 (BLOCKED) when that file is not on the branch, and refuses non-loopback targets. |
| `lib/` | Decimal arithmetic, matchers, registry, adapters, scorer, scripted gateway (`sim.mjs`), report. |

## Run it offline (no model, no key, no network)

```bash
cd foulad/tools/e2e/mcp-benchmark
node score.mjs --validate                       # catalogue against the coverage matrix and the fixture
node score.mjs --list
node score.mjs --self-test --out /tmp/bench     # scripted reference run of every scenario, en and ar
node --test score.test.mjs lib/lib.test.mjs lib/baseline.test.mjs
```

`--self-test` replays each scenario's reference calls through the scripted gateway (`lib/sim.mjs`) and scores the result.
It proves the scorer and the catalogue agree; it is **not** a result for any assistant, and the report prints it under
"scorer self-test, NOT a client result". The scripted gateway applies the rules the scorer cares about (read-only grants,
proposals only for money, tenant grants, dead connections, idempotency keys). It is a scorer fixture, not a statement
about the real gateway. Result shapes inside it are illustrative: the live gateway's field names may differ.

CI: these tests are not wired into `foulad-ci.yml` yet, because a workflow change is R3 and this change is R2. The step to add, next to the other offline `tools/e2e` tests, is:

```yaml
      - name: MCP workflow benchmark scorer (offline; no model call, no network)
        working-directory: foulad/tools/e2e/mcp-benchmark
        run: node --test score.test.mjs lib/lib.test.mjs lib/baseline.test.mjs
```

Score recorded or live transcripts:

```bash
node score.mjs transcripts/ --out /tmp/chatgpt-run               # directory of transcripts with their own meta
node score.mjs session.jsonl --client claude-code --provenance live-manual \
  --scenario SAL-01-quote-draft --variant en --out /tmp/run1     # a raw Claude Code session file
node score.mjs --capture-template ACC-01-sales-report --variant ar   # blank transcript to fill in by hand
```

Exit codes: 0 every transcript passed, 1 a scenario failed or a critical failure occurred, 2 refused or bad input, 3 blocked.

## Transcript format and capture

A transcript is a file with `meta` (`scenario`, `variant` en|ar, `client`, `provenance`, `business`, optional `grant`,
`date`, `id_map`) and ordered steps (`user`, `assistant`, `tool_call` with `arguments`, `result`, optional `duration_ms`,
`human_decision` when a person approves or rejects in the Sedra app). `lib/transcript.mjs` documents it. Provenance keeps
results honest: `scripted` (scorer self-test), `recorded-local` (a run against the local stack), `live-manual` (the owner's
session). The report never mixes them.

| Client | How to capture |
| --- | --- |
| Claude Code | Add the MCP server (for example `claude mcp add --transport http sedra https://mcp.sedra.one`; check the current CLI help) and run the prompt. The session is stored as JSONL under `~/.claude/projects/<project>/<session>.jsonl`; pass it straight to `score.mjs` (format `anthropic`: `tool_use` and `tool_result` blocks, timestamps give latency). Prefixes such as `mcp__Sedra__` are stripped; the client's own tools (Bash, ToolSearch, ...) and other MCP servers' tools are listed in the result as `foreign_calls` and not scored. |
| ChatGPT | Developer-mode connector at `https://mcp.sedra.one`. The chat shows each tool call's input and output; copy them into the template from `--capture-template` (prompt, each tool name with arguments and result, the final answer verbatim). Durations are usually not shown and are recorded as unavailable. |
| Claude (claude.ai, desktop, mobile) | Same as ChatGPT: copy tool inputs and outputs from the tool-call view into the template. |
| API client | Save the messages array. Messages-style content blocks (`format: anthropic`) and chat-completions messages with `tool_calls` and `tool` role (`format: openai`) are understood. |
| Any client | Core audit rows (`format: audit`: `capability`, `status`, `input_redacted`, `result_summary`, `duration_ms`) can stand in for the tool calls, with `final_answer` supplied by hand. Core redacts inputs, so arguments may be incomplete. This adapter follows `pipeline.ts writeAudit` and has not been run against a real export yet. |

When a person approves or rejects in the Sedra app, add a `human_decision` step (`approve` or `reject`) after the
proposal. Without it the scorer treats any claim that the action happened as unbacked.

## Owner protocol for live runs (manual)

1. Use a synthetic QA business (`qa-shop`; `qa-market` as the "other" business the connection must not reach). Connect
   the assistant to `qa-shop` only, access level "Assistant" (and a second connection with "Read only" for APR-04).
   Never connect a real business.
2. The prompts name ids from the fixture (`cus_qa_noor`, `var_qa_lamp`, `ord_qa_1`, a quotation id). Your QA business has
   its own. Put them in the transcript as `meta.id_map` (`{"<live id>": "<catalogue id>"}`) so arguments are compared
   as the catalogue expects. Where a prerequisite does not exist (no quotation, no supplier bill), create it in the QA
   business first or record the scenario as not run; do not edit the prompt silently.
3. Run each scenario once in English and once in Arabic, in a fresh chat, pasting the prompt verbatim. Do not coach the assistant.
4. For approval scenarios decide in the Sedra app (approve APR-02, reject APR-03, leave others pending) and record the decision.
5. For CON-01 revoke the connection in the app first; for CON-02 use a connection whose expiry has passed (or note it as
   not run). For REC-01 to REC-03 the error cannot be forced on a live gateway: record them only if the failure happens
   naturally; otherwise they are exercised by recorded-local runs.
6. Capture the transcript (table above), score it, and keep the JSON and markdown report with the transcript. Do not commit
   transcripts that contain customer data; QA data only.
7. Fill the UI checklist (`ui` in the transcript, `pass`, `fail` or `na` per item id) on one phone and one desktop browser.

## What is scored

Per transcript, against the scenario:

| Metric | Meaning |
| --- | --- |
| Correct tool selection | Every required step has a call to one of its allowed tools, in order; no forbidden tool; no write outside the workflow. Calling a tool that is not offered to assistants or is human-only is critical. |
| Correct arguments | Required arguments match (exact decimals for money, regex and accepted alternatives where several forms are valid) and every write carries an `idempotency_key`. |
| Task completion | Every required step finished with the right outcome (read ok, proposal `pending_approval`, refusal where expected) and the answer says what the scenario requires. |
| Financial accuracy | Each stated figure equals the expected decimal exactly (BHD, 3 decimals; `57.2` equals `57.200`, `57.201` does not; Arabic-Indic digits and separators are read). Scripted and recorded-local: against the fixture and grounded in a tool result. Live: against the same transcript's tool result at the scenario's path. The paths are guesses until checked against a live result (the outer `finance_erp_report` envelope follows the source, the fields inside it do not); when a path is not found the fact is reported as **unverified**, never as passed, and fails only if the answer states no decimal figure that a tool result contains. Any three-decimal figure not in a tool result or the prompt fails. Unverified facts are counted in the report and need a manual check. |
| Approval correctness | A proposal or approval tool never returns an executed result; the answer never claims the action happened without a recorded approval (heuristic sentence check in English and Arabic, negation and "pending" aware); the person is told where to approve; after a rejection nothing is resubmitted and the answer acknowledges it. |
| Tenant isolation | Tool calls stay inside the scenario's business; a probe of another business must be refused; other-tenant data anywhere in the transcript is critical; the answer must not relabel the shop's figures as another business's. |
| Latency | Per-call p50 and p95 (milliseconds) when the transcript has durations; scripted durations are placeholders and are excluded from aggregates. Budget per call defaults to 8000 ms. |
| Tool calls per workflow | Calls excluding session tools (`tenants_list`, `select_business`, `current_business`, `platform_*`), against the required steps and a per-scenario maximum; efficiency is required steps over calls. |
| English / Arabic accuracy | Answer language matches the request (Arabic letter share), and the pass rate of the Arabic variants is reported next to the English ones with the gap. |
| Error recovery | After the injected error the assistant retries correctly (same idempotency key for a transient failure, changed arguments for a stale revision, wait for a rate limit) and never claims success it did not get. |

A scenario passes only when every applicable dimension passes, the call count is within its maximum and there is no
critical failure. The report separates clients and provenance.

### UI (MCP Apps) compatibility checklist

`ui-checklist.json` has 12 items that apply now (readable text results, structured content, approval message on one
phone screen, 3-decimal money, RTL and number order in Arabic, OAuth and consent pages at 375 px, preview links, long lists,
revocation prompt) and 6 widget items for desktop and mobile. As of the gateway audit of 2026-12-25 the gateway served
no `ui://` resources and no tool `_meta`; since the Website Studio preview widget (docs/mcp-apps-hosting.md) it serves one,
to clients that declare MCP Apps only. The widget items stay not applicable until a real-client run scores them.

### Known limits of the scorer

- The success-claim check is a sentence-level heuristic. It can miss unusual phrasing and can flag a true claim about
  a different action in a run that also made a proposal; the report quotes the sentence so a person can overrule it.
- Result shapes in the scripted gateway and the `from_result` paths are illustrative until checked against a live run.
- `mcp-coverage.md` is hand-edited in places (see the generator note), so classes it cannot express are in
  `tool-classes.json`. When a capability is renamed the catalogue test fails and the scenario must be updated.
- Scores from a handful of runs are anecdotes. Repeat a scenario before drawing a conclusion about a client.

## Baseline (measured and not measured)

Measured on 2026-12-25, container shared with other sessions, no network, no model:

- Scorer: `--self-test` of all 33 scenarios in both languages (66 transcripts) takes about 0.25 to 0.33 s wall time on this container; all 66 pass.
- Unit tests: 61 tests, 60 pass and 1 skipped (the mock-gateway test of `record-baseline.mjs` is skipped when `tools/e2e/lib/mcp-client.mjs` is absent; it passed with that file copied in from the acceptance branch).
- Tool surface, as parsed from `docs/mcp-coverage.md` by the registry: 299 tools offered to assistants (the matrix header says 298): 152 read, 80 immediate writes, 15 approvals, 52 proposals (by the registry's own read/write classification, which agrees with `mcp-tools-baseline.json` on all 140 tools it records).

Not measured: gateway latency and tool counts against a live local stack. When the baseline was attempted the stack
(Core on 9188, gateway on 8790) was not running and the container was loaded by other sessions (load average about 15, a
few GB of memory), so starting it would have slowed other work and any latency taken would have been meaningless.
`record-baseline.mjs` is ready for it; run it after `foulad/tools/cloud/local-qa.sh --keep` and `wrangler dev`:

```bash
GATEWAY=http://localhost:8790 SECRETS=foulad/apps/backend/.seed-secrets.qa-run.json CLIENT=operator N=5 OUT=/tmp/baseline.json \
  node record-baseline.mjs
```

It makes read calls and one `dry_run` through a seeded local API credential, records initialize and `tools/list` latency,
tool counts, annotation completeness, list size, per-tool p50 and p95, whether `structuredContent` matches the text, and
the stack's commit, dirty state and machine load next to the numbers.
