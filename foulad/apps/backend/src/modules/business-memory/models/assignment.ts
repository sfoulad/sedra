import { model } from "@medusajs/framework/utils"

/**
 * A task: who does what by when, with dependencies, priority, progress and blockers. executor tells who carries it
 * out: the merchant's team (person), an assistant in a conversation (assistant) or a Sedra scheduled job (scheduled).
 * Sedra never claims an assistant works in the background: assistant tasks advance only when an assistant is used.
 */
export const BusinessAssignment = model
  .define("foulad_business_assignment", {
    id: model.id({ prefix: "asg" }).primaryKey(),
    tenant_id: model.text().index(),
    version: model.number().default(1),
    plan_id: model.text().nullable(),
    objective_id: model.text().nullable(),
    title: model.text(),
    detail: model.text().nullable(),
    executor: model.enum(["person", "assistant", "scheduled"]).default("person"),
    /** user id, AI connection id, or a role name ("owner", "manager") for team tasks. */
    assignee_type: model.enum(["person", "assistant", "role", "unassigned"]).default("unassigned"),
    assignee_id: model.text().nullable(),
    priority: model.enum(["low", "normal", "high", "urgent"]).default("normal"),
    status: model.enum(["todo", "in_progress", "blocked", "done", "cancelled"]).default("todo"),
    progress: model.number().default(0),
    blocker: model.text().nullable(),
    /** Ids of assignments that must be done first. */
    depends_on: model.json().nullable(),
    due_at: model.dateTime().nullable(),
    completed_at: model.dateTime().nullable(),
    result_note: model.text().nullable(),
    /** Links to execution records: [{ type: "approval" | "capability" | "website_draft" | ..., id?, note? }]. */
    refs: model.json().nullable(),
    source_type: model.enum(["person", "assistant", "system"]),
    source_actor_id: model.text(),
    source_label: model.text().nullable(),
    source_channel: model.text(),
    redactions: model.json().nullable(),
    /* Living Office (docs/living-office-contracts.md), additive. Null on rows written before it. */
    /** Specialist key from the Core catalog (lib/foulad/office.ts SPECIALISTS). */
    specialist: model.text().nullable(),
    /** What kind of work: general, report, fulfilment, briefing, review (drives the office animation). */
    kind: model.text().nullable(),
    /** Detailed lifecycle reported to the Living Office; `status` stays the compatible summary (see office.ts). */
    lifecycle: model.enum(["queued", "started", "in_progress", "waiting_approval", "blocked", "failed", "completed", "cancelled"]).nullable(),
    /** Who runs it: person, external_assistant (merchant's own, via MCP), sedra_ai (native), workflow (Core job). */
    execution_mode: model.text().nullable(),
    /** Other specialist keys working on it (meeting). */
    collaborators: model.json().nullable(),
    /** Recurring or one-off schedule: { at?: ISO time, rrule?: RFC 5545 subset, timezone: IANA }. */
    schedule: model.json().nullable(),
    /** Next time the schedule creates an occurrence (database time). */
    next_run_at: model.dateTime().nullable(),
    /** For an occurrence: the recurring assignment it came from. */
    recurrence_of: model.text().nullable(),
    /** Last report or heartbeat from the executor (database time); the heartbeat timeout is measured from it. */
    last_report_at: model.dateTime().nullable(),
    /** When the executor reported `started` (database time); long_running is measured from it. */
    started_at: model.dateTime().nullable(),
    /** Expected duration in seconds, reported by the executor with `started`; without it there is no long_running. */
    expected_duration_s: model.number().nullable(),
    /** Worker lease for Sedra AI and workflow executions: who holds it and until when (renewed by heartbeats). */
    lease_owner: model.text().nullable(),
    lease_expires_at: model.dateTime().nullable(),
    /** Execution condition Core last recorded (stalled, disconnected, long_running), once per episode; cleared by the next report. */
    condition: model.text().nullable(),
    condition_at: model.dateTime().nullable(),
    /** Times a person retried it after failed / disconnected (never automatic). */
    retry_count: model.number().default(0),
  })
  .indexes([{ on: ["tenant_id", "status"] }, { on: ["plan_id"] }, { on: ["next_run_at"] }, { on: ["lifecycle", "last_report_at"] }])
