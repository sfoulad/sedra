Enable by default (owner directive 2026-12-05).

- The Business Workspace, Living Office, Commerce Calendar and campaigns, Living Workforce and the ERP outbox switch are on by default. `SEDRA_DISABLE_<NAME>=1` is an emergency kill switch for each. The old enable variables are ignored.
- The Living Office serves every business that is not suspended while the automatic build gate passes. Per-business owner approval and Sedra-Apple's build confirmation are no longer needed.
- Built but unproven modules and capabilities carry `beta: true` (vending). This field is additive.
- Unchanged:
  - live payments and payouts;
  - the real-merchant ERP gate;
  - native AI spend controls;
  - business verification;
  - customer sign-in;
  - tenant isolation;
  - package entitlements.
  See `docs/reports/enable-by-default-review-2026-12-05.md`.
