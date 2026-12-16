import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { erpBusinessOf } from "./business"
import { erpSetupStatus, type SetupState } from "./setup"

/**
 * The inbox item for the owners and managers of a business when accounting setup needs the merchant (accounting.setup_status
 * state `waiting_for_details`, or `failed`). Exactly one item per state transition:
 *
 *  - the state the last item was written for is remembered on the ledger row (setup_notice_state, setup_notice_ref); a pass that
 *    sees the same state does nothing, so provisioning passes never repeat it;
 *  - the transition is claimed with one conditional UPDATE, so two workers never both write it;
 *  - when the state moves on (details saved, retry requested, ready, not eligible) the item's required action is resolved
 *    (notification-meta resolveNotificationActions) and the remembered state cleared. A new item is written only for a new
 *    transition into waiting_for_details or failed;
 *  - nothing is ever written while the state is setting_up, ready, suspended or not_eligible.
 *
 * Notification type `accounting_setup`, sent by the finance specialist (Zain), target { kind: "accounting_setup", id: tenant }.
 * Contract: docs/contracts/accounting-setup.md. Best effort: never throws.
 */
export const ACCOUNTING_SETUP_NOTICE = "accounting_setup"
const NOTIFY: ReadonlySet<SetupState> = new Set(["waiting_for_details", "failed"])

export async function syncSetupNotice(c: any, tenantId: string, env: NodeJS.ProcessEnv = process.env, now: Date = new Date()): Promise<"notified" | "cleared" | "unchanged"> {
  try {
    const row = await erpBusinessOf(c, tenantId)
    if (!row) return "unchanged"
    const status = await erpSetupStatus(c, tenantId, env)
    const wanted = NOTIFY.has(status.state) ? status.state : null
    const prev: string | null = row.setup_notice_state ?? null
    if (wanted === prev) return "unchanged"
    const noticeRef = wanted ? `${wanted}:${now.getTime()}` : null
    const actionRef = wanted ? `${ACCOUNTING_SETUP_NOTICE}:${tenantId}:${noticeRef}` : null
    // Claim the transition: only the worker that still sees the state it read wins.
    const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
      `update foulad_erp_business set setup_notice_state = ?, setup_notice_ref = ?, updated_at = now()
        where id = ? and tenant_id = ? and deleted_at is null and setup_notice_state is not distinct from ? returning id`,
      [wanted, actionRef, row.id, tenantId, prev])
    if (!rows?.length) return "unchanged"
    const { resolveNotificationActions } = require("../notification-meta")
    if (row.setup_notice_ref) await resolveNotificationActions(c, [row.setup_notice_ref])
    if (!wanted) return "cleared"
    const { notifyUsers, recipientsFor } = require("../push")
    const labels = status.missing.map((m) => m.label.en)
    const failed = wanted === "failed"
    await notifyUsers(c, await recipientsFor(c, tenantId), {
      title: status.title.en,
      body: failed ? status.message.en : `${status.message.en} Missing: ${labels.join(", ")}.`,
      severity: failed ? "critical" : "warning",
      data: {
        type: ACCOUNTING_SETUP_NOTICE, tenant_id: tenantId, state: wanted, notice_ref: noticeRef, specialist: "finance",
        missing: status.missing.map((m) => m.field),
        localized: { title: status.title, message: status.message },
      },
    })
    return "notified"
  } catch {
    try { c.resolve?.("logger")?.warn?.("[erp] accounting setup notice failed") } catch { /* never fails the caller */ }
    return "unchanged"
  }
}

