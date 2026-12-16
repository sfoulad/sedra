import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { appRoute } from "../../../_route"
import { includeTestParam, testTenantFlagSql } from "../../../../../../lib/foulad/production-metrics"
import { MARKETPLACE_MODULE } from "../../../../../../modules/marketplace"
import { TENANT_MODULE } from "../../../../../../modules/tenant"
import { isSedraMarketplace, sedraMarketplace } from "../../../../../../lib/foulad/architecture"
import { FouladError } from "../../../../../../lib/foulad/errors"

/**
 * GET /sedra/app/admin/marketplace/participations — every marketplace participation on the platform (super admin).
 * Query: status, marketplace (handle or id), merchant (handle or id), limit (1-100), cursor, include_test=1.
 * Production by default: participations where the marketplace or the merchant is a test business (authoritative flag
 * settings.test_business) are left out unless include_test=1; rows carry is_test, excluded_test_participations counts them.
 * Decide with POST /sedra/app/businesses/{marketplace}/marketplace/operator/participants/{id}/decide (platform admins pass);
 * apply on a business's behalf with POST /sedra/app/businesses/{merchant}/marketplace/participations.
 */
export const GET = appRoute({ superAdmin: true }, async (req) => {
  const q = req.query as Record<string, string | undefined>
  const s = req.scope as any
  const ten = s.resolve(TENANT_MODULE)
  const limit = Math.min(Math.max(Number(q.limit ?? 50) || 50, 1), 100)
  const offset = q.cursor ? Number(Buffer.from(String(q.cursor), "base64url").toString()) : 0
  if (!Number.isInteger(offset) || offset < 0) throw new FouladError("invalid_input", "Invalid cursor")
  const ref = async (v?: string) => (v ? (await ten.listTenants(v.startsWith("ten_") ? { id: v } : { handle: v }, { take: 1 }))[0]?.id ?? "none" : undefined)
  const filters: any = {}
  if (q.status) filters.status = q.status
  const m = await ref(q.marketplace), b = await ref(q.merchant)
  if (m) filters.marketplace_tenant_id = m
  if (b) filters.merchant_tenant_id = b
  const includeTest = includeTestParam(q.include_test)
  const testIds = (await s.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`select t.id from foulad_tenant t where ${testTenantFlagSql("t")}`)).rows.map((r: any) => r.id as string)
  const testSet = new Set(testIds)
  const mkt = s.resolve(MARKETPLACE_MODULE)
  const prodFilters = includeTest || !testIds.length ? filters : { $and: [filters, { marketplace_tenant_id: { $nin: testIds } }, { merchant_tenant_id: { $nin: testIds } }] }
  const [rows, count] = await mkt.listAndCountMarketplaceParticipations(prodFilters, { take: limit, skip: offset, order: { created_at: "DESC" } })
  const excluded = includeTest || !testIds.length ? 0 : (await mkt.listAndCountMarketplaceParticipations(filters, { take: 1 }))[1] - count
  const ids = [...new Set(rows.flatMap((r: any) => [r.marketplace_tenant_id, r.merchant_tenant_id]))]
  const tenants = ids.length ? await ten.listTenants({ id: ids }, { take: ids.length }) : []
  const t = new Map(tenants.map((x: any) => [x.id, x]))
  const brief = (x: any) => (x ? { tenant_id: x.id, handle: x.handle, name: x.name } : null)
  const sedra = await sedraMarketplace(s)
  return {
    sedra_marketplace: sedra ? { tenant_id: sedra.id, handle: sedra.handle, name: sedra.name } : null,
    participations: rows.map((r: any) => ({
      id: r.id, status: r.status, commission_rate: r.commission_rate, vendor_id: r.vendor_id, note: r.note,
      requested_by: r.requested_by, decided_by: r.decided_by, decided_at: r.decided_at, created_at: r.created_at,
      marketplace: { ...brief(t.get(r.marketplace_tenant_id)), is_sedra_marketplace: isSedraMarketplace(t.get(r.marketplace_tenant_id)) },
      merchant: brief(t.get(r.merchant_tenant_id)),
      is_test: testSet.has(r.marketplace_tenant_id) || testSet.has(r.merchant_tenant_id),
      decide_path: `/sedra/app/businesses/${(t.get(r.marketplace_tenant_id) as any)?.handle}/marketplace/operator/participants/${r.id}/decide`,
    })),
    count,
    excluded_test_participations: excluded,
    next_cursor: offset + rows.length < count ? Buffer.from(String(offset + rows.length)).toString("base64url") : null,
  }
})
