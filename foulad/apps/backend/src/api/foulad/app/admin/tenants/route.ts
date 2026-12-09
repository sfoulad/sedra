import { z } from "zod"
import { includeTestParam } from "../../../../../lib/foulad/production-metrics"
import { appRoute } from "../../_route"
import { provisionTenant } from "../../../../../lib/foulad/provision"
import { FouladError } from "../../../../../lib/foulad/errors"
import { syncMarketplaceModule } from "../../../../../lib/foulad/business-modules"
import { sortOf } from "../../../../../lib/foulad/paging"
import { TENANT_MODULE } from "../../../../../modules/tenant"
import { WEBSITE_MODULE } from "../../../../../modules/website"
import { isTestBusiness, testBusinessSql } from "../../../../../lib/foulad/test-business"
import { isPermanentQaBusiness } from "../../../../../lib/foulad/qa-scope"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"

/** POST /foulad/app/admin/tenants — create a business (own store) or a marketplace (super admin). */
export const POST = appRoute(
  { superAdmin: true, body: z.object({ handle: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(40), name: z.string().min(1).max(120), mode: z.enum(["single", "marketplace"]).default("single"), default_locale: z.enum(["en", "ar"]).default("en"), test_business: z.boolean().optional() }) },
  async (req, b) => {
    const r = await provisionTenant(req.scope, { handle: b.handle, name: b.name, default_locale: b.default_locale })
    if (!r.created) throw new FouladError("conflict", "Handle already exists")
    const settings = { ...(r.tenant.settings ?? {}), ...(b.mode === "marketplace" ? { accepting_vendors: true } : {}), ...(b.test_business ? { test_business: true, qa_created: true } : {}) }
    const t = b.mode === "marketplace" || b.test_business ? await (req.scope as any).resolve(TENANT_MODULE).updateTenants({ id: r.tenant.id, ...(b.mode === "marketplace" ? { mode: "marketplace" } : {}), settings }) : r.tenant
    if (b.mode === "marketplace") await syncMarketplaceModule(req.scope, t.id, "marketplace")
    return { tenant: { id: t.id, handle: t.handle, name: t.name, mode: t.mode, is_test_business: isTestBusiness(t) }, publishable_key: (r as any).publishable_key }
  }
)

/**
 * GET /sedra/app/admin/tenants — paginated business directory (super admin).
 * Query: q (name or handle contains), status, mode=single|marketplace, limit (1-100, default 50), cursor (from next_cursor),
 * sort=name|created_at|handle (prefix - for descending; default name), test=exclude|only|all (internal test businesses;
 * default: exclude — production first; include_test=1 is the same as test=all). A search (non-empty q) with neither test
 * nor include_test defaults to test=all, so a business can always be found by its name or handle (e.g. to reactivate a
 * QA business from an app that sends no test parameter); an explicit test=exclude|only still wins. The plain list
 * (no q, test or include_test) is production plus the designated permanent QA businesses (qa-scope.ts), labelled.
 * Use tenants.list / tenant.config.get capabilities for details.
 */
export const GET = appRoute({ superAdmin: true }, async (req) => {
  const qy = req.query as Record<string, string | undefined>
  const limit = Math.min(Math.max(Number(qy.limit ?? 50) || 50, 1), 100)
  const offset = qy.cursor ? Number(Buffer.from(String(qy.cursor), "base64url").toString()) : 0
  if (!Number.isInteger(offset) || offset < 0) throw new FouladError("invalid_input", "Invalid cursor")
  const filters: Record<string, any> = {}
  if (qy.status) filters.status = String(qy.status).slice(0, 20)
  if (qy.mode === "single" || qy.mode === "marketplace") filters.mode = qy.mode
  if (qy.q) {
    const like = `%${String(qy.q).slice(0, 60).replace(/[%_]/g, "")}%`
    filters.$or = [{ name: { $ilike: like } }, { handle: { $ilike: like } }]
  }
  // Production by default (owner decision 2026-11-30): test businesses are listed only with test=all|only or include_test=1.
  const searching = String(qy.q ?? "").trim().length > 0 && qy.test === undefined && qy.include_test === undefined
  const test = qy.test === "only" || qy.test === "all" ? qy.test : includeTestParam(qy.include_test) || searching ? "all" : "exclude"
  // The plain list (no test, include_test or q) also carries the designated permanent QA businesses, labelled
  // is_test_business: iOS Build 12 loads this list once and searches it on the device, so without them a platform
  // admin cannot find or reactivate qa-sedra-app-1. Other test businesses stay out; an explicit test=exclude (or
  // include_test=0) still excludes every test business. Statistics are computed elsewhere and are unaffected.
  const implicitDefault = qy.test === undefined && qy.include_test === undefined && !searching
  if (test === "exclude" || test === "only") {
    const { rows } = await (req.scope as any).resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`select id, handle, settings from foulad_tenant t where t.deleted_at is null and ${testBusinessSql("t")}`)
    const ids = test === "exclude" && implicitDefault ? rows.filter((r: any) => !isPermanentQaBusiness(r)) : rows
    filters.id = test === "only" ? ids.map((r: any) => r.id) : { $nin: ids.map((r: any) => r.id) }
  }
  const [rows, count] = await (req.scope as any).resolve(TENANT_MODULE).listAndCountTenants(filters, { take: limit, skip: offset, order: sortOf(qy, ["name", "created_at", "handle"], "name") })
  const sites = rows.length ? await (req.scope as any).resolve(WEBSITE_MODULE).listWebsites({ tenant_id: rows.map((t: any) => t.id) }, { take: rows.length }) : []
  const logo = new Map(sites.map((x: any) => [x.tenant_id, x.published?.branding?.logo_url ?? x.draft?.branding?.logo_url ?? null]))
  return {
    tenants: rows.map((t: any) => ({
      id: t.id, handle: t.handle, name: t.name, status: t.status, mode: t.mode,
      default_locale: t.default_locale, currency_code: t.default_currency_code, domains: t.domains?.hosts ?? [],
      accepting_vendors: t.mode === "marketplace" ? t.settings?.accepting_vendors !== false : null, created_at: t.created_at,
      industry: t.industry ?? null, logo_url: logo.get(t.id) ?? null, marketplace_operator: t.mode === "marketplace", is_test_business: isTestBusiness(t), demo_data: t.settings?.demo_data !== false,
    })),
    count,
    next_cursor: offset + rows.length < count ? Buffer.from(String(offset + rows.length)).toString("base64url") : null,
  }
})
