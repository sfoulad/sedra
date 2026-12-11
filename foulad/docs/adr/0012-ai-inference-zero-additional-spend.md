# ADR 0012: AI inference within included Claude credits (zero additional spending)
Status: accepted (2026-11-30, owner decision). Amends [constitution](../constitution.md) §4.

**Context.** The constitution (§4, "Sedra itself requires no paid AI inference") and [architecture.md](../architecture.md) said the platform needs no model provider,
API key or inference service. The owner's Claude subscription includes verified Claude API credits. The rule that
matters is that Sedra adds no spending.

**Decision.**
- The policy is **zero additional spending**, not a ban on inference that uses included subscription benefits.
- Sedra may use the included Claude API credits for product intelligence, and **only** for: the AI Business
  Partner, Living Office specialist assignments, native merchant conversations, scheduled business reviews,
  intelligent recommendations, and evaluation of Claude Managed Agents.
- **Never** for software development, automated coding or QA. Development, CI and tests use fakes or recorded
  responses; the product key is never placed in a development or QA environment.
- No automatic credit purchases, no extra usage, no additional paid inference.
- Required controls before any production use: strict usage accounting (per business, per run, joined to the
  audit log), cost ceilings (platform and per business), tenant isolation (every model action goes through the
  capability pipeline as the business's own AI identity), and **automatic suspension of execution before the
  available credits are exhausted**, falling back to deterministic results.
- Provider independence stays: a Sedra provider interface with Claude as the first implementation; no business
  logic depends on one vendor.

**Consequences.** Sedra-owned AI execution can be built (see [ADR 0013](0013-native-ai-execution-and-living-office.md)).
Any purchase, top-up or new paid service still needs the owner. `architecture.md` and `mcp.md` are updated.
