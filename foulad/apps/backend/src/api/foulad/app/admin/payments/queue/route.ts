import { appRoute } from "../../../_route"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../../../../../../modules/tenant"

/**
 * GET /sedra/app/admin/payments/queue — platform-wide live payment approval queue (platform admins): verified LIVE merchant payment
 * accounts that are not yet enabled, oldest first, with the business. Approval itself stays with
 * POST /admin/payments/accounts/:id/enable (allowlist, amount cap, reason, audit). No credentials are ever returned.
 */
export const GET = appRoute({ superAdmin: true }, async (req) => {
  const pg = req.scope.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  const rows = (await pg.raw(
    `select id, tenant_id, provider, mode, status, updated_at from foulad_merchant_payment_account where deleted_at is null and mode = 'live' and status = 'verified' order by updated_at asc limit 200`)).rows
  const ids = [...new Set(rows.map((r: any) => r.tenant_id))] as string[]
  const tenants = ids.length ? await (req.scope as any).resolve(TENANT_MODULE).listTenants({ id: ids }, { take: ids.length }) : []
  const byId = new Map(tenants.map((t: any) => [t.id, t]))
  return { count: rows.length, accounts: rows.map((r: any) => { const t: any = byId.get(r.tenant_id); return { id: r.id, tenant_id: r.tenant_id, business: t ? { handle: t.handle, name: t.name } : null, provider: r.provider, mode: r.mode, status: r.status, verified_at: r.updated_at } }) }
})
