# AI Business Partner: owner questionnaire (8 questions)

> **Historical, dated 2026-11-30.** Part of the 2026-11-30 decision set. Later owner decisions and merged work supersede
> parts of this document (guest checkout and customer email codes: ADR 0019; email provider and PR #40: merged adapter,
> Cloudflare direction; billing: Tap primary; multi-domain: custom domains on Cloudflare for SaaS). See the
> superseded-by list in [OWNER-DECISIONS-2026-11-30.md](OWNER-DECISIONS-2026-11-30.md). Where documents differ, the
> current documents win.

Status: decision record, 2026-11-30. Documentation only. Nothing here changes code or production.

Source: `foulad/docs/ai-business-partner.md` §9 on branch `feat/ai-business-partner-architecture` (`b5e053480a`, WIP,
not reviewed, not deployed). "Code today" below means what that branch implements, read from
`lib/foulad/capabilities/memory.ts`, `capabilities/workspace.ts`, `authz.ts`, `ai-authorization.ts`,
`approval-kinds.ts`, `pipeline.ts` and `jobs/business-workspace.ts` on that branch. Production (`foulad/main`,
`be2a2f132e`) has none of it.

Owner rules applied to every answer:

- **Zero additional spending.** No new paid service, no paid model calls.
- **Live payments stay off.**
- **Claude credits are reserved for Sedra product intelligence**, not for development or QA.
- Each recommendation is rated on security, spending, Sedra-Apple impact and reversibility.

How to answer: reply per question with "agree" or your choice. Q7 is already decided.

## Summary

| # | Question | Recommendation | Code today | Apple impact |
| --- | --- | --- | --- | --- |
| 1 | Default memory access for connections | New connections get the scopes by preset; existing ones are offered them, never auto-granted | Matches | Small: one "offer new permissions" prompt |
| 2 | Customer-specific memory | Not now; keep PII screening | Matches (PII removed) | None |
| 3 | Who decides | Manager minimum, plus an optional `memory.decide` permission later | Manager minimum | None now |
| 4 | Approval expiry (24 h) | Keep 24 h for the approval; the proposal stays open | Matches | None |
| 5 | Assignments to assistants and people | Assistants may be assignees; assigning work to a **person** needs approval | Assistant may assign to a person without approval (gap) | Small |
| 6 | Retention and "forget" | Keep by default; per-business retention setting; owner-only hard forget | Retention setting exists; no forget | Small (Phase 2 screen) |
| 7 | Sedra's own assistant | **Decided:** yes, server-side native AI execution (see Q7) | Not built | Large (shared model) |
| 8 | Dedicated approval screen | Generic now; dedicated "business decision" kind later with Sedra-Apple | Generic `config_change` with new summaries | None now |

---

## Q1. Default access for AI connections

**Question.** Should new "Read only" connections get `memory:read` and new "Assistant" connections `memory:write` by
default, and should existing connections be offered the new scopes?

**Options.**

- A. Presets include the scopes for new connections; existing connections are offered them in the app (opt-in).
- B. Never by default; the owner ticks memory scopes per connection.
- C. Grant automatically to every connection, including existing ones.

**Recommendation: A.**

**Rationale.**

- Security: an existing connection never gains access silently. New connections show the scopes on the consent page
  (`SCOPE_INFO` texts exist on the branch), so the person sees what they grant. Deciding is never a scope (Q3).
- Spending: none.
- Sedra-Apple: the AI connections screen needs an "Offer new permissions" action for existing connections. The scope
  list is additive in `GET /sedra/app/ai/permissions`, so older app builds keep working.
- Reversible: yes. The owner can edit or revoke any connection; presets can be changed in one constant.

**Code today.** `authz.ts` adds `memory:read` and `memory:write` to `ALL_SCOPES`. `READ_ONLY_SCOPES` is every
`*:read` scope, so "Read only" gets `memory:read`; the operator preset gets both. Stored scope lists of existing
connections are unchanged. There is no "offer" flow in the app yet.

## Q2. Customer-specific memory

**Question.** Is memory about individual customers wanted (for example a regular customer's delivery preference)?

**Options.**

- A. Not now. Business memory stays about the business; personal data is removed before storage.
- B. Yes: a separate table linked to `customer`, masked in AI output, deleted with the customer.

**Recommendation: A** (revisit after customer accounts are live and the privacy policy covers it).

**Rationale.**

- Security and privacy: B would put customer personal data in a store that every connected assistant reads. It
  needs its own masking, deletion and disclosure review (the same "minimum necessary" line as Address v2).
- Spending: none either way.
- Sedra-Apple: none for A.
- Reversible: A keeps every option open. B, once data exists, would need a purge path.

**Code today.** Every free-text field is screened before storage. Emails, phone numbers, long digit runs,
Luhn-valid cards and IBANs are replaced, and the row records `redactions`. Names are not detected. The tool
descriptions say not to store customer data.

## Q3. Who decides

**Question.** Is manager the right minimum role for deciding decisions, policies and plans and for changing
objective status, or owner only? Should a per-member `memory.decide` permission exist?

**Options.**

- A. Manager minimum (as built). Add an optional `memory.decide` permission in Phase 2 for owners who want to restrict it.
- B. Owner only.
- C. Manager now, and `memory.decide` now.

**Recommendation: A.**

**Rationale.**

- Security: deciding is always a person's act (`humanApproval`). An assistant's call becomes an approval request
  that runs as the approver, and the role is checked again at execution. These are business-plan decisions, not
  money movements; money actions keep their own `permissions.ts` checks.
- Spending: none.
- Sedra-Apple: none for A. C would add a permission toggle to the team screen.
- Reversible: yes. Raising the minimum role is a one-line change.

**Code today.** `DECIDE = { minRole: "manager", humanApproval: true }` on `memory.decisions.decide`,
`memory.objectives.set_status`, `memory.policies.decide`, `memory.plans.decide`, `memory.recommendations.respond`,
`memory.reviews.complete` and `memory.settings.set`. There is no `memory.decide` permission.

## Q4. Approval expiry

**Question.** Approval requests expire after 24 hours (platform default). Is that acceptable for assistant proposals?

**Options.**

- A. Keep 24 hours. The approval expires, the proposal itself stays `proposed` and can be decided later in the app.
- B. A longer expiry (for example 7 days) for `memory.*` approvals only.

**Recommendation: A.**

**Rationale.**

- Security: a short-lived approval limits stale intent. Approvals carry intent, not versions: an approval that runs
  after the row changed fails with `conflict`. A longer window adds little because the proposal does not expire.
- Spending: none.
- Sedra-Apple: none. The app already lists pending approvals.
- Reversible: yes (one constant, or a per-capability override later).

**Code today.** `pipeline.ts`: `APPROVAL_TTL_MS = 24 * 3600 * 1000` for every capability. Proposals stay in their
tables with status `proposed`.

## Q5. Assignments to assistants, and assistants assigning people

**Question.** May a task name an assistant (a specific AI connection) as owner, and may assistants assign work to
people without approval?

**Options.**

- A. Assistants may be assignees. An assistant creating a task for a **person**, or reassigning one, needs approval.
- B. Both allowed without approval (as built for new tasks).
- C. Only people may be assignees.

**Recommendation: A.**

**Rationale.**

- Security: an assistant should not be able to put work on a person's list unasked (it is also a notification
  spam vector once notifications exist). Assigning to itself or leaving a task unassigned is harmless.
- Spending: none.
- Sedra-Apple: an assistant-created person task appears as an approval ("Assign to Fatima?"), using the generic
  approval screen.
- Reversible: yes.

**Code today.** `memory.assignments.save` accepts assignee types `person`, `assistant`, `role` and `unassigned`,
and checks that the named person or AI connection belongs to the business. An assistant **can** create a new task
assigned to a person without approval. It is refused only when reassigning or cancelling a task a person created
for a person (`person_required`). Executor values are `person`, `assistant` and `scheduled`; nothing runs in the
background. A follow-up change is needed for A: route "assistant assigns a person" through `humanApproval`.

## Q6. Retention and "forget"

**Question.** Keep superseded and archived memory forever, or purge after a period? Should an owner be able to
hard-delete an entry?

**Options.**

- A. Keep by default. Each business may set a retention period. Add an owner-only, people-only, audited
  `memory.forget` that hard-deletes one lineage (for something stored by mistake).
- B. A fixed platform purge (for example 24 months).
- C. Keep forever, no forget.

**Recommendation: A.**

**Rationale.**

- Security and privacy: "forget" is needed when someone stores personal or secret data by mistake. It is people
  only, so no assistant can erase history. Default keep preserves the audit trail.
- Spending: none (Postgres rows; tiny volume).
- Sedra-Apple: a retention picker and a "Delete permanently" action in Phase 2.
- Reversible: the setting is. A forget is deliberately not, which is why it is owner-only and audited.

**Code today.** `memory.settings.set` stores `retention_days` (30 to 3650, or null to keep). The job
`business-workspace.ts` purges superseded and archived memory, closed tasks and old activity only when a business
has set one. Default is null (keep). There is no `memory.forget` or `memory.export` yet.

## Q7. Sedra's own assistant: DECIDED

**Question.** Will Sedra's own assistant run server-side inside Sedra (with its own identity and a model cost), or
only as a client of the same MCP endpoint?

**Owner decision (recorded 2026-11-30): yes, server-side native AI execution**, alongside MCP assistants and
deterministic workflows.

- Initially only for **authorized internal test businesses**.
- It shares the same assignment model, specialist identities, permissions, memory and audit as MCP assistants.
  There is no second system.

**What this means for the build (constraints that follow from the decision and the owner rules):**

1. **One pipeline.** Native execution calls the same capabilities through `invoke`, with the same scopes, roles,
   rate limits, idempotency, dry-run, approvals and audit. "AI proposes, people decide" is unchanged: its decisions
   become approval requests.
2. **Its own identity per business.** Each specialist identity is an `ai_assistant` API client (labelled, for
   example "Sedra assistant"), never a person's session. Its writes are attributed to it in memory provenance and
   in the audit log.
3. **Gate.** A server-side allowlist of internal test businesses (flag on the business or a Railway variable). Any
   other business is refused before any model call. Production merchants are not enabled without a new owner
   decision.
4. **Model usage.** Model calls from native execution are product intelligence, which is what the reserved Claude
   credits are for. They are not used for development or QA: tests use fakes or recorded fixtures, and no model call
   happens in CI. A per-business daily budget and a global kill switch should exist before the first call.
5. **Deterministic workflows** (scheduled reviews, reminders, due-date checks) run with no model at all, as the
   branch's `business-workspace` job already does.

**Code today.** Not built. The branch has no server-side model call (the design doc's principle 5: "no LLM calls
inside Sedra"), and the `business-workspace` job is deterministic. That principle, and the constitution's "Sedra
itself requires no paid AI inference" (WIP item B7), now need an update to match this decision. Living Office
(specialists, `office.assignment.report`, personalisation, notification origin) is also not on the branch and must
be agreed with Sedra-Apple first.

**Sedra-Apple impact: large.** Specialist identities, activity reporting and notification origin
(`system` versus `ai_recommendation`/`assistant`) are shared contracts with the app.

## Q8. Approval review screen

**Question.** Should the app get a dedicated "business decision" approval kind and screen, or is the generic
approval with the new summary enough?

**Options.**

- A. Generic now (new summaries only). Plan a dedicated `business_decision` kind together with Sedra-Apple once the
  Living Office contracts are agreed.
- B. Dedicated kind now.

**Recommendation: A.**

**Rationale.**

- Security: equal. Both run as the approving person.
- Spending: none.
- Sedra-Apple: A needs no app change, because no new enum value reaches the app. B adds an enum value that older app
  builds must decode, plus a new screen.
- Reversible: yes. A new kind is additive later.

**Code today.** `approval-kinds.ts` keeps the existing `config_change` kind and adds English and Arabic summaries
for the eight `memory.*` approval capabilities ("Business decision proposed by an assistant: review and decide",
and similar).

## Follow-ups that come from these answers (not done here)

- Q5 A: an approval path when an assistant assigns work to a person.
- Q6 A: `memory.forget` and `memory.export` (Phase 2).
- Q7: update the design doc principle 5 and the constitution text, and design the internal-test-business gate, the
  per-business budget and the kill switch before any model call.
- Known defect on the branch (WIP recovery §3.2): the resume-brief cursor uses the application clock and fails a
  unit test on every run. Fix it before review.
