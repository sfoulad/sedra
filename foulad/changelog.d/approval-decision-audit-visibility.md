audit: who decided an approval, in what capacity, and when, visible in approval and audit views

- Core: each decision (approve, reject, request changes) now appends an `approvals.decide` audit row with the decision-maker's opaque id, actor type (`member`, `owner`, `platform_staff`, `qa_test`), role at decision time, channel (`app`, `web`), requester, payload hash and revision; the completed run records `executed_at`. No migration.
- Additive fields: `decision` and `is_test` on `approvals.list` and `GET /approvals`; `approval` and `is_test` on `operations.audit_log`, `operations.activity` and the platform audit route; new optional `is_test` filter on `operations.audit_log` and `GET /admin/audit`; owner-only `rapid_decision` on `GET /approvals`.
- Assistants receive the opaque id and a generic label only; no email, phone, IP or device id appears in any of these views. Rows decided earlier show `not_recorded`, never a guess. Contract: docs/contracts/approval-decision-audit.md.
