# ADR 0013: Native AI execution and the Living Office contract
Status: accepted as a record of owner decisions (2026-11-30, updated 2026-12-03). Answers open question 7 of the AI
Business Partner proposal ([ai-business-partner.md](../ai-business-partner.md)). Nothing here is a proposal except
where marked PROPOSAL.

**Decision 1: native AI execution (Q7: yes).** Owner decision of 2026-11-30
([business-partner-questionnaire.md](../decisions/business-partner-questionnaire.md) Q7; OWNER-DECISIONS-2026-11-30.md,
"Already decided"). Sedra supports server-side native AI execution alongside external MCP assistants and
deterministic workflows. All modes share one assignment model, the specialist identities, permissions, business
memory and the audit trail; there is no second system. Native execution stays inside the credits and controls recorded
in [ADR 0012](0012-ai-inference-zero-additional-spend.md).

*Scope.* Initially authorized internal test businesses only (2026-11-30; one allow-listed business first, NA3).
The owner decision of 2026-12-03 extends controlled pre-launch use to an explicit allow-list of legitimate businesses
(Foulad Store, Midad, Sedra Marketplace) as well as the internal test business, with spending controls verified
before activation (see [native-ai-execution.md](../native-ai-execution.md)). Spending stays off until the owner
activates and authorises it (owner decision 2026-12-03, recorded in the PMO).

**Decision 2: the Living Office contract comes from Apple's approved skill.** Owner decision of 2026-11-30
(owner message 2026-11-29T23:57Z, section 7; confirmed 2026-11-30T06:25Z, "proceed within the agreed Living Office
scope"). Core reconstructs its contracts from Sedra Apple's approved `sedra-living-office` skill, with no competing
assignment or agent model in Core. The contracts are in [living-office-contracts.md](../living-office-contracts.md),
implemented on Core's existing assignment storage, extended additively.

**Consequences.** The Living Office core contracts shipped on 2026-11-30 with the Living Office off; activation
follows the owner decision of 2026-12-03 and is a configuration step per business (see living-office-contracts.md).

**PROPOSAL (no approved owner decision found; not binding).** That native execution runs as its own `ai_assistant`
identity per business, and that scheduled reviews stay deterministic unless a review explicitly uses native
execution. Both are current design in code and in [native-ai-execution.md](../native-ai-execution.md), not
owner decisions.
