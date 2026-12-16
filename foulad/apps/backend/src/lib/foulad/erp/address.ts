import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { TenantScope } from "../scope"

/**
 * The structured address of a business for its ERP profile. ERP needs a street line and a city; Core's business profile
 * keeps only a free-text registered address, so the structured source is a branch (stock or pickup location) whose address a
 * person set with locations.address.set: it is validated with the country's address schema and carries the block, road,
 * building, the area and the governorate Core derived from the Bahrain block index.
 *
 * Nothing is invented: only `metadata.sedra_address` (written by that capability, never by the storefront API) is used. The
 * address every branch is created with at provisioning (city "Manama", empty street) is NOT data the merchant entered and is
 * never read. City, in order: the city the person gave, the area name of the block, the governorate of the block
 * (shown as "<Governorate> Governorate"). A branch without any of them yields no city and the merchant is asked to set one.
 */
export type BranchAddress = { line1: string | null; city: string | null; source: "branch" }

const clean = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null)
const titleCase = (s: string) => s.toLowerCase().replace(/\b[a-z]/g, (m) => m.toUpperCase())

/** The city of one SedraAddress, or null when it holds none. Pure. */
export function cityOfSedraAddress(a: any): string | null {
  if (!a || a.v !== 1) return null
  const city = clean(a.city)
  if (city) return city
  const area = clean(a.area)
  if (area) return area
  const region = clean(a.region)
  return region ? `${titleCase(region)} Governorate` : null
}

/** The street line of one SedraAddress (its normalized text), or null. Pure. */
export function lineOfSedraAddress(a: any): string | null {
  if (!a || a.v !== 1) return null
  return clean(a.address_text) ?? clean([a.address_1, a.address_2].filter(Boolean).join(", "))
}

/** True for an address of Bahrain: ERP accepts nothing else. */
const isBahrain = (a: any) => String(a?.country_code ?? "").toLowerCase() === "bh"

/** Picks the first branch (oldest first) whose structured address gives both a line and a city; else the first that gives either. Pure. */
export function pickBranchAddress(locations: Array<{ created_at?: any; metadata?: any }>): BranchAddress | null {
  const sorted = [...locations].sort((a, b) => new Date(a.created_at ?? 0).getTime() - new Date(b.created_at ?? 0).getTime())
  let partial: BranchAddress | null = null
  for (const l of sorted) {
    const a = l.metadata?.sedra_address
    if (!a || a.v !== 1 || !isBahrain(a)) continue
    const out: BranchAddress = { line1: lineOfSedraAddress(a), city: cityOfSedraAddress(a), source: "branch" }
    if (out.line1 && out.city) return out
    if (!partial && (out.line1 || out.city)) partial = out
  }
  return partial
}

/** The business's structured branch address (tenant-scoped through the tenant's own stock location links). */
export async function branchAddressOf(c: any, tenantId: string): Promise<BranchAddress | null> {
  const ids = await TenantScope.stockLocationIds(c, tenantId)
  if (!ids.length) return null
  const { data } = await c.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "stock_location", fields: ["id", "created_at", "metadata"], filters: { id: ids } })
  return pickBranchAddress(data ?? [])
}
