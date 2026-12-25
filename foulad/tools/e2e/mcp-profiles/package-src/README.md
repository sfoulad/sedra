# Sedra MCP acceptance package

Everything the owner needs to run ChatGPT and Claude against the same synthetic acceptance business, check the outcome in the
database instead of trusting the assistant, and score the two assistants against each other. No secrets are inside.

## Three evidence tiers, never merged
| Tier | What it proves | Who runs it |
|---|---|---|
| OFFLINE | the catalogue and registry facts agree (stub; no server) | CI / engineering |
| LIVE | what the SERVER does for a scripted client (no model, no ChatGPT or Claude) | engineering, on a local or QA stack |
| REAL CLIENT | what ChatGPT and Claude actually do, each tested separately, checked in the database and audit log | the owner, with this package |

Five statuses per scenario and per tier: PASSED, FAILED, BLOCKED, UNTESTED, NOT_APPLICABLE. A scripted pass is never a ChatGPT
or Claude pass. A real-client PASS needs both the database/audit verdict AND an evidence row (transcript).

## Contents
- `OWNER-INSTRUCTIONS.md` / `OWNER-INSTRUCTIONS.ar.md`: step by step, ChatGPT and Claude separately, per profile.
- `prompts.en.csv`, `prompts.ar.csv`: one prompt per real-client scenario with its expected outcome, database effect, audit record and approval behaviour.
- `prompt-classes.md`: the prompt of every scenario class in English and Arabic.
- `benchmark-prompts.csv`: the 33 benchmark scenarios (EN and AR) and the acceptance class each matches.
- `expected-outcomes.json`: the machine-readable expectations behind the CSV files.
- `evidence/`: the evidence CSV template, naming rules and an example.
- `scorer/`: the scoring script (`node scorer/report.mjs ...`) with the catalogue, registry snapshot and profiles it needs. Node 20 or later, no installs.
- `SCORING.md`, `EVIDENCE.md`, `MANIFEST.json` (sha256 of every file and the registry version it was built from).
