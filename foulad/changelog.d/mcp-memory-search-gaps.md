memory: read one objective or policy by id; Arabic-aware memory search

- Additive: `memory.objectives.list` and `memory.policies.list` accept an optional `id` (a policy read by id returns any status). `memory.entries.search` folds Arabic spelling variants and digits, so a query matches however the text was typed. No other behaviour changes.
