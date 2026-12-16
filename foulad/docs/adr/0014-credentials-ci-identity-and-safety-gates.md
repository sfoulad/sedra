# ADR 0014: Production credentials, CI identity and safety gates
Status: accepted as a record of owner decisions (2026-11-30), except the items marked PROPOSAL. Owner messages are
cited by their recorded time (2026-11-29T23:57Z is 2026-11-30 in Bahrain).

**Decisions recorded.**
1. **Production credentials** move out of the general cloud development environment into the protected GitHub
   Actions environments `production-qa` (production acceptance checks) and `production-deploy` (deploys), once
   those environments are validated. Owner decisions: GitHub Actions as the permanent execution environment
   (2026-11-29T23:20Z, item 5; 2026-11-30T06:06Z for the workflow PR) and removal of deploy tokens from the cloud
   environment (2026-11-29T23:57Z, section 3). The constitution lists the two environments in §7 on the Guardian
   review of 2026-12-16, which records the owner's approval.
2. **Development authentication is never reachable in production.** Owner decision 2026-11-29T23:57Z, section 4.
3. **Gitleaks allowlists only strictly verified synthetic fixture values.** Owner decision 2026-11-29T23:57Z,
   section 5.
4. **Live payments stay disabled.** Owner decision, repeated 2026-11-29T23:57Z, 2026-11-30T06:11Z and 06:37Z
   (see [payments.md](../payments.md)).
5. **MCP direct sign-in documentation stays unpublished** (developer portal) until direct sign-in is verified in
   production. Owner decision 2026-11-29T23:57Z, section 11.

**PROPOSAL (no approved owner decision found; not binding).**
- CI signs in with a seeded test admin identity. This is how CI works today; no owner message approving it as a
  rule was found.
- Test businesses are sandbox-only, enforced at payment initiation. [payments.md](../payments.md) describes the
  current behaviour; the owner has not recorded it as a decision.

**Consequences.** Workflows and runbooks reference the two environments by name only; secret values never appear in
repositories.
