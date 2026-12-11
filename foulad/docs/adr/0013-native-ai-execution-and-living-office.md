# ADR 0013: Native AI execution and the Living Office contract
Status: accepted (2026-11-30, owner decision). Answers open question 7 of the AI Business Partner proposal
(branch `feat/ai-business-partner-architecture`, `foulad/docs/ai-business-partner.md`).

**Decision 1: native AI execution (Q7: yes).** Sedra supports **server-side native AI execution** alongside
external MCP assistants and deterministic workflows, initially **for authorized internal test businesses only**.
All three execution modes share **one assignment model, the specialist identities, permissions, business memory
and the audit trail**. Native execution runs as its own `ai_assistant` identity per business, through the same
capability pipeline (scope, role, tenancy, idempotency, dry-run, approvals, audit), within the controls of
[ADR 0012](0012-ai-inference-zero-additional-spend.md). Wider rollout needs a further owner decision.

**Decision 2: the Living Office contract comes from Apple's approved skill.** Core reconstructs its contracts from
Sedra Apple's approved `sedra-living-office` skill (in the shared Agent Skills repository), with **no competing
assignment or agent model** in Core. Core implements those contracts on top of its existing assignment storage,
extended additively, so there is one model, not two. The Living
Office is a **primary product experience, not decoration**: real specialist activity, task lifecycle events,
personalized identities, recurring assignments, approvals, completed work, operational alerts and native merchant
interactions. Core sends Sedra Apple genuine activity only; nothing is animated without a real record.

**Consequences.** The business-memory branch is reworked before merge: assignment lifecycle, office feed,
assignment reporting, specialist identity and personalisation follow the skill; the contracts are additive and
announced to Sedra Apple. Scheduled reviews stay deterministic unless a review explicitly uses native execution
under ADR 0012.
