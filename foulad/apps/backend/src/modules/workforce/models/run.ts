import { model } from "@medusajs/framework/utils"

/**
 * The auditable history of every specialist action: one row per skill execution. Unique per (business, skill,
 * dedupe_key), so a trigger (a schedule slot, an event, a manual request) runs at most once whichever worker sees it.
 * Persistent task state: queued -> running (leased) -> succeeded | failed | skipped; a run whose worker died is found
 * by its expired lease and re-queued with backoff (up to max_attempts) or marked failed.
 */
export const WorkforceRun = model
  .define("foulad_workforce_run", {
    id: model.id({ prefix: "wfrun" }).primaryKey(),
    tenant_id: model.text(),
    skill_key: model.text(),
    skill_version: model.text(),
    specialist: model.text(),
    trigger_type: model.enum(["schedule", "deadline", "event", "manual", "retry"]),
    trigger_ref: model.text().nullable(),
    dedupe_key: model.text(),
    /** Dry runs evaluate and report what would happen; they change nothing and send nothing. */
    dry_run: model.boolean().default(false),
    status: model.enum(["queued", "running", "succeeded", "failed", "skipped"]).default("queued"),
    attempts: model.number().default(0),
    max_attempts: model.number().default(3),
    next_attempt_at: model.dateTime().nullable(),
    lease_owner: model.text().nullable(),
    lease_until: model.dateTime().nullable(),
    started_at: model.dateTime().nullable(),
    finished_at: model.dateTime().nullable(),
    duration_ms: model.number().nullable(),
    /** What the skill evaluated and decided (thresholds, counts, why), no customer personal data. */
    decision: model.json().nullable(),
    /** Each action: { type, capability?, status, audit_id?, approval_id?, task_id?, episode_ids?, recipients?, reason? }. */
    actions: model.json().nullable(),
    /** Counts: opened, resolved, escalated, linked, notifications, tasks_created, tasks_closed. */
    outcome: model.json().nullable(),
    /** Token accounting: { mode: deterministic | ai, ai_run_id, input_tokens, output_tokens, cost_usd_e4 }. */
    usage: model.json().nullable(),
    error: model.text().nullable(),
    requested_by: model.text().nullable(),
  })
  .indexes([
    { name: "IDX_foulad_workforce_run_dedupe", on: ["tenant_id", "skill_key", "dedupe_key"], unique: true, where: "deleted_at IS NULL" },
    { on: ["status", "next_attempt_at"], where: "deleted_at IS NULL" },
    { on: ["status", "lease_until"], where: "deleted_at IS NULL" },
    { on: ["tenant_id", "specialist", "created_at"], where: "deleted_at IS NULL" },
  ])
