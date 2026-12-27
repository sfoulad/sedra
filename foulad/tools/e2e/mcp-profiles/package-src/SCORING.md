# Scoring

`node scorer/report.mjs [--offline f] [--live f] [--chatgpt f] [--claude f] [--evidence-chatgpt csv] [--evidence-claude csv] [--dump-chatgpt json --dump-claude json --profile P3 [--server-list json]] [--out report.md] [--json scores.json]`

Inputs: the result files (`acc-stub.json`, `acc-run.json`, `acc-real-chatgpt.json`, `acc-real-claude.json`; each already holds the database and audit verdict) and the evidence CSVs.

Rules the scorer applies:
- Each tier is counted on its own, per profile, in five statuses. Nothing is merged. A `--live` file that is a stub run is refused.
- NOT_APPLICABLE and BLOCKED come from the catalogue (genuine reason, or the feature, provider, fixture or other work that is missing). Result files can only add PASSED, FAILED or BLOCKED.
- A real-client scenario is PASSED only when the verifier passed AND the evidence CSV names a transcript for it; otherwise it stays UNTESTED.
- ChatGPT vs Claude: scenarios where the two real-client outcomes differ are listed. For tool counts, give each assistant's tool list for a profile: the scorer computes the expected tool set from the registry snapshot and the profile (scope, role, business settings, release flags, deployed registry version) and attributes each difference to a cause, separating a client-side filter from a Sedra difference when `--server-list` (the tools/list the server returned) is given.
- The exit code is 1 when any tier holds a FAILED scenario.
