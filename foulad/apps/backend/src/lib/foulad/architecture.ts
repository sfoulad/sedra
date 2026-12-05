import { MARKETPLACE_MODULE } from "../../modules/marketplace"
import { TENANT_MODULE } from "../../modules/tenant"
import { moduleStates } from "./business-modules"
import { isTestBusiness } from "./test-business"

/**
 * Business roles and selling channels: the authoritative answer to "how does this business sell?".
 * See docs/architecture/business-model.md. Three distinct roles, each derived from existing records:
 *  - independent merchant: sells its own products/services through its own storefront (modules active),
 *  - marketplace participant: also lists selected items in someone else's marketplace (approved participation),
 *  - marketplace operator: hosts other sellers (tenant.mode = "marketplace" + marketplace module).
 * A business can hold several roles at once. Joining a marketplace never changes tenant.mode.
 */
type C = any

/** The platform's own marketplace: tenant.settings.sedra_marketplace = true, else SEDRA_MARKETPLACE_HANDLE. */
export const SEDRA_MARKETPLACE_HANDLE = process.env.SEDRA_MARKETPLACE_HANDLE || "foulad-market"
export const isSedraMarketplace = (t: any) => !!t && t.mode === "marketplace" && (t.settings?.sedra_marketplace === true || (t.settings?.sedra_marketplace !== false && t.handle === SEDRA_MARKETPLACE_HANDLE))

export async function sedraMarketplace(c: C) {
  const rows = await c.resolve(TENANT_MODULE).listTenants({ mode: "marketplace", status: "active" }, { take: 200 })
  return rows.find((t: any) => t.settings?.sedra_marketplace === true) ?? rows.find(isSedraMarketplace) ?? null
}

export type ApprovalStatus = "none" | "pending" | "approved" | "rejected" | "suspended" | "withdrawn"
export type Channel = {
  id: string; name: string; name_ar: string; kind: "own_storefront" | "marketplace_participation" | "marketplace_operator" | "vending" | "pos" | "integration"
  status: "available" | "preview" | "planned"; active: boolean; approval_status: ApprovalStatus | null
  /** Built but not production-proven: shown as Beta (owner directive 2026-12-05). */
  beta?: boolean
  description: string; marketplace?: { tenant_id: string; handle: string; name: string; is_sedra_marketplace: boolean } | null
  participation_id?: string | null; commission_rate?: number | null
  actions: Array<{ id: string; method: "POST" | "GET"; path: string; label: string; min_role: string }>
}

async function participationsOf(c: C, tenantId: string) {
  const rows = await c.resolve(MARKETPLACE_MODULE).listMarketplaceParticipations({ merchant_tenant_id: tenantId }, { take: 100, order: { created_at: "DESC" } })
  const mkts = rows.length ? await c.resolve(TENANT_MODULE).listTenants({ id: rows.map((r: any) => r.marketplace_tenant_id) }, { take: 100 }) : []
  const byId = new Map(mkts.map((m: any) => [m.id, m]))
  return rows.map((p: any) => ({ p, m: byId.get(p.marketplace_tenant_id) as any })).filter((x: any) => x.m)
}

/** Every selling channel for a business, with honest status and the endpoints that change it. */
export async function channelsFor(c: C, tenant: any, modules: Array<{ id: string; active: boolean }>): Promise<Channel[]> {
  const active = new Set(modules.filter((m) => m.active).map((m) => m.id))
  const T = `/sedra/app/businesses/${tenant.handle}`
  const sells = active.has("commerce.physical") || active.has("reservations")
  const parts = await participationsOf(c, tenant.id)
  const sedra = await sedraMarketplace(c)
  const mine = sedra && sedra.id !== tenant.id ? parts.find((x: any) => x.m.id === sedra.id) : null
  const mktChannel = (x: any, id: string): Channel => ({
    id, name: x?.m ? (isSedraMarketplace(x.m) ? "Sedra Marketplace" : x.m.name) : "Sedra Marketplace", name_ar: x?.m && !isSedraMarketplace(x.m) ? (x.m.name_ar ?? x.m.name) : "سوق سيدرا",
    kind: "marketplace_participation", status: "available", active: x?.p?.status === "approved", approval_status: (x?.p?.status ?? "none") as ApprovalStatus,
    description: "List selected products and services in a marketplace while keeping your own website, catalog, stock and customers.",
    marketplace: x?.m ? { tenant_id: x.m.id, handle: x.m.handle, name: x.m.name, is_sedra_marketplace: isSedraMarketplace(x.m) } : sedra ? { tenant_id: sedra.id, handle: sedra.handle, name: sedra.name, is_sedra_marketplace: true } : null,
    participation_id: x?.p?.id ?? null, commission_rate: x?.p?.commission_rate ?? null,
    actions: !x?.p || ["rejected", "withdrawn"].includes(x.p.status)
      ? (x?.m ?? sedra) && (x?.m ?? sedra).id !== tenant.id ? [{ id: "apply", method: "POST", path: `${T}/marketplace/participations`, label: "Apply to join", min_role: "owner" }] : []
      : [
          ...(x.p.status === "approved" ? [{ id: "list_items", method: "POST" as const, path: `${T}/marketplace/listings`, label: "Publish products or services", min_role: "manager" }] : []),
          ...(["pending", "approved", "suspended"].includes(x.p.status) ? [{ id: "withdraw", method: "POST" as const, path: `${T}/marketplace/participations/${x.p.id}/withdraw`, label: "Leave marketplace", min_role: "owner" }] : []),
        ],
  })
  // An operator's "marketplace" channel is its own marketplace storefront (the hosted vendors sell there).
  const operator = tenant.mode === "marketplace" && active.has("marketplace")
  const ownMarketplace: Channel = {
    id: "marketplace", name: isSedraMarketplace(tenant) ? "Sedra Marketplace" : `${tenant.name} marketplace`, name_ar: isSedraMarketplace(tenant) ? "سوق سيدرا" : "السوق",
    kind: "marketplace_operator", status: "available", active: operator, approval_status: null,
    description: "The marketplace this business operates, where hosted vendors and participating businesses sell.",
    marketplace: { tenant_id: tenant.id, handle: tenant.handle, name: tenant.name, is_sedra_marketplace: isSedraMarketplace(tenant) }, participation_id: null, commission_rate: null,
    actions: [{ id: "participants", method: "GET", path: `${T}/marketplace/operator/participants`, label: "Manage participating businesses", min_role: "manager" }],
  }
  const out: Channel[] = [
    { id: "website", name: "Own website", name_ar: "الموقع الخاص", kind: "own_storefront", status: "available", active: sells, approval_status: null,
      description: "Your own Sedra storefront for products and bookings.", actions: [{ id: "edit_website", method: "GET", path: `${T}/website`, label: "Manage website", min_role: "manager" }] },
    tenant.mode === "marketplace" ? ownMarketplace : mktChannel(mine, "marketplace"),
    ...parts.filter((x: any) => !mine || x.p.id !== mine.p.id).filter((x: any) => !isSedraMarketplace(x.m) || x.m.id !== tenant.id).map((x: any) => mktChannel(x, `marketplace:${x.m.handle}`)),
    { id: "vending", name: "Vending machines", name_ar: "آلات البيع", kind: "vending", status: "preview", beta: true, active: active.has("devices.vending"), approval_status: null,
      description: "Sell through vending machines with their own stock location. Simulated only.", actions: [{ id: "module", method: "POST", path: `${T}/modules/devices.vending`, label: "Enable or disable", min_role: "owner" }] },
    { id: "pos", name: "Point of sale", name_ar: "نقاط البيع", kind: "pos", status: "planned", active: false, approval_status: null, description: "In-store point of sale (planned).", actions: [] },
    { id: "external", name: "External integrations (Agent API, MCP)", name_ar: "التكاملات الخارجية", kind: "integration", status: "available", active: active.has("commerce.physical"), approval_status: null,
      description: "Sell or operate through AI agents and API integrations using your catalog.", actions: [] },
  ]
  return out
}

export async function operatorOf(c: C, tenant: any, modules?: Array<{ id: string; active: boolean }>) {
  const enabled = tenant.mode === "marketplace" && (modules ? modules.some((m) => m.id === "marketplace" && m.active) : true)
  if (!enabled) return { enabled: false, accepting_vendors: null, is_sedra_marketplace: false, vendors: 0, participants: { pending: 0, approved: 0 } }
  const svc = c.resolve(MARKETPLACE_MODULE)
  const [, vendors] = await svc.listAndCountVendors({ tenant_id: tenant.id, status: "active" }, { take: 1 })
  const [, pending] = await svc.listAndCountMarketplaceParticipations({ marketplace_tenant_id: tenant.id, status: "pending" }, { take: 1 })
  const [, approved] = await svc.listAndCountMarketplaceParticipations({ marketplace_tenant_id: tenant.id, status: "approved" }, { take: 1 })
  return { enabled: true, accepting_vendors: tenant.settings?.accepting_vendors !== false, is_sedra_marketplace: isSedraMarketplace(tenant), vendors, participants: { pending, approved } }
}

/** Which of the three roles a business holds. */
export async function businessRoles(c: C, tenant: any, modules?: Array<{ id: string; active: boolean }>) {
  const mods = modules ?? (await moduleStates(c, tenant.id)).modules
  const act = new Set(mods.filter((m) => m.active).map((m) => m.id))
  const parts = await participationsOf(c, tenant.id)
  return {
    independent_merchant: act.has("commerce.physical") || act.has("reservations"),
    marketplace_participant: parts.some((x: any) => x.p.status === "approved"),
    marketplace_operator: tenant.mode === "marketplace",
    is_sedra_marketplace: isSedraMarketplace(tenant),
    is_test_business: isTestBusiness(tenant),
    mode: tenant.mode,
    mode_meaning: tenant.mode === "marketplace" ? "Operates a marketplace that hosts other sellers" : "Single business (sells its own items; may still join marketplaces)",
  }
}
