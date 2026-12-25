import { LISTED_THOUGH_REFUSED } from "./merchant-only"
import type { Role, Scope } from "./authz"
import { connectionActor, reconcile } from "./mcp-reconcile"

/**
 * What an AI connection can actually do, for the consent page. Computed from the capability registry with the same
 * rules the MCP tool list uses (mcp-reconcile.ts, merchant-only.ts usableBy), so the page cannot claim more or less than
 * the tools the granted scopes and role allow: every offered tool counts exactly once, under the scope that grants it.
 *
 * Each tool is one of: view (a read), change (a write the assistant performs itself, still audited and idempotent) or
 * approval (a sensitive action or money proposal: it only creates a request that a person approves in the Sedra app).
 */
export type CoverageKind = "read" | "write" | "approval"
export type AreaCoverage = { area: string; read: number; write: number; approval: number }

/** Presentation areas in display order. The gateway has the plain-language labels (English and Arabic). */
export const AREA_ORDER = ["orders", "payments", "finance", "banking", "expenses", "quotations", "purchasing", "customers", "helpdesk", "catalog", "inventory", "promotions", "marketing", "website", "bookings", "marketplace", "reports", "business_memory", "ai_workforce", "subscription", "business"] as const
export type Area = (typeof AREA_ORDER)[number]

/** The area a capability is presented under (finance is split so purchasing, banking and the rest read clearly). */
export function areaOf(capability: string): Area {
  const [d, s = ""] = capability.split(".")
  switch (d) {
    case "finance":
      if (s.startsWith("bank")) return "banking"
      if (s.startsWith("purchase")) return "purchasing"
      if (s.startsWith("quotations")) return "quotations"
      if (s.startsWith("expenses")) return "expenses"
      return "finance"
    case "accounting": case "tax": return "finance"
    case "billing": case "subscription": return "subscription"
    case "payments": return "payments"
    case "support": return "helpdesk"
    case "memory": case "office": return "business_memory"
    case "workforce": return "ai_workforce"
    case "website": case "storefront": case "media": case "domains": case "checkout": return "website"
    case "campaigns": case "calendar": return "marketing"
    case "marketplace": case "participation": return "marketplace"
    case "orders": case "delivery": return "orders"
    case "customers": return "customers"
    case "catalog": return "catalog"
    case "inventory": return "inventory"
    case "promotions": return "promotions"
    case "bookings": return "bookings"
    case "reports": return "reports"
    default: return "business"
  }
}

const kindOf = (c: { action: string; humanApproval?: boolean }): CoverageKind => (c.action === "sensitive" || c.humanApproval ? "approval" : c.action === "read" ? "read" : "write")

const addTo = (rows: Map<string, AreaCoverage>, area: string, kind: CoverageKind) => {
  const row = rows.get(area) ?? { area, read: 0, write: 0, approval: 0 }
  row[kind]++
  rows.set(area, row)
}
const inOrder = (rows: Map<string, AreaCoverage>) => AREA_ORDER.filter((a) => rows.has(a)).map((a) => rows.get(a)!)

/**
 * Coverage of a connection holding `scopes` at `role` in one business: per area, and per scope (the unit the person
 * ticks). A tool is attributed to the one scope it requires, so the per-scope rows add up to the per-area rows.
 * Business module, plan and entitlement checks still apply per business at call time.
 */
export function consentCoverage(scopes: readonly Scope[], role: Role, env: NodeJS.ProcessEnv = process.env) {
  require("./capabilities") // registers the registry when this runs outside the request pipeline
  const r = reconcile(connectionActor(scopes, role), env)
  // approvals.revise answers a person's request for changes on the assistant's OWN earlier proposal and needs the scope of
  // that capability (platform.ts). A connection holding no write scope has no proposal to revise, so it is not presented as
  // something it can change (the page says Read only "can't change anything").
  const canPropose = scopes.some((s) => !s.endsWith(":read"))
  const areas = new Map<string, AreaCoverage>()
  const byScope = new Map<string, Map<string, AreaCoverage>>()
  let tools = 0
  for (const c of r.usable) {
    if (c.name === "approvals.revise" && !canPropose) continue
    // Listed only for baseline compatibility and always refused: not something the connection can do, so not presented.
    if (LISTED_THOUGH_REFUSED.has(c.name)) continue
    tools++
    const kind = kindOf(c), area = areaOf(c.name)
    addTo(areas, area, kind)
    if (!byScope.has(c.scope)) byScope.set(c.scope, new Map())
    addTo(byScope.get(c.scope)!, area, kind)
  }
  return { areas: inOrder(areas), byScope: Object.fromEntries([...byScope].map(([s, rows]) => [s, inOrder(rows)])) as Record<string, AreaCoverage[]>, tools }
}
