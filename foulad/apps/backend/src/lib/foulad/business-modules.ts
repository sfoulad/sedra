import { BUSINESS_MODULE } from "../../modules/business"
import { TENANT_MODULE } from "../../modules/tenant"
import { FouladError } from "./errors"
import type { Actor } from "./authz"
import { hasRole, vendorScopeIn } from "./authz"
import { actorPermissions } from "./permissions"
import { businessRoles, channelsFor, operatorOf } from "./architecture"

/**
 * Business modules: what a business offers (products, reservations, ...). Separate from:
 *  - industry (descriptive label, never gates anything),
 *  - sales channels (where it sells),
 *  - entitlements (what its plan allows),
 *  - staff roles and platform-administrator permissions.
 * Status is honest: "available" and "preview" modules can be enabled where the plan includes them; "preview" modules
 * are built but not production-proven and are shown with `beta: true` (owner directive 2026-12-05: label unfinished
 * functionality Beta instead of hiding it). "planned" modules are listed for the roadmap and cannot be enabled.
 */
export type ModuleStatus = "available" | "preview" | "planned"
export type ModuleDef = {
  id: string
  name: { en: string; ar: string }
  description: string
  status: ModuleStatus
  requires?: string[]
  /** Capability name prefixes that belong to this module (enforced in the pipeline). */
  capabilities: string[]
  /** App screens this module contributes (the app renders only screens it knows). */
  screens: string[]
  sales_channels: string[]
}
/** Grouping for app menus (additive metadata). */
export const MODULE_CATEGORY: Record<string, string> = {
  "commerce.physical": "selling", marketplace: "selling", "devices.vending": "selling", reservations: "services",
  "commerce.digital": "selling", memberships: "customers", subscriptions: "customers", events: "services", food: "selling", "retail.pos": "selling",
}

export const MODULES: ModuleDef[] = [
  { id: "commerce.physical", name: { en: "Physical products", ar: "منتجات مادية" }, description: "Catalog, variants, inventory, orders, fulfilment, promotions and customers.", status: "available",
    capabilities: ["catalog.", "inventory.", "orders.", "promotions.", "customers.", "reports.inventory"], screens: ["products", "inventory", "orders", "customers", "promotions"], sales_channels: ["website", "marketplace", "external"] },
  { id: "marketplace", name: { en: "Marketplace", ar: "السوق" }, description: "Operate a marketplace that hosts vendors (vendor applications, commission, vendor orders, payout reports).", status: "available", requires: ["commerce.physical"],
    capabilities: ["marketplace."], screens: ["vendors", "vendor_orders", "payouts"], sales_channels: ["marketplace"] },
  { id: "devices.vending", name: { en: "Vending machines", ar: "آلات البيع" }, description: "Machines with their own stock and sales channel; vend, dispense confirmation, telemetry. Simulated only; not tested on hardware.", status: "preview", requires: ["commerce.physical"],
    capabilities: ["devices."], screens: ["devices"], sales_channels: ["vending"] },
  { id: "reservations", name: { en: "Services and reservations", ar: "الخدمات والحجوزات" }, description: "Services, staff schedules, resources, availability engine, appointment booking with holds, deposits, cancellation and rescheduling policies.", status: "available",
    capabilities: ["bookings."], screens: ["services", "calendar", "staff", "resources", "bookings"], sales_channels: ["website", "marketplace"] },
  { id: "commerce.digital", name: { en: "Digital products", ar: "منتجات رقمية" }, description: "Downloadable products and licences.", status: "planned", capabilities: [], screens: [], sales_channels: ["website"] },
  { id: "memberships", name: { en: "Memberships", ar: "العضويات" }, description: "Membership plans and member benefits.", status: "planned", capabilities: [], screens: [], sales_channels: ["website"] },
  { id: "subscriptions", name: { en: "Customer subscriptions", ar: "اشتراكات العملاء" }, description: "Recurring customer orders and billing.", status: "planned", capabilities: [], screens: [], sales_channels: ["website"] },
  { id: "events", name: { en: "Events and classes", ar: "الفعاليات والدورات" }, description: "Scheduled events, classes and group capacity.", status: "planned", capabilities: [], screens: [], sales_channels: ["website", "marketplace"] },
  { id: "food", name: { en: "Food and beverages", ar: "الأطعمة والمشروبات" }, description: "Menus, modifiers, kitchen orders and table service.", status: "planned", capabilities: [], screens: [], sales_channels: ["website", "pos"] },
  { id: "retail.pos", name: { en: "Physical retail and POS", ar: "البيع بالتجزئة ونقاط البيع" }, description: "In-store point of sale.", status: "planned", requires: ["commerce.physical"], capabilities: [], screens: [], sales_channels: ["pos"] },
]

export const INDUSTRIES = [
  "electronics", "fashion", "beauty_salon", "barber", "spa_wellness", "fitness", "personal_training", "consulting", "clinic", "education",
  "restaurant", "cafe", "bookstore", "grocery", "home_garden", "arts_crafts", "general_retail", "services_other",
] as const

/** Suggestions only (onboarding hints). They never enable anything by themselves. */
export const INDUSTRY_SUGGESTIONS: Record<string, string[]> = {
  electronics: ["commerce.physical", "marketplace"], beauty_salon: ["reservations", "commerce.physical"], barber: ["reservations"],
  spa_wellness: ["reservations", "commerce.physical"], personal_training: ["reservations", "memberships"], fitness: ["reservations", "memberships"],
  bookstore: ["commerce.physical", "commerce.digital"], restaurant: ["food", "reservations"], cafe: ["food"], education: ["reservations", "events", "commerce.digital"],
}

export const moduleDef = (id: string) => MODULES.find((m) => m.id === id)

/** The module (if any) that a capability belongs to. Core capabilities return undefined and are never gated. */
export function moduleOfCapability(capability: string) {
  return MODULES.find((m) => m.capabilities.some((p) => (p.endsWith(".") ? capability.startsWith(p) : capability === p)))
}

/* ------------------------------------------------------------------ entitlements */

export type Entitlements = {
  plan: { code: string; version: number; name: string } | null
  modules: Record<string, boolean>
  features: Record<string, boolean>
  limits: Record<string, number | null>
  overrides: Array<{ key: string; value: unknown; reason: string; expires_at: string | null }>
}

/** Built-in safety default when no plan is configured: core commerce only. Real plans live in the database. */
const FALLBACK = { modules: { "commerce.physical": true }, features: {}, limits: {} as Record<string, number | null> }

const setPath = (o: any, key: string, value: unknown) => {
  const [group, ...rest] = key.split(".")
  const k = rest.join(".")
  if (!["modules", "features", "limits"].includes(group) || !k) return
  o[group][k] = value
}

export async function entitlementsOf(container: any, tenantId: string): Promise<Entitlements> {
  const svc = container.resolve(BUSINESS_MODULE)
  // Pinned plan version (plans.ts); lazy require: plans.ts imports this file.
  const plan = await require("./plans").resolvePlan(container, tenantId)
  const base = plan?.entitlements ?? FALLBACK
  const out: Entitlements = {
    plan: plan ? { code: plan.code, version: plan.version, name: plan.name } : null,
    modules: { ...(base.modules ?? {}) },
    features: { ...(base.features ?? {}) },
    limits: { ...(base.limits ?? {}) },
    overrides: [],
  }
  const now = new Date()
  const overrides = await svc.listEntitlementOverrides({ tenant_id: tenantId }, { take: 200, order: { created_at: "ASC" } })
  for (const o of overrides) {
    if (o.expires_at && new Date(o.expires_at) <= now) continue
    setPath(out, o.key, o.value)
    out.overrides.push({ key: o.key, value: o.value, reason: o.reason, expires_at: o.expires_at ? new Date(o.expires_at).toISOString() : null })
  }
  // Features enforced after plans existed: a plan that does not set them keeps them (entitlement-catalog unset_value).
  for (const [k, v] of Object.entries(require("./entitlement-catalog").FEATURE_UNSET_VALUES as Record<string, boolean>)) {
    if (out.features[k] === undefined) out.features[k] = v
  }
  return out
}

/** Refuses an action whose feature the business's plan does not include (same envelope as website publishing). */
export async function assertFeature(container: any, tenantId: string, feature: string, message: string) {
  const ent = await entitlementsOf(container, tenantId)
  if (ent.features[feature] !== true) throw new FouladError("forbidden", message, { reason: "not_in_plan", feature, plan: ent.plan?.code ?? null })
  return ent
}

/* ------------------------------------------------------------------ plan limits */

/**
 * Enforces a numeric plan limit (limits.staff, limits.locations). A limit that the plan and custom allowances do
 * not set, or set to null, is unlimited, so existing businesses are never blocked by a missing value. Platform
 * administrators acting from the admin console are not limited.
 */
export async function assertWithinLimit(container: any, tenantId: string, key: "staff" | "locations", used: number, adding = 1) {
  const ent = await entitlementsOf(container, tenantId)
  const limit = ent.limits[key]
  if (limit === undefined || limit === null) return { limit: null, used }
  if (used + adding > limit) {
    throw new FouladError("forbidden", key === "staff" ? "Your plan's team member limit is reached" : "Your plan's location limit is reached", { reason: "plan_limit_reached", limit_key: `limits.${key}`, limit, used, plan: ent.plan?.code ?? null })
  }
  return { limit, used }
}

/** People who count toward limits.staff: human members of the business itself plus pending invitations (vendor seats excluded). */
export async function staffUsage(container: any, tenantId: string) {
  const members = await container.resolve(TENANT_MODULE).listTenantMembers({ tenant_id: tenantId, actor_type: "user" }, { take: 10000 })
  const people = members.filter((m: any) => !m.vendor_id)
  const { APP_ACCESS_MODULE } = require("../../modules/app-access")
  const pending = await container.resolve(APP_ACCESS_MODULE).listInvitations({ tenant_id: tenantId, status: "pending", vendor_id: null }, { take: 10000 })
  return { members: people.length, pending: pending.filter((i: any) => new Date(i.expires_at).getTime() > Date.now()).length, member_ids: new Set(people.map((m: any) => m.actor_id)) }
}

/* ------------------------------------------------------------------ module state */

export async function moduleStates(container: any, tenantId: string) {
  const [rows, ent] = await Promise.all([
    container.resolve(BUSINESS_MODULE).listBusinessModules({ tenant_id: tenantId }, { take: 100 }),
    entitlementsOf(container, tenantId),
  ])
  return {
    entitlements: ent,
    modules: MODULES.map((m) => {
      const row = rows.find((r: any) => r.module_id === m.id)
      const enabled = row?.status === "enabled"
      const entitled = ent.modules[m.id] === true
      return {
        id: m.id, name: m.name, description: m.description, status: m.status, requires: m.requires ?? [],
        category: MODULE_CATEGORY[m.id] ?? "other", availability: m.status, depends_on: m.requires ?? [], sales_channels: m.sales_channels, screens: m.screens,
        enabled, entitled, active: enabled && entitled && m.status !== "planned",
        config: row?.config ?? null, enabled_at: row?.enabled_at ?? null, disabled_at: row?.disabled_at ?? null,
        can_enable: !enabled && m.status !== "planned" && entitled,
        beta: m.status === "preview",
        label: m.status === "planned" ? "coming" : m.status === "preview" ? "beta" : "available",
      }
    }),
  }
}

/** Cached per request burst: module gate used by the capability pipeline. */
const gateCache = new Map<string, { at: number; active: Set<string> }>()
export async function activeModules(container: any, tenantId: string): Promise<Set<string>> {
  const c = gateCache.get(tenantId)
  if (c && Date.now() - c.at < 15_000) return c.active
  const { modules } = await moduleStates(container, tenantId)
  const active = new Set(modules.filter((m) => m.active).map((m) => m.id))
  gateCache.set(tenantId, { at: Date.now(), active })
  return active
}
/** Entitlements for the per-request plan gates in the pipeline: cached 15 s, cleared with the module gate. */
const entCache = new Map<string, { at: number; ent: Promise<Entitlements> }>()
export function cachedEntitlements(container: any, tenantId: string): Promise<Entitlements> {
  const c = entCache.get(tenantId)
  if (c && Date.now() - c.at < 15_000) return c.ent
  const ent = entitlementsOf(container, tenantId)
  entCache.set(tenantId, { at: Date.now(), ent })
  ent.catch(() => entCache.delete(tenantId))
  return ent
}
export const invalidateModuleGate = (tenantId: string) => { gateCache.delete(tenantId); entCache.delete(tenantId) }

/** Enable or disable a module. Disabling keeps every record; dependants must be disabled first. */
export async function setModule(container: any, actor: Actor, tenantId: string, moduleId: string, enable: boolean, config?: Record<string, unknown>) {
  const def = moduleDef(moduleId)
  if (!def) throw new FouladError("not_found", `Unknown module ${moduleId}`)
  if (!actor.platformAdmin && !hasRole(actor, tenantId, "owner")) throw new FouladError("tenant_forbidden", "Only the business owner can change modules")
  if (!actor.platformAdmin && vendorScopeIn(actor, tenantId)) throw new FouladError("forbidden", "Marketplace vendor accounts cannot change business modules")
  const svc = container.resolve(BUSINESS_MODULE)
  const state = await moduleStates(container, tenantId)
  const current = state.modules.find((m) => m.id === moduleId)!
  if (enable) {
    if (def.status === "planned") throw new FouladError("conflict", `${def.name.en} is planned and not available yet`)
    if (!current.entitled) throw new FouladError("forbidden", `${def.name.en} is not included in this business's plan`)
    const missing = (def.requires ?? []).filter((r) => !state.modules.find((m) => m.id === r)?.enabled)
    if (missing.length) throw new FouladError("conflict", `Enable ${missing.join(", ")} first`, { requires: missing })
  } else {
    const dependants = MODULES.filter((m) => (m.requires ?? []).includes(moduleId) && state.modules.find((x) => x.id === m.id)?.enabled).map((m) => m.id)
    if (dependants.length) throw new FouladError("conflict", `Disable ${dependants.join(", ")} first`, { dependants })
  }
  const [row] = await svc.listBusinessModules({ tenant_id: tenantId, module_id: moduleId }, { take: 1 })
  const now = new Date()
  const patch: any = enable
    ? { status: "enabled", enabled_at: now, disabled_at: null, changed_by: `${actor.type}:${actor.id}`, ...(config ? { config } : {}) }
    : { status: "disabled", disabled_at: now, changed_by: `${actor.type}:${actor.id}` }
  const saved = row ? await svc.updateBusinessModules({ id: row.id, ...patch }) : await svc.createBusinessModules({ tenant_id: tenantId, module_id: moduleId, ...patch })
  invalidateModuleGate(tenantId)
  return { module_id: moduleId, status: saved.status, previous_status: row?.status ?? "not_configured", records_kept: !enable }
}

/* ------------------------------------------------------------------ app experience */

const CORE_SCREENS = ["home", "approvals", "team", "reports", "storefront", "notifications", "settings"]
const ROLE_SCREENS: Record<string, string[]> = { viewer: ["home", "reports", "notifications"], operator: [], manager: ["approvals", "storefront"], owner: ["team", "settings", "modules"] }

/** Which screens the app should show for this person in this business: modules ∩ entitlements ∩ role. */
export async function experienceFor(container: any, actor: Actor, tenantId: string) {
  const { modules, entitlements } = await moduleStates(container, tenantId)
  const tenant = await container.resolve(TENANT_MODULE).retrieveTenant(tenantId)
  const role = actor.platformAdmin ? "owner" : (actor.memberships as any)[tenantId]
  if (!role) throw new FouladError("tenant_forbidden", "Not a member of this business")
  const rank = ["viewer", "operator", "manager", "owner"].indexOf(role)
  const roleScreens = new Set(Object.entries(ROLE_SCREENS).filter(([r]) => ["viewer", "operator", "manager", "owner"].indexOf(r) <= rank).flatMap(([, s]) => s))
  const vendorId = actor.platformAdmin ? null : vendorScopeIn(actor, tenantId)
  // Vendor seats see only their own selling screens, never business-level settings.
  const VENDOR_SCREENS = new Set(["home", "notifications", "products", "inventory", "orders", "vendor_orders", "payouts", "approvals", "team", "reports"])
  let screens = [
    ...CORE_SCREENS.filter((s) => roleScreens.has(s) || s === "home" || s === "notifications"),
    ...(rank >= 3 ? ["modules"] : []),
    ...modules.filter((m) => m.active).flatMap((m) => moduleDef(m.id)!.screens),
  ]
  if (vendorId) screens = screens.filter((s) => VENDOR_SCREENS.has(s))
  return {
    tenant_id: tenantId,
    role: actor.platformAdmin ? "platform_admin" : role,
    context: actor.context ?? (actor.platformAdmin ? "platform" : "merchant"),
    vendor_id: vendorId,
    screens: [...new Set(screens)],
    active_modules: modules.filter((m) => m.active).map((m) => m.id),
    sales_channels: await channelsFor(container, tenant, modules),
    // Vendor seats see what the plan allows (features, limits) but not which subscription the business is on, nor the
    // business's own accounting features (invoices, banking, VAT, ...), which a vendor seat can never use.
    entitlements: { plan: vendorId ? null : entitlements.plan, features: vendorId ? withoutAccountingFeatures(entitlements.features) : entitlements.features, limits: entitlements.limits },
    // Additive: the business's roles; operator mode is reported apart from marketplace participation.
    business_roles: await businessRoles(container, tenant, modules),
    marketplace_operator: await operatorOf(container, tenant, modules),
    // Additive (2026-12-02): my effective business permissions, same shape as /me businesses[].permissions.
    permissions: actorPermissions(actor, tenant),
  }
}

/** @deprecated Module-only view kept for callers without a tenant; use channelsFor (architecture.ts). */
export function salesChannelsFor(modules: Array<{ id: string; active: boolean }>) {
  const active = new Set(modules.filter((m) => m.active).map((m) => m.id))
  const has = (id: string) => active.has(id)
  return [
    { id: "website", name: "Own website", status: "available", active: has("commerce.physical") || has("reservations") },
    { id: "marketplace", name: "Sedra Marketplace", status: "available", active: has("marketplace") },
    { id: "vending", name: "Vending machines", status: "preview", beta: true, active: has("devices.vending") },
    { id: "pos", name: "Point of sale", status: "planned", active: false },
    { id: "external", name: "External integrations (Agent API, MCP)", status: "available", active: has("commerce.physical") },
  ]
}

/** Marketplace mode needs the marketplace module (system change, recorded). Leaving marketplace mode keeps vendor records. */
export async function syncMarketplaceModule(container: any, tenantId: string, mode: string) {
  const svc = container.resolve(BUSINESS_MODULE)
  const [row] = await svc.listBusinessModules({ tenant_id: tenantId, module_id: "marketplace" }, { take: 1 })
  if (mode === "marketplace" && row?.status !== "enabled") {
    if (row) await svc.updateBusinessModules({ id: row.id, status: "enabled", enabled_at: new Date(), changed_by: "system:mode" })
    else await svc.createBusinessModules({ tenant_id: tenantId, module_id: "marketplace", status: "enabled", enabled_at: new Date(), changed_by: "system:mode" })
  }
  if (mode === "single" && row?.status === "enabled") await svc.updateBusinessModules({ id: row.id, status: "disabled", disabled_at: new Date(), changed_by: "system:mode" })
  invalidateModuleGate(tenantId)
}

const ACCOUNTING_FEATURES = () => new Set(require("./entitlement-catalog").entitlementCatalog().filter((d: any) => d.kind === "feature" && d.category === "accounting").map((d: any) => String(d.key).replace(/^features\./, "")))
function withoutAccountingFeatures(features: Record<string, unknown>) {
  const hidden = ACCOUNTING_FEATURES()
  return Object.fromEntries(Object.entries(features ?? {}).filter(([k]) => !hidden.has(k)))
}
