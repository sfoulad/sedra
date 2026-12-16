# Sedra Living Workforce: Core proposal (planning only)

Status: **architecture proposal for shared Core and Apple contract alignment. No implementation.** The owner approved
the Living Workforce for planning and contract alignment only. Implementation starts after the current releases, the
CI repairs and the permanent QA infrastructure are done, and each phase needs the owner's approval.

This is Core's half of one shared Core and Sedra-Apple proposal. Sedra-Apple writes the app half; the two together
are the contract. It builds on the Living Office of PR #45 (`feat/living-office-core`, documented in
`docs/living-office-contracts.md` and `docs/native-ai-execution.md`). It is an evolution of that work, not a new
product or a replacement architecture. It reuses PR #45's existing pieces and duplicates none of them:
- the assignment engine (one model on `foulad_business_assignment`);
- the lease and heartbeat;
- the AI usage ledger;
- permissions and approvals;
- the budget controls and the human-approval threshold;
- the stable cursor and the activation gate.

In this document, **EXISTS** means present in PR #45 today; **ADDITIVE** means a new field, table, capability or
value that changes nothing existing, with the exact contract change given.

## Shared proposal

The owner asked for one shared Core and Sedra-Apple document. Its parts are linked here, not copied:

| Part | Owner | Where |
| --- | --- | --- |
| Core architecture and contracts (this file) | Sedra Core | `foulad/docs/proposals/living-workforce-core.md` (sfoulad/sedra, branch `docs/living-workforce-proposal`, PR #47) |
| Skill catalogue: 70 skills, benchmark, gaps, roll-up | Sedra Core | `foulad/docs/proposals/living-workforce-skill-catalogue.md` (same branch) |
| Capability roadmap for the missing capabilities | Sedra Core (Apple section inside) | `foulad/docs/proposals/living-workforce-capability-roadmap.md` (same branch) |
| Apple's half: workspaces (Can do / Authorised / Achieved), skill detail and configuration, authority presentation, Office representation, notifications | Sedra-Apple | §8 of `docs/LIVING_WORKFORCE_PROPOSAL.md` (sfoulad/sedra-ios, branch `feature/living-office`, PR #8) |
| Apple appendix: skill outputs mapped to existing app screens, app gaps, Apple's P0 work | Sedra-Apple | §9 of the same file |

Ownership:
- **Core** owns the skill registry, specialist identities, event processing, execution, permissions and state.
- **Sedra-Apple** owns the native workspaces, skill discovery and configuration UI, execution history, notifications
  and the Office presentation.

Apple's presentation rules that Core's contracts must support:
- the three views (Can do / Authorised / Achieved);
- approval_required uses Face ID and shows the exact diff;
- AI steps carry a subtle "Sedra AI" marker;
- nothing animates without a real Core state.

## 1. Principles

Owner:
- Premium, professional platform, never a game: POLICY §2a (sedra-agent-skills), `sedra-apple-development` and
  `sedra-living-office` are the authority; this proposal follows them in copy, notifications and animation.
- Specialist names and identity defaults: the owner decision in POLICY §2b (sedra-agent-skills PR #3) is the
  authority; §4 gives the data contract that implements it.
- Existing specialist keys (`manager`, `sales`, `marketing`, `finance`, `inventory`, `support`) and every
  merchant-customised name and appearance are preserved; Core never overwrites a customised identity.

Shared with Sedra-Apple (its draft principles, adopted):
- **Deterministic by default.**
  - Skills are deterministic by default.
  - An AI step exists only where judgment is needed, and each one has a deterministic fallback.
  - The budget gates only AI steps.
- **Event-driven.**
  - Work starts from a Postgres outbox read by the existing worker.
  - Deadlines are `next_run_at`; thresholds are evaluated when the watched record changes.
  - There is no per-skill cron and no always-on agent.
- **Skill runs are assignments.** Each run is an assignment with a steps cursor, `depends_on` and `collaborators`.
- **Run log.** An append-only log records inputs, decisions, outputs, `skill@version` and cost.
- **Skill registry.** It is versioned and has three kinds: deterministic, rule and intelligence.
  - Triggers: event, threshold, relative deadline, dependency, manual.
  - Merchant rule parameters are schema-validated and audited.
  - Delegated capabilities bound what a specialist can do.
- **Notifications.** Templates are localised, and Core applies quiet hours, preferences and dedupe before sending.

## 2. What exists in PR #45 (reused as is)

| Capability | Where | Used by the Workforce for |
| --- | --- | --- |
| One assignment model with lifecycle, status mapping, `execution_mode` (person, external_assistant, sedra_ai, workflow), `specialist`, `kind`, `collaborators`, `depends_on`, `schedule` / `next_run_at` / `recurrence_of` | `foulad_business_assignment`, `office.ts` | Skill runs and their steps |
| Heartbeat (60 s), lease (15 min), stalled / disconnected / long_running, retry by a person only | `office.ts`, `sweepConditions` | Long deterministic steps and AI steps |
| Living Office job (every 5 min): due occurrences, condition sweep, approval sync | `jobs/living-office.ts` | The existing worker that processes the outbox |
| Continuity log with database-time stamps and the stable (timestamp, id) cursor | `foulad_business_activity`, `stable-cursor.ts` | The outbox source (§5) |
| Commerce events from Core's own order and payment events | `office-commerce.ts` | Event triggers |
| Feed, specialists view, personalisation (display name, palette), shared server state for every device | `office.feed`, workspace settings `office` | Identity migration source; shared state |
| Capability pipeline (scopes, roles, tenancy, idempotency keys, approvals, audit) | `pipeline.ts`, `registry.ts` | Every skill action |
| Approval routing by capability to specialists | `specialistForCapability` | Skill approvals |
| Native AI: provider interface, fake provider, ledger (actual vs reserved vs simulated), 80% ceiling / 20% reserve, per-business and per-run caps, $0.25 approval threshold, kill switches, one allow-listed test business | `native-ai/*`, `ai-execution` module | AI steps only |
| Activation gate per business (deployed SHA, Core checks, Apple confirmation, owner approval) | execution control `office_activations` | Rollout of each Workforce phase |
| Notifications with `data.specialist`, per-person category preferences (`wantsPush`) | `push.ts`, `profile.ts` | Base of the personalised notifications |

## 3. Architecture overview

```
Core records change  ──►  foulad_business_activity (outbox rows, DB time, stable cursor)   [EXISTS]
Medusa order/payment/inventory events ──► office-commerce subscriber ──► activity rows      [EXISTS / ADDITIVE inventory]
                                   │
                                   ▼
          Living Office job (existing worker, every 5 min + on-commit wake-up)            [EXISTS + ADDITIVE dispatch]
          ├─ dispatch: read outbox after each subscriber's cursor; match skill triggers
          │            (event, threshold-on-change, dependency) → create/advance runs
          ├─ deadlines: runs whose next_run_at is due advance one step                  [EXISTS: materializeDue pattern]
          └─ conditions: stalled / disconnected / long_running                          [EXISTS]
                                   │
                                   ▼
          Skill run = assignment (kind "skill", skill_key@version, steps cursor)          [ADDITIVE fields]
          ├─ deterministic step  → capability via pipeline as the business's workforce identity (no AI, no credits)
          ├─ rule step           → merchant parameters (schema-validated) evaluated deterministically
          └─ intelligence step   → native AI (ledger, threshold, ceilings); fallback on any denial   [EXISTS gate]
                                   │
                                   ▼
          Run log (append-only)  +  feed events  +  notifications (templates, prefs, dedupe)   [ADDITIVE]
```

Nothing runs continuously: the existing job wakes on its schedule and when a transaction commits a trigger-bearing
row, does bounded indexed work, and sleeps. Idle businesses cost nothing.

## 4. Persistent specialist identities

Core is authoritative for specialist identity. That covers stable ids independent of names, default personal names,
merchant-customised names, appearance, roles and enabled skills. Every channel uses the same identity: the app, the
web, MCP results, email and notifications. Clients cache it for offline use and fall back to their built-in defaults
(the same values as below) when Core is unreachable. A merchant's `display_name` always wins, and nothing (defaults,
migrations, new releases) overwrites a customised name or appearance.

### 4.1 Contract

| Field | Status | Contract |
| --- | --- | --- |
| `key` | EXISTS | `manager`, `sales`, `marketing`, `finance`, `inventory`, `support`. Unchanged. |
| `specialist_id` | ADDITIVE | Stable per business and key, independent of renames: `spc_` + first 26 chars of base32(sha256(tenant_id + ":" + key)). Deterministic, so every device, channel and migration computes the same id. |
| `name` (merchant `display_name`) | EXISTS | Merchant-chosen name, 1-24 characters. Always wins. Never overwritten. |
| `default_name` | EXISTS field, **value changes** | `{ en, ar }` becomes the default **personal name** (table below), per POLICY §2b. Today it holds the role-style label ("Finance"); that label moves to `role`. The field's shape is unchanged; only its value changes. It ships behind the activation gate with the rest of #45, and Sedra-Apple Build 12 reads it as the personal name. |
| `role` | EXISTS field, **value changes** | `{ en, ar }` role label (table below), replacing today's labels ("General manager", ...). Same shape. |
| `responsibilities` | ADDITIVE | `{ en: string[], ar: string[] }`, short and businesslike. |
| `palette` (appearance) | EXISTS | Merchant appearance, the same validated lists (skin 0-5, hair 0-5, shirt 0-9, `hair_style`, `accessory`). Sedra-Apple calls the `hair_style` axis "headwear"; same values (`short`, `long`, `bald`, `ghutra`, `hijab`). |
| `default_appearance` | ADDITIVE | Core's default look per key as a look string (table below), matching the app's `CharacterLook.default(for:)`. The app shows `palette ?? default_appearance`. |
| `avatar_ref` | ADDITIVE | Versioned look string of the effective appearance: `look:v1:<skin>,<hair>,<hair_style>,<shirt>,<accessory>`, e.g. `look:v1:2,0,ghutra,7,none`. No URLs and no images. Clients render it with their own sprites; an unknown version falls back to the specialist's default look. |
| `enabled_skills` | ADDITIVE | `{ [skill_key]: { enabled, version, params } }` (§6.4). |
| `delegated_capabilities` | ADDITIVE | Capability names this specialist's skills may invoke (§8). |
| `notification_prefs` | ADDITIVE | `{ channels: ["push","inbox"], quiet_hours: { start: "21:00", end: "08:00", timezone }, min_urgency: passive|active|time_sensitive, muted_until?: ISO, mute_categories?: string[] }`, per specialist per business. Per-person preferences (EXISTS) still apply on top. |
| `version` | ADDITIVE | Optimistic concurrency (`if_version`), like every business-memory record. |
| `alias` | NOT REQUIRED (owner, 2026-11-30; D17) | Not part of the contract. Build 13 needs display-name customisation only. (Was proposed: an optional short name of 1-12 characters.) |

Defaults (authority: POLICY §2b, role labels as updated for the Merchant information architecture in `sedra-apple-development`, skills PR #3; values supplied by Sedra-Apple). All Arabic names and short role titles are approved (D10, D15). Personal names are customisable; role titles are standardised and localised and never merchant-editable. The permanent character reference for all six specialists is `docs/CHARACTER_REFERENCE.md` in sfoulad/sedra-ios (branch `feature/b13-characters`). Defaults only apply where no merchant look is set; merchant-customised looks are never overwritten. Looks use the `look:v1` format above.

| key | `default_name` en / ar | `role` en | `role` ar (approved, D15) | `default_appearance` |
| --- | --- | --- | --- | --- |
| manager | Khalid / خالد | Business Manager | المدير | `look:v1:2,0,ghutra,7,none` |
| sales | Sara / سارة | Sales & Orders | المبيعات | `look:v1:0,1,hijab,2,none` |
| finance | Zain / زين | Finance & Payments | المالية | `look:v1:2,0,short,4,glasses` |
| inventory | Ali / علي | Inventory & Operations | المخزون | `look:v1:4,3,short,3,none` |
| marketing | Maryam / مريم | Marketing | التسويق | `look:v1:3,2,hijab,5,none` |
| support | Noor / نور | Customer Support | الدعم | `look:v1:1,4,long,6,headset` |

Compatibility:
- The only value changes are in `default_name` and `role`, and both are shape-compatible.
- They ship behind the activation gate with the rest of #45. Build 11 never reads `default_name`: all office contracts
  are compiled off in Build 11, so there is no Build 11 risk (confirmed by Sedra-Apple).
- Keys, merchant `name` values and `palette` values are untouched.
- Everything else in §4.1 is additive.

### 4.2 Storage (ADDITIVE)

The current storage is the `office` JSON on `foulad_business_workspace_settings`. That is enough for names and
palettes, but not for skills, delegations and preferences with versioning and audit. The proposal is a
configuration table, `foulad_office_specialist`, in the business-memory module. It is not an agent model: it holds
only a business's settings per specialist key.

```
id (spc_…), tenant_id, key, display_name null, appearance json null, enabled_skills json null,
delegated_capabilities json null, notification_prefs json null, version int default 1, updated_by,
created_at/updated_at (DB-stamped), unique (tenant_id, key) where deleted_at is null
```

Migration path:
1. Create the table.
2. Backfill one row per business that already has `office.specialists`, copying `display_name` and `palette`
   verbatim (merchant names and appearances preserved; defaults are never written into these columns, so a later
   change of defaults never overwrites a merchant choice).
3. Rows for other keys are created lazily on first write.
4. `office.personalisation.get/set` read and write the new table, and keep echoing the old shape.
5. The old JSON stays readable for one release, then becomes read-only.

### 4.3 Shared state across devices and views

EXISTS: Core computes all office state, and every device reads the same `office.feed` and cursor. ADDITIVE: the feed's
`specialists[]` gains `specialist_id`, `responsibilities`, `default_appearance`, `avatar_ref`, `enabled_skills` (keys
and status only) and `notification_prefs`. The same identity block is reused by MCP results (`office.feed`), email
and notification templates. There is no client-derived state, as in Apple's rule.

## 5. Outbox and subscriber

### 5.1 Outbox source

EXISTS: `foulad_business_activity` is append-only for this purpose: rows are database-stamped, carry tenant,
entity, action, details and provenance, and support the stable cursor. Commerce rows are written by the
`office-commerce` subscriber. Using it as the outbox avoids a second event table.

ADDITIVE:
- **Transactional emission for trigger-bearing writes.** Today `logActivity` runs after the change and is
  best-effort. For writes that can trigger a skill (assignment lifecycle, approval decisions, policy and rule
  changes), the activity row is inserted in the same transaction as the change (`logActivity(..., { tx })`), so an
  event exists if and only if the change committed. Narrative-only rows stay best-effort.
- **Inventory events** (needed by the low-stock skill): subscribe to Medusa's `inventory-level.updated` and the
  reservation events. Which flows emit them is *to verify*. The subscriber writes commerce rows `stock_low` /
  `stock_out` only when a level crosses the business's threshold on that change, never by polling.
- **Payment and booking events** that exist today (`payment.captured`, order and booking status) are reused.
  Support tickets and achievements remain out of scope until Core has such records.

### 5.2 Subscriber cursor (ADDITIVE)

Table `foulad_skill_subscription`: `(subscriber, tenant_id) primary key, cursor text, updated_at`. `subscriber` is
`"skills"` for the dispatcher. The cursor is the existing stable cursor (`stable-cursor.ts`), so processing is in
(timestamp, id) order per business. Late commits within the settle window are still delivered, and nothing is
delivered twice.

### 5.3 Dispatch rules

- **Ordering.** Events are processed per business in cursor order. There is no ordering guarantee across businesses
  (none is needed). Within one run, steps execute in order (§6.2).
- **Idempotency.**
  - Every trigger computes a `dedupe_key`, for example `finance.unpaid_follow_up:order_123`.
  - Unique index `(tenant_id, skill_key, dedupe_key) where lifecycle not in ('completed','cancelled')` on
    assignments, so a redelivered event can never open a second run for the same subject.
  - Each run step is unique on `(assignment_id, step_index, attempt)` in the run log.
  - Capability calls use idempotency keys `skill:<assignment_id>:<step_index>:<attempt>` (EXISTS: pipeline
    idempotency ledger).
- **Cursor advance.** The cursor advances only after a batch has been fully dispatched, in the same transaction as
  the run creations. A crash re-reads the batch, and the dedupe keys absorb the repeat.
- **Retries.**
  - Only deterministic steps that the skill manifest declares `idempotent: true` retry automatically: at most 3
    attempts, backoff 1, 5 and 15 minutes, recorded in the run log.
  - Rule and deterministic steps with side effects outside Core (sending a customer message) are not retried
    automatically.
  - AI steps are never retried (EXISTS rule).
  - When retries are exhausted, the run is `failed` and a person retries it (EXISTS: `office.assignments.retry`).
- **Bounds.** Each tick reads at most N events per business (proposed N = 200) and at most M runs to advance
  (proposed 500) using indexed queries. A backlog shows up as an operational alert, not as runaway work.
- **Wake-up.** A commit of a trigger-bearing row may enqueue an immediate tick for that business (the existing
  job's run-now path, debounced to once per business per 10 s). Without it, the 5-minute schedule still guarantees
  progress.

## 6. Skills

### 6.1 Registry (ADDITIVE, code-defined)

Skills are Sedra-authored code modules registered with `defineSkill(manifest)`, which mirrors `defineCapability`.
They are versioned with the code; the database holds no skill code.

```ts
type SkillManifest = {
  key: string                    // "finance.unpaid_follow_up"; namespace = specialist or industry pack
  version: string                // semver; runs record key@version
  kind: "deterministic" | "rule" | "intelligence"
  specialist: SpecialistKey
  title: { en: string; ar: string }; description: { en: string; ar: string }
  triggers: Array<
    | { type: "event"; event: string; where?: object }            // activity/commerce event kinds
    | { type: "threshold"; on: string; field: string; param: string } // evaluated on change of `on`
    | { type: "deadline"; after: string; param: string }          // relative: event + param duration → next_run_at
    | { type: "dependency"; skill: string }                       // when another run completes (depends_on)
    | { type: "manual" }>
  params: Record<string, ParamSpec>  // merchant-configurable; only the types below (§6.1.1)
  requires: { capabilities: string[]; modules?: string[] }        // must be ⊆ delegated_capabilities
  steps: Array<{ id: string; type: "deterministic" | "rule" | "intelligence"; idempotent?: boolean; fallback?: string; template?: string }>
  templates: Record<string, { en: string; ar: string }>           // notification and message templates
  dedupe: (subject) => string
}
```

#### 6.1.1 Parameter types (agreed with Sedra-Apple)

Skill parameters are limited to the types the app renders natively. Core rejects, at registration, any skill whose
schema uses another type.

| `type` | Extra fields | Value |
| --- | --- | --- |
| `integer` | `min`, `max` | whole number |
| `decimal` | `min`, `max`, `currency` (ISO code or `business`) | decimal string |
| `boolean` | | true / false |
| `enum` | `options: [{ value, label: { en, ar } }]` | one option value |
| `duration` | `min`, `max` (seconds) | seconds |
| `time_of_day` | `min`, `max` ("HH:MM", business time) | "HH:MM" |
| `percentage` | `min`, `max` (0-100) | number |
| `choice` | `source`: a capability-bound list (e.g. `catalog.products.list`, `team.members.list`), `multiple?` | ids from that list, checked against the capability's results for this business |

Every parameter has `min` / `max` (where the type has a range), a `default`, `label: { en, ar }` and
`help: { en, ar }`. Values are validated on `office.skills.configure` and again when a run starts. Clients show any
type they do not know read-only, with "Change this on the web".

### 6.2 Runs as assignments (ADDITIVE fields on `foulad_business_assignment`)

| Field | Contract |
| --- | --- |
| `kind` | EXISTS; new value `skill` |
| `skill_key`, `skill_version` | text; the manifest the run was created with (runs never switch versions mid-run) |
| `steps_cursor` | integer, index of the next step |
| `trigger` | json `{ type, event_id?, subject: { type, id } }` |
| `dedupe_key` | text, unique per open run (§5.3) |
| `execution_mode` | EXISTS: `workflow` for deterministic and rule runs; an intelligence step reports on the same run through the native path |
| `next_run_at` | EXISTS: the relative deadline of the next step (e.g. order placed + 2 days) |
| `depends_on`, `collaborators` | EXISTS |

Lifecycle, heartbeat, lease, conditions, feed events, cancel and retry all EXIST unchanged. A step that waits for a
deadline leaves the run `queued` with `next_run_at`. A step that needs a person is `waiting_approval` (EXISTS).

### 6.3 Run log (ADDITIVE)

Table `foulad_skill_run_step`. It is append-only: no updates, and corrections are new rows.

```
id, tenant_id, assignment_id, skill_key, skill_version, step_index, step_id, attempt,
type (deterministic|rule|intelligence), status (succeeded|skipped|failed|fallback|waiting),
inputs json (redacted: ids and the parameters used, no customer personal data),
decision json (rule evaluated, branch taken, threshold value, why),
outputs json (capability results summarised, refs to changed records),
ai_run_id null (→ foulad_ai_run: model, tokens, actual cost; EXISTS ledger), cost_usd_e4 (0 for deterministic),
request_id, created_at (DB time)
unique (assignment_id, step_index, attempt)
```

The ledger stays the only money record; the run log points to it. Retention follows the business's
`retention_days` (EXISTS). Capability `office.skill_runs.get` (read, manager+) shows a run's steps.

### 6.4 Merchant configuration (ADDITIVE capabilities)

| Capability | Role | Contract |
| --- | --- | --- |
| `office.skills.list` | viewer | Registry entries available to the business (key, version, kind, title, params schema, required capabilities), plus each specialist's enabled state. |
| `office.skills.configure` | manager, people only | `{ specialist, skill_key, enabled, params, if_version }`. Params are validated against the manifest schema, and required capabilities must be delegated. Audited by the pipeline, with a continuity-log row (`settings_skill_configured`) recording before and after values. |
| `office.specialists.update` | manager (names, appearance, prefs); owner (delegated capabilities) | Replaces `office.personalisation.set` over time; the old capability stays. |
| `office.skill_runs.get` | manager | Run log of one run. |

### 6.5 Starter skills (from Apple's draft)

1. **Finance: unpaid follow-up** (`finance.unpaid_follow_up`, deterministic).
   - Trigger: `order_placed` with an offline or unpaid payment status. Deadline: placed + `remind_after` (default
     2 days, merchant parameter).
   - Step 1, at the deadline: if `payment_received` has arrived, stop (`skipped`). Otherwise notify the business
     (finance, urgency active) with the order and amount.
   - Step 2, optional: after `escalate_after`, notify the owner (active). A failed payment attempt, where Core
     records one, is time_sensitive (§7.1).
   - Cancelled automatically by the `payment_received` or order-cancel event, matched by dedupe key.
   - Customer-facing reminders are a separate later step behind an approval. No AI.
2. **Inventory: low-stock watch and reorder report** (`inventory.low_stock_watch`, rule plus optional intelligence).
   - Trigger: a threshold on an inventory-level change (§5.1), with per-product or default thresholds as merchant
     parameters.
   - Step 1, deterministic: compile the low and out-of-stock list with recent sales velocity from Core reports.
   - Step 2, optional intelligence: "reorder suggestion narrative". Fallback: a deterministic table, quantity =
     velocity x lead time − on hand.
   - Step 3: notify inventory and store the report as a memory entry. Low stock is active; a stock-out of an item
     that sold in the last 30 days is time_sensitive (§7.1).
3. **Sales: preparation deadline** (`sales.preparation_deadline`, deterministic).
   - Trigger: `order_placed` (to be fulfilled) or a booking confirmed. Deadline: a relative merchant parameter
     (e.g. 24 hours after order, or 2 hours before the booking).
   - At the deadline, if not yet `order_fulfilled` or checked in, notify sales (active) and show paper stacks (EXISTS
     attention item).
   - Stopped by `order_fulfilled`.

## 7. Notifications (ADDITIVE payload)

The existing push data (`type`, ids, `tenant_id`, `specialist`, `deep_link` / `route` where present) is unchanged.
These fields are added:

| Field | Contract |
| --- | --- |
| `specialist_id`, `specialist_key` | §4.1 (`specialist` EXISTS and stays equal to `specialist_key`) |
| `display_name`, `avatar_ref`, `role` | Resolved at send time: `display_name` = merchant `name` ?? `default_name` (§4.1) |
| `assignment_id` | When the notification belongs to a run |
| `category` | Existing preference category (`orders`, `bookings`, `approvals`, ...) or `workforce` |
| `urgency` | `passive` (inbox only) \| `active` (push) \| `time_sensitive` (push as iOS Time Sensitive; only for the cases in §7.1) |
| `deep_link` | `sedra://business/{t}/...` (EXISTS format) |
| `dedupe_key` | Stable per subject; the same key within the dedupe window is not sent again |
| `thread` | APNs `thread-id` = `specialist_id` + subject, so the notification centre groups by specialist |
| `template_id`, `params` | Localised template (en/ar) rendered by Core for the push body; the app may re-render from the same template |

Sending order in Core:
1. Render the template in the recipient's language (EXISTS `language` on the person's profile).
2. Apply the specialist's `notification_prefs`: mute, minimum urgency, quiet hours in business time. During quiet
   hours, `active` becomes inbox-only and is summarised when they end.
3. Apply the person's category preference (EXISTS `wantsPush`).
4. Dedupe: ADDITIVE columns `dedupe_key`, `thread` on `foulad_app_notification`, with a unique
   `(user_id, dedupe_key)` within a configurable window (default 24 hours).
5. Send.

The inbox entry is always written (EXISTS).

### 7.1 Urgency policy (approved with refinements: Decisions log D2)

- `time_sensitive`, mapped to iOS Time Sensitive, qualifies by **actual business impact**, not by category. Three
  cases, each with a merchant-configurable impact threshold (defaults, `notification_prefs.impact`):
  - **Payment failure** with amount >= `min_failed_payment_amount` (decimal with currency; default BHD 20).
  - **Approval about to expire** within `approval_expiry_window` (duration; default 2 h), with a pending effect
    (money, publishing, customer data, or a Sedra AI run).
  - **Stock-out of a selling item**, only when its sales velocity >= `min_daily_velocity` (decimal; default 0.5
    units a day over the last 30 days; real sales only).

  Below its threshold, the same case is `active`.
- **Approval about to expire.**
  - The window is `approval_expiry_window` (default 2 hours, above).
  - Sent once per approval: `dedupe_key = approval_expiring:<approval_id>`.
  - Skipped if a person viewed the approval in the last 2 hours.
  - "Viewed" is recorded in ADDITIVE fields `viewed_at` and `viewed_by` on `foulad_approval_request`. The approval
    request has no such field today; it has `decided_at`, `decided_by` and `expires_at`.
  - They are set by an ADDITIVE `POST /sedra/app/approvals/{id}/viewed` (confirmed by Sedra-Apple):
    - Body: none. Response: 204 No Content.
    - Allowed for any person whose role can see the approval (the same visibility check as the approvals list,
      including vendor seats). It is not a decision and needs no manager role. Other approvals: 404.
    - Idempotent: a repeat call only updates `viewed_at` (database time) and `viewed_by`; nothing else changes and no
      event is written. No `Idempotency-Key` is required.
    - The app calls it once when the approval's detail screen appears: fire-and-forget, no retry loop. A list view
      or a delivered notification does not count.
    - The app adopts it once it is deployed, in Build 12 or later. Until then, approvals simply count as not viewed.
  - The check runs when Core evaluates the deadline (`next_run_at` = `expires_at` - 2 hours, existing deadline
    mechanism).
- **Stock-out of a selling item.**
  - "Sold in the last 30 days" counts only real sales: order line items of non-cancelled orders.
  - It excludes test orders and every order of a test business (`isTestBusiness`, EXISTS; and test-order markers,
    such as sandbox payments or QA fixtures, as the reporting code already excludes them).
  - Sent once per stock-out episode, keyed on the item and the episode start:
    `dedupe_key = stock_out:<inventory_item_id>:<episode_started_at>`.
  - An episode starts when available stock crosses from above zero to zero or below on an inventory-level change.
    It ends, and a new episode can start later, only when stock goes back above zero.
  - Evaluated only on inventory-level change events (§5.1), never per refresh or poll. The episode start is stored
    with the outbox row that opened it.
- `active`: everything else that needs attention (unpaid follow-ups, preparation deadlines, low stock, completed
  reports).
- `passive`: routine work (progress, completed routine runs), inbox only.
- **Enforcement.** Core enforces the policy. A template declares its urgency, and Core downgrades any
  `time_sensitive` request that does not meet a case and its threshold to `active`.
- **Daily cap.** A merchant preference, `notification_prefs.time_sensitive_daily_cap` (integer, default 3), not a
  hard system limit. Notifications over the cap are sent as `active` and marked `capped: true` in the inbox entry.
- **Critical exceptions** may exceed the cap. The list is short and enumerated, never open-ended:
  1. a payment failure with amount >= `critical_payment_amount` (decimal, default BHD 200);
  2. a security or access event on the business: a new AI connection or API credential authorised, or an owner
     or manager role granted.
- **Grouping.**
  - Notifications share the `thread` (specialist + subject).
  - Several qualifying events within 10 minutes for the same specialist are grouped into one notification with a
    count. Grouping never hides a critical exception.
- **Escalation.**
  - An unread time_sensitive notification about an approval or a payment failure is escalated once to the owners
    after `escalate_after` (duration, default 1 h).
  - The escalation uses the same dedupe key with the suffix `:escalated`.
- **Dedupe and preferences.** As in §7: dedupe key and window, quiet hours, mute and minimum urgency, the person's
  own category preferences (EXISTS).
- **Identity.** The specialist's name and avatar (`display_name`, `avatar_ref`) appear wherever the channel
  supports them: push title and thread, the in-app inbox, and email from the specialist's name once email exists.

## 8. Collaboration, delegation and permissions

- **Collaboration.** EXISTS: `collaborators` and `depends_on`. A skill step can hand over to another specialist's
  skill through a `dependency` trigger. The hand-off is a real event (`assignment_completed` of the first run),
  shown as the Apple `handover` one-shot.
- **Workforce identity.** ADDITIVE: one per business, an `api_client` with kind `sedra_workforce` and label "Sedra
  workforce". Deterministic and rule steps invoke capabilities through the pipeline as this identity on channel
  `workflow`; intelligence steps use the native identity (EXISTS, channel `sedra_ai`).
- **Delegation.** A step's call is allowed only if the capability is in the specialist's `delegated_capabilities`
  AND in the identity's scopes AND the identity's role allows it. Money, publishing and other `humanApproval`
  actions remain approvals (EXISTS): a skill can prepare them but never complete them.
- **Who may delegate.** Owners only. Every change is versioned and audited.
- **Defaults.** No delegation at first. Each starter skill lists the capabilities it needs, and enabling it asks the
  owner to delegate exactly those (for example notifications only, plus `finance.transactions` read).

## 9. Extensibility (extension points only)

- **Skill packs.** Namespaced keys (`retail.*`, `food.*`, `salon.*`) registered with `defineSkill`. A pack
  declares `requires.modules` (EXISTS: business modules), so a skill is offered only where the business uses that
  module.
- **Event catalogue.** Each pack lists the event kinds it consumes; Core rejects triggers on unknown kinds at
  registration.
- **Params and templates.** The parameter types of §6.1.1 plus en/ar templates, so packs need no app release; the
  app renders native forms for those types, and Core rejects packs that use any other type.
- **Versioning.** Semver per skill. Runs pin the version they started with. A major version bump needs the
  merchant to reconfirm parameters.
- **No third-party code** in Core in any phase covered here. A future partner ecosystem would need review, signing
  and sandboxing decisions (owner, §11).

## 10. Costs, risks and phases

**Costs**
- Deterministic and rule steps spend no AI credits. Their cost is ordinary database work inside the existing job:
  bounded indexed reads per tick, a few rows per run step, and push delivery.
- Intelligence steps go through the existing native path: ledger, $0.25 approval threshold, 80% ceiling and 20%
  reserve, per-business and per-run caps, one allow-listed business at first. When budget or availability denies
  them, the deterministic fallback runs and the run log records `fallback`.
- No new always-on service, queue or cron. Storage grows with the run log and activity rows; retention applies.

**Risks and mitigations**

| Risk | Mitigation |
| --- | --- |
| A missing event if emission stays best-effort | Transactional emission for trigger-bearing writes (§5.1); a reconciliation check in the integration checks |
| Duplicate runs after redelivery or a crash | Dedupe keys with a unique index, cursor advanced in the run-creating transaction, idempotency keys on capability calls |
| Notification fatigue or a "gamified" feel | Urgency levels, quiet hours, dedupe, mute; businesslike templates reviewed by the owner; no rewards or scores |
| Over-reach of delegated powers | Owner-only delegation, intersection with scopes and role, approvals unchanged, audit |
| Inventory events not emitted by every flow | Verify Medusa's emitters before phase 3; the dashboard attention items remain the fallback view |
| Backlog in a busy business | Per-tick bounds, backlog alert, per-business processing |
| Contract drift with Apple | This proposal plus Apple's half reviewed together; all fields additive; Build 11 fields unchanged |

**Phases** (each needs the owner's approval and its own activation per business)
1. Identity: the specialist table, `specialist_id`, personal default names, avatar_ref, notification prefs and the
   additive notification payload (templates, quiet hours, dedupe). No skills yet.
2. Skill engine: the registry, runs as assignments (fields, steps cursor), the run log, the outbox subscriber cursor
   and transactional emission, merchant configuration. Starter skills 1 and 3 (deterministic).
3. Inventory events and starter skill 2 (rule plus an optional intelligence step on the single allow-listed test
   business).
4. Delegation UI flows and skill packs (extension points only, Sedra-authored packs).

## 11. Owner decisions needed

1. Review of the proposed Arabic role labels (§4.1); the names themselves are decided (POLICY §2b).
2. The specialist table (§4.2) versus keeping the JSON settings.
3. Default quiet hours (proposed 21:00-08:00 business time) and the dedupe window (24 hours).
4. Starter-skill defaults: unpaid follow-up after 2 days (owner escalation after 5); the low-stock default
   threshold; the preparation deadline (24 hours for orders, 2 hours before bookings).
5. Whether customer-facing messages (for example payment reminders to customers) are ever in scope, and behind which
   approval.
6. Delegation defaults: none, with explicit owner grants (proposed).
7. Third-party skill packs: out of scope until review, signing and sandboxing are decided.
8. The urgency policy (§7.1): time_sensitive only for payment failures, approvals about to expire (once per
   approval, skipped if viewed in the last 2 hours) and stock-outs of selling items (real sales only, once per
   stock-out episode); everything else active; routine work passive.
9. The daily cap on time_sensitive notifications per business (proposed 3 per day).

## 12. For Sedra-Apple (alignment points)

- **Identity.** Core is authoritative.
  - `default_name` carries the personal name and `role` the role label (values as in §4.1, Build 12). A merchant
    `name` always wins.
  - `specialist_id`, `responsibilities`, `default_appearance` and `avatar_ref` (`look:v1:...` strings, never URLs
    or images) are additive.
  - The same identity is used in every channel.
  - Please review the proposed Arabic role labels.
- **Notifications.** The additive payload is as in §7, with urgency `passive` | `active` | `time_sensitive`.
  `thread` = specialist plus subject. Core applies preferences, quiet hours and dedupe; the app renders the same
  template if it wants.
- **Runs and events.** Runs are assignments with `kind: "skill"`, `skill_key`, `skill_version` and
  `steps_cursor`. Feed events are unchanged in kind; skill runs emit the existing `assignment_*` events.
- **Not a game.** The premium, professional rule applies to copy and animation on both sides.
- **Questions for Apple (answered 2026-11-30).**
  1. Parameter forms: answered. Only the native types of §6.1.1; unknown types are read-only on the client, and Core
     rejects other types.
  2. `time_sensitive`: answered. iOS Time Sensitive only for the urgent cases of §7.1, under a per-business daily cap.
  3. `avatar_ref`: answered. Versioned `look:v1:<skin>,<hair>,<hair_style>,<shirt>,<accessory>`; unknown versions fall
     back to the default look.

## 13. Skill lifecycle (per business and skill)

The skill state is configuration plus an aggregate status of the skill's runs. It is not a second run state:
- each run stays an assignment, with PR #45's lifecycle and app states;
- the skill state is derived from configuration and the runs, and stored only where it is configuration
  (enabled, suspended).

| State | Meaning | Stored or derived |
| --- | --- | --- |
| `available` | In the registry, offered to this business (its requirements are met), not enabled | derived (registry + business modules) |
| `enabled` | Enabled with valid parameters; no trigger is pending | stored (`enabled_skills`) |
| `monitoring` | Enabled and waiting on something real: an open deadline (`queued` run with `next_run_at`) or an event subscription | derived from runs |
| `executing` | At least one run is `started`, `in_progress` or `long_running` | derived |
| `awaiting_approval` | At least one run is `waiting_approval` | derived |
| `completed` | The latest run completed and nothing is pending (shown as the last result; the skill keeps monitoring) | derived |
| `failed` | The latest run is `failed`, `stalled` or `disconnected` and was not retried | derived |
| `suspended` | Paused, with a reason | stored (`suspended_at`, `suspended_by`, `reason`) |

Every state is reported with `since` (database time) and `reason` (a code plus en/ar text) where applicable.

Mapping from runs (PR #45's ten app states):
- **executing:** `started`, `in_progress`, `long_running`.
- **awaiting_approval:** `waiting_approval`.
- **failed:** `failed`, `stalled`, `disconnected`.
- **monitoring:** `queued` with a deadline, or `blocked`; blocked shows as failed only when the blocker is a
  failure.
- **completed:** `completed`.
- `cancelled` does not change the skill state.

When several runs are open, the most urgent state wins: awaiting_approval > failed > executing > monitoring.

Transitions and who may trigger them:

| From → to | Who |
| --- | --- |
| available → enabled | manager or owner (`office.skills.configure`); owner if the skill needs delegated capabilities |
| enabled → available (disable) | manager or owner; open runs are cancelled, history is kept |
| enabled ↔ suspended | manager or owner (pause and resume, with a reason) |
| any → suspended | system, when a required dependency disappears (module disabled, delegation revoked, capability missing); reason `dependency_missing:<what>` |
| suspended → enabled | a person after the dependency returns (never automatic) |
| enabled / monitoring / executing / awaiting_approval / completed / failed | system, derived from runs |

**Budget suspension.** When native AI is suspended or a business's budget is exhausted, only the AI steps of
hybrid and AI skills are affected: they take their deterministic fallback and the run log records
`fallback: ai_budget_suspended`. An AI skill whose output has no meaningful fallback shows `suspended` with reason
`ai_budget_suspended` and resumes automatically when the budget allows (the budget is a platform state, not a
merchant decision). Deterministic skills are never suspended by the budget.

## 14. Per-skill management contracts (no implementation)

| Capability | Role | Contract |
| --- | --- | --- |
| `office.skills.list` | viewer | `[{ skill_key, version, kind, specialist, title, description, triggers_text: { en, ar }, params_schema, outcome_metric, requirements, state, since, reason }]` |
| `office.skills.configure` | manager; owner for delegations | `{ skill_key, enabled?, params?, authority?, if_version }`: params validated against the eight native types; authority may be lowered by a manager, raised only within the owner's delegation |
| `office.skills.suspend` / `.resume` | manager | `{ skill_key, reason }`: open runs are paused (deadlines kept), and resume re-arms them |
| `office.skills.delegate` | owner | `{ specialist, capability, limits: { max_amount?, currency?, per_day?, per_run? }, reversible? }` |
| `office.skill_runs.list` | manager | Paginated with the stable cursor (`cursor`, `limit`), filterable by `skill_key`, `state`, `from`, `to`, `has_ai`. Each run: `{ assignment_id, skill_key, skill_version, trigger, state, started_at, finished_at, cost_usd, ai: boolean, approvals, notifications, records }` |
| `office.skill_runs.get` | manager | The run plus step evidence from the run log: `[{ step_index, step_id, type, ai: boolean, status, inputs, decision, outputs, started_at, finished_at, cost_usd, ai_run_id }]` |
| `office.skills.outcomes` | manager | §15 |

Delegated limits are structured fields, never free text: `max_amount` and `currency` (per action), `per_day` (count),
`per_run` (count). `reversible: true` is set only where Core supports the reversal (for example hiding a product,
or recording an offline payment that can be reversed); the app shows "can be reversed" only then.

**Audit.** Every configuration, authority, delegation, suspension and resumption change writes:
- the pipeline audit entry (EXISTS);
- a continuity-log row `settings_skill_<change>` with the before and after values and who changed it.

The app confirms these changes with Face ID (Apple §8.1).

## 15. Merchant transparency, outcomes and attribution

Three views per specialist (Apple §8.1), each backed by Core data:
1. **Can do:** `office.skills.list` filtered to `available` and enabled skills.
2. **Authorised:** enabled skills with their parameters, authority levels and delegated capabilities with limits.
3. **Achieved:** factual outcome summaries from the run log and business data (`office.skills.outcomes`).

There is no gamification: no scores, levels, ranks, streaks, badges or artificial performance ratings (POLICY §2a).

Outcome contract (one per skill metric, per period):

```
{ skill_key, specialist, metric, value, unit: count|amount|percentage|duration, currency?, period: { from, to },
  baseline?: { value, period }, attribution: { rule, window?, disclosed_text: { en, ar } },
  records: { type: "orders"|"payments"|"products"|"approvals"|"runs"|..., filter?: {...}, id?: "..." },
  summary: { en, ar }, measurable: true }
or { skill_key, metric, measurable: false, reason: { en, ar } }
```

- `records` is the link-through target. The app opens the filtered list or the record. Every figure must resolve to
  these records.
- The summary is factual, for example "12 unpaid orders followed up; 9 paid, BHD 412 collected".
- Attribution rules are explicit, configurable where they include a window, and disclosed with the figure. For
  example, a payment counts as recovered only if it is recorded after the first follow-up and within
  `attribution_window` (default 7 days).
- Never invented. Correlation without a defensible rule is reported as "not measurable" with the reason.
- Values are computed by Core from genuine records only (orders, payments, inventory levels, approvals, the
  continuity log, the run log). Test businesses and test orders are excluded.

Per-skill outcome fields are in the catalogue.

## 16. Per-specialist filtering (Apple dashboard change, Decisions log D3)

Sedra-Apple moves alerts, approvals, assignments, activity and skill management into each specialist's workspace;
the Office dashboard keeps the workforce and consolidated performance. Checked against the Core contracts:

| Data | Today | Contract (ADDITIVE where marked) |
| --- | --- | --- |
| Assignments | EXISTS: `office.feed` returns them grouped under `specialists[].assignments` | ADDITIVE: optional `specialist` filter on `office.feed` (returns only that specialist's block and events) and on `memory.assignments.list` |
| Activity (events) | EXISTS: every feed event carries `specialist`, but there is no filter parameter | ADDITIVE: `office.feed?specialist=<key>` filters events (stable cursor per specialist filter) |
| Approvals | EXISTS: per-specialist count (`counts.approvals_pending`) and routing (`specialistForCapability`); `approvals.list` has no specialist filter | ADDITIVE: `specialist` filter on `approvals.list` and `GET /sedra/app/approvals`, and `specialist` in each approval item |
| Alerts | EXISTS: alert events carry `specialist`; dashboard attention items map by `attention_kinds` | ADDITIVE: `specialist` in each dashboard attention item |
| Skills, runs, outcomes | Proposed (§14, §15) | Each takes an optional `specialist` filter (`office.skills.list`, `office.skill_runs.list`, `office.skills.outcomes`) |
| Consolidated performance | EXISTS: business reports; outcomes (§15) | `office.skills.outcomes` without a filter returns all specialists for the dashboard |

### 16.1 Feed additions requested by Sedra-Apple (Wave 1 prerequisites; Build 12 needs none)

1. **Plain-language event title and specialist identity** (ADDITIVE to #45's `office.feed` events).
   - #45 already has part of it:
     - each event carries `specialist` (the key);
     - each event carries `summary`, a short English sentence written by Core when the event happened.
   - Added:
     - `title: { en, ar }`, merchant-facing, rendered by Core from a per-event-type template with the event's own
       fields (no personal data);
     - `specialist_id` next to the existing `specialist` key.
   - `summary` stays for compatibility. The app can stop deriving activity from the audit log.
2. **Per-specialist attention breakdown** (ADDITIVE, optional), in the feed's `specialists[]`:
   - Shape: `attention: [{ kind, count, records: { type, filter | id } }]`, the same `records` shape as the outcome
     contract (§15).
   - Example: `{ kind: "out_of_stock", count: 18, records: { type: "products", filter: { stock: "out_of_stock" } } }`.
   - Counts come from the same queries as the dashboard attention items (EXISTS), mapped by `attention_kinds`. Today
     the app derives this from the dashboard.

## 17. Decisions log

Source: Owner approval, confirmed directly in the Core session on 2026-11-30 (also recorded in Apple's POLICY). The
policy text is not restated here.

| # | Decision | Effect on this proposal |
| --- | --- | --- |
| D1 | The 70-skill catalogue and this architecture are the strategic roadmap, subject to the existing security, architecture and release requirements. | The whole proposal set |
| D2 | Wave 1 (the 12 P0 skills) is approved. Wave 2 follows Wave 1's integration, verification and acceptance. BLOCKED skills wait until their dependencies are available and approved. Existing functionality and PR #45 are reused, with no duplicate execution systems. | Catalogue §5; sequencing below |
| D3 | Time Sensitive notifications approved: native iOS Time Sensitive, subject to Apple's notification requirements. Qualification by business impact; the daily cap is a configurable preference (default 3); dedupe, grouping, escalation, merchant preferences and enumerated critical exceptions; the specialist's personal name and avatar wherever supported. | §7, §7.1 |
| D4 | Dashboard (Apple): the Office dashboard shows the animated workforce plus consolidated performance. Operational alerts, approvals, assignments, activity and skill management live in the specialist workspaces. Apple fixes the animation defect and the layout issues before adding visual complexity. | §16 (per-specialist filtering) |
| D5 | Capability roadmap as briefed. No paid service and no live financial capability without explicit owner approval. | `living-workforce-capability-roadmap.md` |
| D6 | Governance: Core is authoritative for identities, skills, permissions, events, assignments, execution history and business state. Sedra-Apple owns native presentation, animations, workspaces, configuration and notifications. Premium, with no gamification and no artificial activity. Existing release and infrastructure obligations come first. | Shared proposal index, §1, §15 |

| D7 | Sara's default look `look:v1:0,1,hijab,2,none` (relayed by Sedra-Apple); the character reference is linked. Merchant looks are never overwritten. | §4.1 |
| D8 | Build 13 role labels (POLICY §2b as updated; `sedra-apple-development`). | §4.1 |
| D9 | Business capabilities extend `/experience` as the first Wave 1 item. | §19 |
| D10 | Khalid's Arabic role label is "المدير" (owner-confirmed in the Core session); the other Arabic labels stay under review. | §4.1 |
| D11 | Core is the authoritative source of feature availability, permissions and subscription entitlements. Unavailable, unauthorised or unknown capabilities stay hidden. The flag set is versioned, unknown means hidden, and flags are grouped by area, so new capabilities need no navigation redesign (owner-confirmed in the Core session). | §19 |
| D12 | AI usage per specialist is included once Core supports it, through the additive per-specialist breakdown in `office.ai_usage` (owner-confirmed in the Core session). | §20 |
| D13 | Invoicing (VAT and invoices) and Point of Sale are future capability-roadmap items only; Build 13 scope is unchanged (owner-confirmed in the Core session). | capability roadmap §9, §10 |

| D14 | Name personalisation ships in Build 13, released standalone and independent of AI: no model, no credits, every plan (PR #48, `feat/specialist-identity`). | §4; PR #48 |
| D15 | Arabic defaults approved: خالد / المدير, سارة / المبيعات, زين / المالية, علي / المخزون, مريم / التسويق, نور / الدعم. Personal names are customisable; role titles are standardised, localised and never merchant-editable. | §4.1; PR #48 |
| D16 | Business operating hours, booking availability and workforce office hours are separate concepts. There is no booking fallback, and office hours are visual only (relayed by Sedra-Apple). | §19.1 |

| D17 | Build 13 needs display-name customisation only; a separate `alias` field is not required (owner, 2026-11-30). | §4.1 |

D7-D9 and D16 were relayed by Sedra-Apple; D10-D15 and D17 were confirmed directly by the owner in the Core session on
2026-11-30.

### Implementation sequencing

- Wave 1 starts only after these are released:
  - #33 (development environment isolation);
  - #43;
  - #32 (production acceptance workflow);
  - #45 (the Living Office core), after its review, because Wave 1 builds on #45.
- Wave 1 ships behind the activation gate (`living-office-contracts.md` §10), per business. It turns on only after
  the four agreed gates:
  1. the deployed SHA;
  2. the Core integration checks on that business;
  3. Sedra-Apple's confirmation;
  4. the owner's approval.
- Wave 2 starts only after Wave 1's acceptance.

## 18. On-device intelligence strategy (Core's side, planning only)

Owner directive, planning only. It changes nothing in Build 12, Wave 1 or Wave 2 (all P0 skills are deterministic).
The principle is recorded in the shared skills by the skills agent and is referenced here, not restated: the
execution order runs from deterministic rules to approved cloud AI only when genuinely necessary. Devices provide
opportunistic intelligence; Core stays authoritative.

### 18.1 Execution placement per step

- **Declaration.** Each AI or hybrid step in the skill manifest (§6.1) declares:
  - `placements`: the allowed set among `deterministic`, `device_framework` (native Apple ML frameworks),
    `device_model` (small local specialist model), `device_foundation` (on-device foundation model) and `cloud`;
  - `preference`: the order to try them;
  - `data_class`: `public` | `business` | `personal`;
  - `authoritative`: boolean.
- **Decision.** Core decides placement per run from:
  - the step policy;
  - data sensitivity (`personal` data never leaves Core for a device it is not already displayed on, and never goes
    to the cloud beyond data minimisation);
  - availability (a capable device that accepted a lease, an approved model, the budget).
- **Never on a device:** a step whose outcome must be authoritative or financial. Financial calculations and
  transactions stay deterministic in Core. Examples: amounts, refunds, reconciliation, reorder quantities, approval
  decisions, permission checks.
- **Recorded.** The decision and its reason go in the run log (`placement`, `placement_reason`).

### 18.2 Shared execution interface (Core ↔ device)

- **Offer.** Core offers an optional **device task** for an eligible step. It is a lease on the assignment step,
  reusing PR #45's lease and heartbeat: `lease_owner` = device id, `lease_expires_at`, heartbeat while working.
- **Payload.** The offer carries the step input (minimised), the allowed model ids@versions, the output schema and
  a deadline.
- **Acceptance.** A device accepts only when its own governor allows (Apple, §18.8). If it declines, or the lease
  expires, Core falls back per the step policy (§18.3). The fallback is recorded.
- **Result.** It comes back with `model_id@version`, `placement`, `device_class` (e.g. `iphone-a17`, `ipad-m2`),
  timings and an idempotency key (`device:<assignment_id>:<step_index>:<attempt>`). A repeat submission returns the
  first result.
- **Validation before any effect.** Core validates the output schema, numeric bounds, business rules and the
  permissions of the acting identity. Local outputs never bypass Core authorisation and are never trusted as
  authoritative: they are inputs to Core's deterministic step or proposals for a person.
- **Run log.** Placement, device class, model and validation outcome. Device results are never billed to the
  credit ledger (no cloud usage).

### 18.3 Offline and continuity

- No skill depends on a device being online.
- Every device-eligible step has a Core-side fallback, in its declared order:
  - a deterministic or degraded result (e.g. a template instead of a narrative);
  - a cloud step within the budget and approval rules (§18.5);
  - deferral to the next eligible window, with the deadline unchanged.
- Business operations continue with all devices off.

### 18.4 Provider-independent model registry (Core side)

Core holds the authoritative registry and the mapping of which models are approved for which skill steps. Apple owns
download, cache and the on-device governor; downloads are optional and versioned. Every downloaded model artefact is verified on
the device against the registry's `sha256` and `signature` before use. A mismatch means the artefact is discarded and
the step falls back.

```
{ capability: "text_classification" | "text_normalisation_ar_en" | "image_label_check" | "summarisation" | ...,
  model: "<id>@<version>", provider, licence, placement: device_framework|device_model|device_foundation|cloud,
  device_compatibility: { classes: [...], min_os }, size_mb, resource_class: light|medium|heavy,
  accuracy: { en: { metric, value }, ar: { metric, value } }, execution_limits: { max_input_tokens?, timeout_ms },
  artefacts: [{ url_ref, sha256, signature, size_mb }],   // every downloadable file; signature by Sedra's model-signing key
  fallback: "<step fallback>", approval_state: candidate|approved|retired,
  evidence_ref: "<benchmark report reference>", approved_by?, approved_at? }
```

### 18.5 Cloud fallback

Cloud fallback uses PR #45's controls unchanged:
- the 80% credit ceiling and 20% reserve;
- per-business and per-run caps;
- the $0.25 human-approval threshold;
- data minimisation and the privacy rules;
- owner authorisation (allow-list and kill switches).

It never causes unexpected spend. When credits are exhausted or execution is suspended, the deterministic or
degraded path runs.

### 18.6 Model approval gate

A model cannot be `approved` for production without:
- **physical-device benchmark evidence:** latency, memory, energy, thermal behaviour, size on disk, UI
  responsiveness during execution, and task accuracy in Arabic and English;
- **documented business value** for the skill step.

Approval is an owner decision, recorded in the registry (`approved_by`, `approved_at`, `evidence_ref`). Retiring a
model is immediate, and steps fall back.

### 18.7 Where the catalogue uses it

The catalogue note "On-device candidates" marks, for the 6 hybrid and 3 AI skills, which steps may run on a device
and which stay in Core.

### 18.8 Sedra-Apple: device resource governor and benchmark plan

Written by Sedra-Apple in the shared skills: `sedra-apple-development` (sfoulad/sedra-agent-skills, PR #3, branch
`apple/living-office-dash`). Summary:
- **Governor.** One shared governor that every local inference asks first. It declines the lease when conditions do
  not allow, and Core falls back (§18.2, §18.3).
- **Downloads.** Models are optional, versioned downloads. They are checksum- and signature-verified against Core's
  registry (`artefacts[].sha256`, `artefacts[].signature`, §18.4), LRU-capped and removable.
- **Benchmarks.** Run on the oldest supported iPhone, a current iPhone, an iPad and iPhone Duo, with owner approval
  per model (§18.6). iPhone Duo is Apple's foldable iPhone (outer and inner displays) and a permanent first-class
  target, recorded in `sedra-apple-development`.

## 19. Business capabilities (single availability source)

Merchant information architecture and terminology: owner-approved for app Build 13, recorded in
`sedra-apple-development` (skills PR #3). This section is Core's contract for it.

**Authority (D11).** Core is the authoritative source of feature availability, permissions and subscription
entitlements. Unavailable, unauthorised or unknown capabilities stay hidden in every client.

**Extensibility (D11).** The flag set is designed so future capabilities need no navigation redesign:
- **Versioned:** `capabilities.version`.
- **Unknown means hidden:** a flag the app does not know, or one missing from the response, is hidden.
- **Grouped by area:** `areas: { workforce: [...], ai: [...], commerce: [...], channels: [...], finance: [...] }`
  lists flag names per Settings area, so the app places a new flag under its area without a release that changes
  navigation.

**Choice: extend the existing `GET /sedra/app/businesses/{t}/experience` response.** No new endpoint.
- Today it returns, for the requesting member, the screens they may see: active modules ∩ entitlements ∩ role,
  restricted for vendor seats.
- Fields today: `tenant_id`, `role`, `context`, `vendor_id`, `screens[]`, `active_modules[]`, `sales_channels[]`,
  `entitlements { plan, features, limits }`, `business_roles`, `marketplace_operator`.
- It already resolves the member, role and modules, so it is the natural single source.

ADDITIVE field:

```
capabilities: {
  version: 1,
  areas: { workforce: ["skills_registry","skill_configuration","automation_rules","workforce_notifications"], ai: ["ai_usage","ai_authority","on_device_models"],
           channels: ["business_communication","courier_integrations"], finance: ["settlements_payouts","taxes_invoicing"], commerce: ["pos","vending"] },
  flags: { <name>: { available: boolean, enabled: boolean, reason?: "not_implemented" | "not_enabled" | "not_permitted" | "plan" | "activation_pending" | "<capability_missing>" } }
}
```

- **Modelling choice.** Each flag is an object `{ available, enabled, reason? }`:
  - `available`: implemented in Core and permitted for the requesting member;
  - `enabled`: switched on for this business.
- The app shows a feature only when both are true; otherwise `reason` explains why, for an informative empty state.
- **Additive and versioned.** Flags the app does not know are ignored, and flags missing from the response mean false.
- **First Wave 1 item.** This is a small read-only contract and comes first in Wave 1. It lets Build 13 gate Settings
  without app-side backend logic. Until the routes behind a flag exist, the flag reports
  `available: false, reason: "not_implemented"`.

| Flag | Turns on with | Today |
| --- | --- | --- |
| `skills_registry` | Wave 1 registry (§6.1) and activation (§10 of the contracts) | not_implemented |
| `skill_configuration` | Wave 1 configuration (§14) | not_implemented |
| `automation_rules` | Wave 1 rule parameters (§6.1.1, rule kind) | not_implemented |
| `ai_usage` | PR #45 `office.ai_usage` and the activation gate | implemented in #45, not deployed; activation_pending |
| `ai_authority` | §14 authority and delegation | not_implemented |
| `on_device_models` | §18 model registry (after the approval gate) | not_implemented |
| `workforce_notifications` | §7 notification prefs (Wave 1) | not_implemented |
| `business_communication` | capability roadmap §1 (customer channels with consent) | channel_missing |
| `settlements_payouts` | capability roadmap §3 (live payments and settlement) | live payments off |
| `taxes_invoicing` | capability roadmap §9 (Invoicing: VAT and invoices; future) | not_implemented |
| `courier_integrations` | capability roadmap §5 | not_implemented |
| `pos` | capability roadmap §10 (Point of Sale; future) | not_implemented |
| `vending` | existing `devices.vending` module (preview) | available where the module is active |

Each flag also applies the member's role, using the same rules as `screens`. Configuration and authority flags need
manager; delegation needs owner; vendor seats never see them.

### 19.1 Operating hours and workforce office hours (Wave 1, right after capabilities; ADDITIVE)

**Three concepts that are never coupled.**
1. **Business operating hours:** when the business is open.
2. **Booking availability** per location and resource. It exists today (`bookings.schedule.*`, `BookingRule`,
   exceptions) and stays separate.
3. **AI Workforce office hours:** when the Living Office shows the specialists as present.

Booking availability is never used as a fallback for either of the other two.

**Verified today.**
- The business has a `timezone` (tenant), returned by `GET /sedra/app/businesses/{t}/dashboard`.
- There are no structured business opening hours; the website contact `opening_hours` is free text.
- Booking locations have their own weekly rules.

**Business operating hours.** Returned in `GET /sedra/app/businesses/{t}/experience`, readable by viewer and above.
A manager or owner edits them in Business Preferences, and every change is audited.

```
operating_hours: {
  timezone: "Asia/Bahrain",                                   // IANA
  weekly: [{ weekday: 0-6, ranges: [{ start: "HH:MM", end: "HH:MM" }] }],
  closed_weekdays: [0-6],
  source: "business" | "none"
}
```

- Several ranges per day are allowed.
- An overnight range has `end < start`, crosses midnight and counts to its start day (e.g. Thursday 18:00-02:00 is
  Thursday's).
- Room is left for exceptions and holidays later (additive fields).
- `none` means not configured: `weekly` is empty and only `timezone` is set.

**Workforce office hours.**

```
workforce_hours: { source: "business_hours" | "custom" | "default", weekly?: (same shape as operating_hours.weekly) }
```

- The source is `business_hours` when business hours are set, `default` otherwise. `custom` comes later.
- With nothing configured, the app keeps 21:00-05:00 in business time as night.

**Office hours are visual only.** They never suspend backend automation, monitoring, deadlines or deterministic
skills. They change only how the Living Office presents the specialists. Quiet hours for notifications (§7) are a
separate preference.

**Until this ships**, the app uses the dashboard `timezone` with the default night window 21:00-05:00.

## 20. Needs Core support (hidden until available)

The app hides these until the matching capability flag is on.
- **Specialist settings:** enabled skills, authority and notification preferences (§4, §14; Wave 1).
- **AI credits per specialist** and an ai-usage breakdown by specialist (owner-confirmed, D12: included once Core
  supports it).
  - PR #45's ledger can attribute it: every `foulad_ai_run` row has `specialist`, and the platform report already
    groups by specialist.
  - What is missing is a per-business, per-specialist breakdown in `office.ai_usage` (ADDITIVE:
    `breakdown.by_specialist[]`).
- **Capability roadmap items:** settlements and payouts (§3), invoicing with VAT (§9), courier (§5), communication
  channels (§1), point of sale (§10).

**Reused unchanged** (existing screens and contracts):
- Business Information;
- Preferences (time zone, currency, hours);
- Team;
- Verification;
- Payments;
- Delivery;
- Domains;
- Marketplace;
- MCP connections and access keys.
