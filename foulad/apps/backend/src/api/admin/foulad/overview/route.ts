import type { AuthenticatedMedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import "../../../../lib/foulad/capabilities"
import { invoke } from "../../../../lib/foulad/pipeline"
import { sendError } from "../../../../lib/foulad/http"
import { TENANT_MODULE } from "../../../../modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../../../modules/agent-governance"
import { DEVICE_MODULE } from "../../../../modules/device"
import { TenantScope } from "../../../../lib/foulad/scope"
import { adminActor } from "../_helpers"

const OVERVIEW_TENANT_CAP = 100

/** GET /admin/foulad/overview — data for the Sedra dashboard page (only tenants the user can see). */
export const GET = async (req: AuthenticatedMedusaRequest, res: MedusaResponse) => {
  try {
    const actor = await adminActor(req)
    const tenantsSvc = (req.scope as any).resolve(TENANT_MODULE)
    const gov = (req.scope as any).resolve(AGENT_GOVERNANCE_MODULE)
    const devices = (req.scope as any).resolve(DEVICE_MODULE)
    const tenants = await tenantsSvc.listTenants(actor.platformAdmin ? {} : { id: Object.keys(actor.memberships) }, { take: OVERVIEW_TENANT_CAP + 1, order: { name: "ASC" } })
    const tenantsTruncated = tenants.length > OVERVIEW_TENANT_CAP
    if (tenantsTruncated) tenants.length = OVERVIEW_TENANT_CAP
    const rows: any[] = []
    for (const t of tenants) {
      const sales = await invoke(req.scope, actor, { capability: "reports.sales_summary", tenant: t.id, input: {} }, { channel: "admin" })
      const inv = await invoke(req.scope, actor, { capability: "reports.inventory", tenant: t.id, input: {} }, { channel: "admin" })
      const [pending] = await gov.listAndCountApprovalRequests({ tenant_id: t.id, status: "pending" }, { take: 1 })
      rows.push({
        id: t.id, handle: t.handle, name: t.name, status: t.status, currency: t.default_currency_code,
        role: actor.platformAdmin ? "platform_admin" : actor.memberships[t.id],
        domains: t.domains?.hosts ?? [], primary_color: t.theme?.colors?.primary ?? null,
        sales_30d: sales.ok ? sales.data : null,
        inventory: inv.ok ? { low_stock: ((inv.data as any).low_stock_variants ?? (inv.data as any).low_stock).length, out_of_stock: (inv.data as any).out_of_stock, units: (inv.data as any).total_units_stocked } : null,
        products: (await TenantScope.productIds(req.scope, t.id)).length,
        customers: (await TenantScope.customerIds(req.scope, t.id)).length,
        pending_approvals: pending.length ? (await gov.listAndCountApprovalRequests({ tenant_id: t.id, status: "pending" }))[1] : 0,
        devices: (await devices.listDevices({ tenant_id: t.id })).map((d: any) => ({ code: d.code, status: d.status, last_seen_at: d.last_seen_at })),
      })
    }
    const clients = actor.platformAdmin ? await tenantsSvc.listApiClients({}, { take: 100 }) : []
    const [recentAudit] = await gov.listAndCountAuditLogs(actor.platformAdmin ? {} : { tenant_id: Object.keys(actor.memberships) }, { take: 15, order: { created_at: "DESC" } })
    res.json({
      viewer: { platform_admin: actor.platformAdmin },
      tenants: rows,
      // More businesses than the page holds: declared, never a silent cut.
      ...(tenantsTruncated ? { tenants_truncated: true, tenants_cap: OVERVIEW_TENANT_CAP } : {}),
      mcp: {
        endpoint: process.env.FOULAD_MCP_URL ?? null,
        clients: clients.map((c: any) => ({ id: c.id, name: c.name, kind: c.kind, status: c.status, last_used_at: c.last_used_at, scopes: c.scopes?.scopes ?? [] })),
      },
      audit: recentAudit.map((a: any) => ({ id: a.id, at: a.created_at, actor: `${a.actor_type}:${a.actor_id}`, tenant_id: a.tenant_id, capability: a.capability, status: a.status, channel: a.channel, error: a.error })),
      jobs: await gov.listJobRuns({}, { take: 20 }),
      health: { memory_mb: Math.round(process.memoryUsage().rss / 1048576), uptime_s: Math.round(process.uptime()), worker_mode: process.env.MEDUSA_WORKER_MODE ?? "shared", redis: !!process.env.REDIS_URL },
    })
  } catch (e) {
    sendError(res, e)
  }
}
