policy: business policy enforcement gate (on by default, fail closed, emergency disable)

- Core. Assistants and other machine actors are refused (403 `forbidden`, `details.reason` `policy_violation`) when `promotions.create` or `catalog.prices.bulk_update` breaks an active business policy of enforcement `block`; people and approved executions only get `meta.policy_warnings`. No active applicable policy: no change.
- Fail closed only where a policy might apply: when the policy read, the check or a policy rule cannot be evaluated, the call is refused with `details.reason` `policy_check_unavailable` (`details.cause`). A policy store outage does not block a business whose last read showed no applicable policy.
- Runs after the idempotency-key check and replay lookup (replays are never refused or re-audited) and before any side effect; dry runs still show the result.
- Emergency disable: `SEDRA_DISABLE_POLICY_GATE=1` for the deployment, `POST /sedra/app/admin/policy-gate` (platform administrators, audited, idempotent) per business.
- Contract note: additive (new error reason values, new admin route, `meta.policy_warnings` already existed). See docs/business-policy-gate.md.
