Commercial engine, slice A1: plan versions pinned per business, one writer for the plan, and the first plan gates.

- Each business is pinned to the plan version it was assigned (`settings.plan_version`); new versions and retirements never change existing businesses. New audited `POST /sedra/app/admin/plans/{code}/migrate`. `POST /sedra/app/admin/tenants/{id}/entitlements` takes an optional `plan_version`. Migration script `pin-plan-versions` pins every business to the version it resolves to today and logs, as counts only, the real businesses whose plan explicitly excludes a newly enforced feature.
- One writer (`lib/foulad/plans.ts`): admin entitlements, admin billing and registration set code and version together; the billing account's `plan_code` follows.
- `features.ai_integrations` is enforced: every API-client call and every new AI connection or business credential needs it (`403 not_in_plan`, nothing deleted). `features.erp_accounting` gates new ledgers only. `features.expenses` gates expense writes only. All three stay included when a plan does not set them.
- New catalog keys: `features.remove_branding` (recorded) and planned ERP capability keys (configurable, enforced when each ships).
- Tests: `integration-tests/http/commercial-entitlements.spec.ts`.
