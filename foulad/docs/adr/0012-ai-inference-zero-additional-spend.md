# ADR 0012: AI inference within included Claude credits (zero additional spending)
Status: **partly accepted.** "Recorded owner decisions" lists decisions the owner has approved, each with its date and
where it is recorded. "PROPOSAL" is not approved and not binding. The constitution is **not** amended by this ADR:
[constitution §4](../constitution.md) keeps its original text until the owner approves an amendment.

**Context.** The constitution (§4) says Sedra itself requires no paid AI inference. Later owner decisions allow
server-side native AI execution inside the Claude credits already included in the existing subscription. The two
need to be reconciled; that is the owner's call (see PROPOSAL).

## Recorded owner decisions

| Decision | Date | Recorded in |
| --- | --- | --- |
| Zero additional spending: any recurring or one-off cost is named, and anything above $0 needs the owner's approval. | 2026-11-30 | [OWNER-DECISIONS-2026-11-30.md](../decisions/OWNER-DECISIONS-2026-11-30.md), "Policy applied to every answer" |
| The monthly Claude API credits are reserved exclusively for Sedra product intelligence, never for development or QA. | 2026-11-30 | Same file; [claude-api-product-intelligence-config.md](../claude-api-product-intelligence-config.md), "Owner rule" |
| Allowed product uses: AI Business Partner, Living Office assignments, native merchant conversations, scheduled business reviews, intelligent recommendations, Claude Managed Agents evaluation. | 2026-11-30 (owner message 2026-11-29T23:57Z, section 6) | [native-ai-execution.md](../native-ai-execution.md) section 1 |
| Server-side native AI execution is approved (Business Partner question 7: yes), sharing one assignment model, specialist identities, permissions, memory and audit. | 2026-11-30 | [business-partner-questionnaire.md](../decisions/business-partner-questionnaire.md) Q7; OWNER-DECISIONS "Already decided" |
| AI budget: up to 80% of the verified monthly included credits, 20% reserve, no auto-reload; costs measured by business, specialist, assignment and model. | 2026-11-30 | OWNER-DECISIONS, "Already decided" |
| A suspended or exhausted AI budget stops only native (`sedra_ai`) work; external MCP assistants and deterministic workflows keep running. | 2026-11-30 | OWNER-DECISIONS, "Already decided" |
| No automatic retries of expensive or non-idempotent assignments. | 2026-11-30 | OWNER-DECISIONS, "Already decided" |
| Approval threshold before costly runs (initially $0.25) and one allow-listed internal test business first (NA3, NA5). | 2026-11-30 | OWNER-DECISIONS, NA3 and NA5 marked APPROVED |
| Claude API integration is enabled for an explicit allow-list of legitimate businesses plus the internal test business, with spending controls verified before activation; model strategy Sonnet by default, Haiku for light work, Opus for complex work. | 2026-12-03 | [native-ai-execution.md](../native-ai-execution.md) header and claude-api-product-intelligence-config.md (owner decision 2026-12-03) |
| AI spending stays disabled until explicitly activated and authorised by the owner; conservative default ceilings, configurable without deployment. | 2026-12-03 | Owner decision recorded in the PMO (programme decision of 2026-12-03) |

## PROPOSAL (not approved, not binding)

The following were in an earlier draft of this ADR and have no approved owner decision that I could find. They are
kept only as proposals for the owner to accept, change or reject.

1. Amend constitution §4 to read "zero additional spending, not a ban on inference that uses included subscription
   benefits", with the allowed uses and controls above written into the constitution. The contracts backlog lists
   the §4 wording as an owner decision still pending.
2. Per-business cost ceilings as a named requirement. The $5 per business per month and $1 per run defaults
   (NA2) were a recommendation, not an approved answer; the 2026-12-03 decision only requires conservative,
   configurable defaults.
3. A provider-independent Sedra AI interface with Claude as the first implementation (a design principle in the
   code; no owner decision recorded).
4. "Every feature keeps working deterministically when no model runs" (the approved decision covers only the
   suspension scope above).

**Consequences.** Any purchase, top-up or new paid service still needs the owner (decision 1 above).
