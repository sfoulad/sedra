# Readiness: Business Workspace and Living Office (2026-12-01)

Lane W (D11). This report covers why each release flag is off, what was checked, and the verdict. No production flag
was changed.

## Evidence used

- **Code:** `origin/foulad/main` at `0d90e0ecdf` and branch `feat/living-workforce-engine`.
- **Migration drift:** none. `npx medusa db:generate foulad_business_memory foulad_ai_execution
  foulad_agent_governance foulad_app_access` on a fully migrated database reported "No changes detected" for every
  module.
- **Integration tests on real Postgres with both flags on** (`integration-tests/http/workspace-office-readiness.spec.ts`):
  2 of 2 pass.
- **Unit tests:** the existing Business Workspace and Living Office suites pass in the full unit run
  (`business-memory`, `living-office`, `living-office-review`, `grouped-notifications`).
- **Production, read only:** qa-shop with the QA operator credential, 2026-12-01:
  - `platform.capabilities` lists 0 `memory.*` capabilities, and only `office.personalisation.get` and `.set` among
    the `office.*` ones;
  - `memory.context` and `office.feed` answer 403 `feature_disabled`;
  - both flags are therefore off in production, as recorded at the #45 release.
- **Records:**
  - `backlog/BACKLOG.md`: CORE-014, CORE-015, CORE-031, CORE-150, CORE-152, CORE-156 and the Build 15 note;
  - `coordination/core-to-apple.md` (16:10Z);
  - `living-office-contracts.md` §10;
  - `OWNER-DECISIONS-2026-11-30.md` BP1-BP8 and NA1-NA6.

## Business Workspace (`SEDRA_BUSINESS_WORKSPACE`)

**Why it is off.**
- The owner's standing rule is that unfinished functionality ships off. #45 was released on 2026-11-30 with the flag
  unset (CORE-014).
- Owner decisions BP1-BP6 and BP8 are still listed as open in CORE-150 (A7, Section B).
- The Build 15 note records the owner's decision to switch both flags on, "global flag first, then activate per
  business". It has not been carried out.
- No code defect is recorded against it. The only review item, the policy enforcement gate, was split out as non-essential to #59 (CORE-031).

**Readiness checks.**

| Check | Result |
| --- | --- |
| Migrations complete | Yes. No drift; the database-time triggers migration is in place. |
| End to end with the flag on | Pass. These all run through the pipeline: `memory.entries.write`, `memory.assignments.save`, `memory.recommendations.propose`, `memory.reviews.prepare`, `memory.context` (the brief contains the new task) and `memory.activity.list`. |
| Assistants only propose (BP3) | Pass. An operator-seat assistant cannot decide (403). A manager-seat assistant's decision becomes an approval request. |
| Housekeeping job | Pass. With the flag on, the Monday weekly review pack is prepared, and a second run prepares nothing (idempotent per period). |
| Scopes (BP1) | As recommended: `memory:read` and `memory:write` become available to new AI connections through the presets (`offeredScopes`). Existing connections keep their stored scopes and are never upgraded automatically. |
| AI cost | None. Reviews and the brief are deterministic, built from Sedra data. |
| Living Workforce dependency | Workforce tasks use `memory.assignments.save`. While the flag is off, the task step is refused (`feature_disabled`), recorded in the run, and the notification is still sent. |

**Verdict: ready to enable (global flag).** The code implements the recommended defaults for the open BP items. All of
them are reversible: switching the flag off hides the capabilities and stops the job again. After the flag is on:
1. run `memory.context` on qa-shop with the QA operator;
2. check that `platform.capabilities` lists the `memory.*` capabilities;
3. check that the next Monday 04:30 UTC job run records a `business-workspace` heartbeat.

## Living Office (`SEDRA_LIVING_OFFICE`)

**Why it is off.** The Living Office is gated by design. With the flag on, it serves a business only when all of these
hold:
- the business is an internal test business (`isTestBusiness`);
- it has completed the four activation gates in `living-office-contracts.md` §10:
  1. deployed SHA;
  2. Core activation check;
  3. Sedra-Apple's Build confirmation;
  4. owner approval.

Gate 4 is impossible today because `SEDRA_OWNER_ACTOR_IDS` is unset. Native AI runs additionally need
`SEDRA_NATIVE_AI=enabled` and the verified credit amount NA1, which is deferred (CORE-156).

**Readiness checks.**

| Check | Result |
| --- | --- |
| Flag on, no activation | Safe (verified). `office.feed` and `office.assignments.create` answer 403 `living_office_not_enabled`. The lifecycle job serves 0 businesses and abandons 0 runs. The commerce-event subscriber writes no feed rows. Personalisation (Build 13) keeps working. |
| Real businesses | Never served while the test-business gate exists. Serving them needs an owner decision and a code change. |
| Migrations | Complete. No drift in `foulad_ai_execution` or `foulad_business_memory`. |
| AI cost | None without the native-AI switches. The fake provider is the default; no Claude call is possible without explicit approval. |

**Verdict.**
- **The flag is safe to enable but has no effect on its own.** It becomes operational only for one internal test
  business, such as qa-shop, after the four gates. Those need these owner and Apple actions:
  - set `SEDRA_OWNER_ACTOR_IDS`;
  - Sedra-Apple's confirmation (APL-151);
  - the owner's approval through `native-ai/control`.
- **Real AI runs** also need NA1 and `SEDRA_NATIVE_AI`.
- **For real merchants, the Living Workforce replaces the need.**
  - `workforce.specialists.status` is not gated by the Living Office. It gives the app genuine per-specialist
    activity (runs in progress with real start times, completed work, needs-attention, outcomes) for the specialist
    animations.
  - The workforce's continuity-log rows are already in the Living Office feed's format, for when it is activated.

## What changed in this lane

- No defect was found that blocks either flag, so no Business Workspace or Living Office code was changed.
- The readiness suite and this report are new.
- The Living Workforce engine works without either flag:
  - with Business Workspace off, it degrades to notifications without tasks;
  - Living Office is not required.
