# ADR 0014: Production credentials, CI identity and safety gates
Status: accepted (2026-11-30, owner decisions). Rollout of the first item waits for validation.

**Decisions.**
1. **Production credentials** move out of the general cloud development environment into protected GitHub
   Actions environments `production-qa` (production acceptance checks) and `production-deploy` (deploys), once
   those environments are validated. Development environments then hold no production credential.
2. **CI uses a seeded test admin identity**, not development authentication bypasses. Development authentication
   must never be reachable in production.
3. **Gitleaks allowlists only strictly verified synthetic fixture values** (no patterns that could match a real
   secret, no path-wide exclusions).
4. **Live payments stay disabled** (environment gate and account gate, see [payments.md](../payments.md)).
5. **Test businesses are sandbox-only, enforced at payment initiation**: a test business can never initiate a
   payment through a live provider, whatever its account settings.
6. **MCP direct sign-in documentation stays unpublished** (developer portal) until direct sign-in is verified in
   production.

**Consequences.** Workflows and runbooks reference the two environments by name only; secret values never appear
in repositories. Items 2, 3 and 5 need code or CI changes on their own branches.
