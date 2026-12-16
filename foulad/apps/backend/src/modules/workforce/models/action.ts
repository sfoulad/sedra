import { model } from "@medusajs/framework/utils"

/**
 * One action a specialist prepared for a person (the shared prepared-action lifecycle, every specialist). Server-side state is
 * authoritative: the app shows it, never keeps its own. The capability and input are fixed when the action is prepared and are
 * executed verbatim, as the person who runs it, through the normal capability pipeline (permissions, approvals, audit unchanged).
 * One row per (business, dedupe_key), so the same advice sent twice (an escalation) points at the same action on every device.
 *
 * Status: prepared -> executing (claimed by one device) -> executed | failed (retryable until it expires) | awaiting_approval
 * (the capability needs an approval: follows the approval request) -> executed | declined | expired. A prepared action expires
 * at expires_at, or when the condition that prompted it clears.
 */
export const WorkforceAction = model
  .define("foulad_workforce_action", {
    id: model.id({ prefix: "wfact" }).primaryKey(),
    tenant_id: model.text(),
    skill_key: model.text(),
    specialist: model.text(),
    /** The skill's own name for the kind of action (for example extend_due), stable across versions. */
    kind: model.text(),
    dedupe_key: model.text(),
    episode_id: model.text().nullable(),
    capability: model.text(),
    input: model.json(),
    label: model.json(),
    preview: model.json(),
    requires_approval: model.boolean().default(false),
    status: model.enum(["prepared", "executing", "awaiting_approval", "executed", "failed", "declined", "expired"]).default("prepared"),
    expires_at: model.dateTime(),
    claimed_at: model.dateTime().nullable(),
    attempts: model.number().default(0),
    approval_id: model.text().nullable(),
    executed_at: model.dateTime().nullable(),
    /** "user:<id>" of the person who ran it. */
    executed_by: model.text().nullable(),
    /** What happened, without personal data: { status, audit_id, ... } */
    result: model.json().nullable(),
    error_reason: model.text().nullable(),
    closed_reason: model.text().nullable(),
  })
  .indexes([
    { name: "IDX_foulad_workforce_action_dedupe", on: ["tenant_id", "dedupe_key"], unique: true, where: "deleted_at IS NULL" },
    { on: ["tenant_id", "status"], where: "deleted_at IS NULL" },
    { on: ["episode_id"], where: "deleted_at IS NULL" },
  ])
