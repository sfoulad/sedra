import { z } from "zod"
import { appRoute } from "../../../_route"
import { TENANT_MODULE } from "../../../../../../modules/tenant"
import { FouladError } from "../../../../../../lib/foulad/errors"
import { TenantScope } from "../../../../../../lib/foulad/scope"
import { syncMarketplaceModule } from "../../../../../../lib/foulad/business-modules"
import { DEVICE_MODULE } from "../../../../../../modules/device"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { WEBSITE_MODULE } from "../../../../../../modules/website"
import { isDevelopmentHost, invalidateDomainStatuses } from "../../../../../../lib/foulad/domains"
import { audit } from "../../../../../../lib/foulad/admin-audit"
import { businessRoles, isSedraMarketplace } from "../../../../../../lib/foulad/architecture"
import { isTestBusiness } from "../../../../../../lib/foulad/test-business"
import { assertNoRealParticipations } from "../../../../../../lib/foulad/participation"
import { checkoutPolicySummary } from "../../../../../../lib/foulad/checkout-policy"
import { writeTenantSettingKeys } from "../../../../../../lib/foulad/tenant-settings"

/** GET /sedra/app/admin/tenants/:id — store directory detail: configuration, team, channels, domains, devices, credentials, counts. */
export const GET = appRoute({ superAdmin: true }, async (req) => {
  const s = req.scope as any
  const svc = s.resolve(TENANT_MODULE)
  const [t] = await svc.listTenants(String(req.params.id).startsWith("ten_") ? { id: req.params.id } : { handle: req.params.id }, { take: 1 })
  if (!t) throw new FouladError("not_found", "Business not found")
  const [members, clients, devices, scIds] = await Promise.all([
    svc.listTenantMembers({ tenant_id: t.id }, { take: 1000 }),
    svc.listTenantMembers({ tenant_id: t.id, actor_type: "api_client" }, { take: 1000 }),
    s.resolve(DEVICE_MODULE).listDevices({ tenant_id: t.id }, { take: 1000 }),
    TenantScope.salesChannelIds(s, t.id),
  ])
  const [site] = await s.resolve(WEBSITE_MODULE).listWebsites({ tenant_id: t.id }, { take: 1 })
  const { data: channels } = await s.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "sales_channel", fields: ["id", "name", "is_disabled"], filters: { id: scIds } })
  const counts = async (table: string) => Number((await s.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`select count(*)::int as n from ${table} where foulad_tenant_id = ? and deleted_at is null`, [t.id])).rows[0].n)
  return {
    tenant: {
      id: t.id, handle: t.handle, name: t.name, status: t.status, mode: t.mode, default_locale: t.default_locale, supported_locales: t.supported_locales,
      currency_code: t.default_currency_code, timezone: t.timezone, domains: t.domains?.hosts ?? [], settings: { accepting_vendors: t.settings?.accepting_vendors ?? null, payment_providers: t.settings?.payment_providers ?? [] },
      created_at: t.created_at,
      industry: t.industry ?? null, name_ar: t.settings?.name_ar ?? null, demo_data: t.settings?.demo_data !== false, is_test_business: isTestBusiness(t), logo_url: logoOf(site), roles: await businessRoles(s, t),
    },
    team: { people: members.filter((m: any) => m.actor_type === "user").map((m: any) => ({ user_id: m.actor_id, role: m.role, vendor_id: m.vendor_id })), ai_and_integrations: clients.length },
    sales_channels: channels.map((c: any) => ({ id: c.id, name: c.name, disabled: c.is_disabled })),
    devices: devices.map((d: any) => ({ id: d.id, code: d.code, status: d.status, last_seen_at: d.last_seen_at })),
    counts: { products: await counts("foulad_tenant_foulad_tenant_product_product"), customers: await counts("foulad_tenant_foulad_tenant_customer_customer") },
    // Additive: checkout authentication policy, with the persistent warning when sign-in is required but no eligible
    // method is operational (checkout refused; ADR 0016 decision 4).
    checkout_policy: checkoutPolicySummary(t),
  }
})

const logoOf = (site: any) => site?.published?.branding?.logo_url ?? site?.draft?.branding?.logo_url ?? null

/**
 * POST /sedra/app/admin/tenants/:id { mode?, status?, accepting_vendors?, remove_development_hosts? } (super admin).
 * mode switches marketplace OPERATOR mode (hosting vendors); it is not how a business joins a marketplace (see participations).
 * name, name_ar, logo_text {en, ar}, demo_data change the display identity only (handle and ids never change); audited.
 * remove_development_hosts drops legacy hostname hints that cannot exist publicly (e.g. *.demo.foulad-os); audited.
 */
export const POST = appRoute(
  { superAdmin: true, body: z.object({ mode: z.enum(["single", "marketplace"]).optional(), status: z.enum(["active", "suspended"]).optional(), accepting_vendors: z.boolean().optional(), remove_development_hosts: z.boolean().optional(), sedra_marketplace: z.boolean().optional(),
    name: z.string().trim().min(1).max(120).optional(), name_ar: z.string().trim().min(1).max(120).nullable().optional(),
    logo_text: z.object({ en: z.string().trim().min(1).max(60), ar: z.string().trim().min(1).max(60) }).strict().optional(),
    demo_data: z.boolean().optional(), test_business: z.boolean().optional() }) },
  async (req, b, ctx) => {
    const svc = (req.scope as any).resolve(TENANT_MODULE)
    const [t] = await svc.listTenants(String(req.params.id).startsWith("ten_") ? { id: req.params.id } : { handle: req.params.id }, { take: 1 })
    if (!t) throw new FouladError("not_found", "Business not found")
    if (b.test_business && (b.sedra_marketplace ?? isSedraMarketplace(t))) throw new FouladError("invalid_input", "The Sedra Marketplace cannot be a test business")
    if (b.test_business && !isTestBusiness(t)) await assertNoRealParticipations(req.scope, t.id)
    if (b.test_business === false && /^qa-/.test(t.handle)) throw new FouladError("invalid_input", "Businesses with a qa- handle are always test businesses")
    if (b.sedra_marketplace && (b.mode ?? t.mode) !== "marketplace") throw new FouladError("invalid_input", "Only a marketplace can be the Sedra Marketplace")
    // Only the keys this request changes are written (never a stale copy of other keys such as vat).
    const settingKeys = { ...(b.accepting_vendors !== undefined ? { accepting_vendors: b.accepting_vendors } : {}), ...(b.sedra_marketplace !== undefined ? { sedra_marketplace: b.sedra_marketplace } : {}), ...(b.name_ar !== undefined ? { name_ar: b.name_ar } : {}), ...(b.demo_data !== undefined ? { demo_data: b.demo_data } : {}), ...(b.test_business !== undefined ? { test_business: b.test_business } : {}) }
    const settingsChanged = b.accepting_vendors !== undefined || b.sedra_marketplace !== undefined || b.name_ar !== undefined || b.demo_data !== undefined || b.test_business !== undefined
    const hosts: string[] = t.domains?.hosts ?? []
    const removed = b.remove_development_hosts ? hosts.filter((h) => isDevelopmentHost(String(h).toLowerCase())) : []
    if (settingsChanged) await writeTenantSettingKeys(req.scope, t.id, settingKeys)
    const u = await svc.updateTenants({
      id: t.id, ...(removed.length ? { domains: { ...(t.domains ?? {}), hosts: hosts.filter((h) => !removed.includes(h)) } } : {}), ...(b.mode ? { mode: b.mode } : {}), ...(b.status ? { status: b.status } : {}),
      ...(b.name ? { name: b.name } : {}),
      ...(b.logo_text ? { theme: { ...(t.theme ?? {}), logo_text: b.logo_text } } : {}),
    })
    if (b.mode) await syncMarketplaceModule(req.scope, u.id, b.mode)
    if (b.name || b.name_ar !== undefined || b.logo_text || b.demo_data !== undefined) await audit(req.scope, ctx!.actor, t.id, "admin.tenants.identity", "sensitive", { name: b.name, name_ar: b.name_ar, logo_text: b.logo_text, demo_data: b.demo_data }, { previous_name: t.name, handle: t.handle })
    if (b.test_business !== undefined) await audit(req.scope, ctx!.actor, t.id, "admin.tenants.test_business", "sensitive", { test_business: b.test_business }, { tenant_id: t.id, handle: t.handle })
    if (b.sedra_marketplace !== undefined) await audit(req.scope, ctx!.actor, t.id, "admin.tenants.sedra_marketplace", "sensitive", { sedra_marketplace: b.sedra_marketplace }, { tenant_id: t.id })
    if (removed.length) { invalidateDomainStatuses(); await audit(req.scope, ctx!.actor, t.id, "admin.tenants.remove_development_hosts", "write", { hosts: removed }, { remaining: u.domains?.hosts ?? [] }) }
    return { tenant: { id: u.id, handle: u.handle, name: u.name, mode: u.mode, status: u.status, accepting_vendors: u.settings?.accepting_vendors ?? null, sedra_marketplace: u.settings?.sedra_marketplace ?? null, name_ar: u.settings?.name_ar ?? null, demo_data: u.settings?.demo_data !== false, is_test_business: isTestBusiness(u), domains: u.domains?.hosts ?? [] }, removed_hosts: removed }
  }
)
