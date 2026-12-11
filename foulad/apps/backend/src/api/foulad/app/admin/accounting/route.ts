import { z } from "zod"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { appRoute } from "../../_route"
import { TENANT_MODULE } from "../../../../../modules/tenant"
import { getPolicy } from "../../../../../lib/foulad/onboarding/policy"
import { erpAutoProvisionEnabled, erpSyncEnabled } from "../../../../../lib/foulad/erp/outbox"

const HQ_STATE: Record<string, string> = { requested: "waiting", provisioning: "setting_up", ready: "ready", failed: "failed", suspended: "suspended" }

/**
 * GET /sedra/app/admin/accounting — accounting provisioning for HQ (platform admins): the platform switches and the
 * businesses by setup state with the last error reason (codes only). Query: state=waiting|setting_up|ready|failed|suspended,
 * limit (1-200, default 100), cursor (offset from next_cursor). Contract: docs/contracts/accounting-setup.md.
 */
const Query = z.object({ state: z.enum(["waiting", "setting_up", "ready", "failed", "suspended"]).optional(), limit: z.coerce.number().int().min(1).max(200).default(100), cursor: z.coerce.number().int().min(0).default(0) })
export const GET = appRoute({ superAdmin: true }, async (req) => {
  const q = Query.parse(req.query)
  const pg = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const stored = q.state ? Object.entries(HQ_STATE).find(([, v]) => v === q.state)![0] : null
  const counts = (await pg.raw(`select state, count(*)::int n from foulad_erp_business where deleted_at is null group by state`)).rows
  const rows = (await pg.raw(
    `select tenant_id, state, state_changed_at, requested_at, provision_attempts, provision_next_at, last_error_reason, erp_step from foulad_erp_business where deleted_at is null ${stored ? "and state = ?" : ""} order by state_changed_at desc limit ? offset ?`,
    stored ? [stored, q.limit + 1, q.cursor] : [q.limit + 1, q.cursor])).rows
  const page = rows.slice(0, q.limit)
  const tenants = page.length ? await (req.scope as any).resolve(TENANT_MODULE).listTenants({ id: page.map((r: any) => r.tenant_id) }, { take: page.length }) : []
  const byId = new Map(tenants.map((t: any) => [t.id, t]))
  const policy = await getPolicy(req.scope)
  return {
    platform: { sync_enabled: erpSyncEnabled(), real_merchant_activation: erpAutoProvisionEnabled(), provisioning_paused: policy.accounting_provisioning_paused },
    counts: Object.fromEntries(counts.map((c: any) => [HQ_STATE[c.state] ?? c.state, c.n])),
    businesses: page.map((r: any) => { const t: any = byId.get(r.tenant_id); return {
      tenant_id: r.tenant_id, handle: t?.handle ?? null, name: t?.name ?? null, state: HQ_STATE[r.state] ?? r.state, state_changed_at: r.state_changed_at, requested_at: r.requested_at,
      attempts: r.provision_attempts, next_attempt_at: r.provision_next_at, last_error_reason: r.last_error_reason ?? null, step: r.erp_step ?? null } }),
    next_cursor: rows.length > q.limit ? q.cursor + q.limit : null,
  }
})
