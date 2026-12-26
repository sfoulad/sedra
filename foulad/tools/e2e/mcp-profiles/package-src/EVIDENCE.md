# Evidence collection

One row per scenario and assistant in `evidence-chatgpt.csv` / `evidence-claude.csv` (template: `evidence/evidence-template.csv`).

Columns: `scenario_id, client, client_version, profile, date_bahrain, operator, tools_seen, observed_outcome, verifier_result_file, transcript_file, screenshot_file, notes`.

Naming (relative to your evidence folder, never inside the repository):
- transcript: `transcripts/<client>/<scenario_id>.md` (the whole conversation, including tool calls and results, copied or exported as text)
- screenshots: `screenshots/<client>/<scenario_id>-<n>.png` (the tool-call panel showing tool name, arguments and result; the final answer)
- tool list: `tools-<client>-<profile>.json`

`observed_outcome` is what you saw (allowed, denied, approval_created, refused, ...). It is a note only: the verdict is the verifier's. Never paste tokens, codes or the state file. Names, e-mails and phone numbers in the transcripts are synthetic.
