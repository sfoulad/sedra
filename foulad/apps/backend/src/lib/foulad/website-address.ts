import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { FouladError } from "./errors"
import { WEBSITE_MODULE } from "../../modules/website"
import { TENANT_MODULE } from "../../modules/tenant"
import { getSite } from "./website"
import { isSedraMarketplace } from "./architecture"

/** Sedra services keep their own subdomain and never take a merchant path. */
export const SEDRA_MARKETPLACE_URL = "https://market.sedra.one"

type C = any

/**
 * Free default website addresses: https://sedra.one/<address> (owner decision 2026-11-29: subdomains are for
 * Sedra services, paths are for merchants). Every business gets one automatically; no DNS and no cost.
 *
 * Isolation on the shared sedra.one origin: storefront pages run no JavaScript (CSP script-src 'none'),
 * merchant content is always escaped (no custom HTML or scripts), store cookies are HttpOnly and scoped to
 * the store's own path. Never allow merchant-supplied scripts or raw HTML on sedra.one.
 */
export const ROOT_HOST = "sedra.one"
export const ROOT_URL = `https://${ROOT_HOST}`

/** First path segments that belong to Sedra itself (current and planned pages, services and well-known files). */
export const RESERVED_ADDRESSES = new Set([
  "ar", "en", "api", "app", "apps", "admin", "administrator", "root", "sedra", "foulad", "www", "web", "site", "sites",
  "store", "stores", "shop", "shops", "market", "marketplace", "mcp", "media", "cdn", "static", "assets", "img", "images",
  "developers", "developer", "docs", "doc", "help", "support", "status", "health", "privacy", "terms", "legal", "security",
  "about", "contact", "pricing", "plans", "blog", "news", "careers", "jobs", "press", "partners", "affiliates",
  "login", "logout", "signin", "signup", "sign-in", "sign-up", "register", "account", "accounts", "auth", "oauth", "sso",
  "checkout", "cart", "orders", "pay", "payment", "payments", "billing", "invoice", "invoices", "wallet",
  "dashboard", "console", "settings", "merchant", "merchants", "business", "businesses", "vendor", "vendors",
  "download", "downloads", "ios", "android", "mail", "email", "webhook", "webhooks", "robots-txt", "sitemap", "favicon",
  "well-known", "test", "qa", "demo", "example", "null", "undefined", "official", "team",
])

const PATTERN = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/

export function normalizeAddress(raw: string) {
  return String(raw ?? "").trim().toLowerCase()
}

/** Why an address cannot be used, or null when it is valid (availability is checked separately). */
export function addressProblem(a: string): string | null {
  if (!PATTERN.test(a)) return "Use 3 to 40 lowercase letters, digits or hyphens, starting and ending with a letter or digit"
  if (a.includes("--")) return "Use single hyphens only"
  if (RESERVED_ADDRESSES.has(a) || a.startsWith("sedra") || a.startsWith("qa-")) return "This address is reserved"
  return null
}

export const addressUrl = (a: string) => `${ROOT_URL}/${a}`

async function owner(c: C, a: string) {
  const svc = c.resolve(WEBSITE_MODULE)
  const [direct] = await svc.listWebsites({ address: a }, { take: 1 })
  if (direct) return { site: direct, alias: false }
  // Aliases are few per site; the jsonb containment filter keeps this a single query.
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`select id from foulad_website where deleted_at is null and address_aliases @> ?::jsonb limit 1`, [JSON.stringify([a])])
  const id = rows?.[0]?.id
  if (!id) return null
  const [site] = await svc.listWebsites({ id }, { take: 1 })
  return site ? { site, alias: true } : null
}

export async function checkAddress(c: C, raw: string, tenantId?: string) {
  const a = normalizeAddress(raw)
  const problem = addressProblem(a)
  if (problem) return { address: a, available: false, reason: problem }
  const o = await owner(c, a)
  if (o && o.site.tenant_id !== tenantId) return { address: a, available: false, reason: "This address is taken" }
  return { address: a, available: true, url: addressUrl(a) }
}

/** Gives the business its default address when it has none: its handle without hyphens, else the handle, else handle-2… */
export async function ensureAddress(c: C, tenantId: string) {
  const site = await getSite(c, tenantId)
  if (site.address) return site
  const t = await c.resolve(TENANT_MODULE).retrieveTenant(tenantId)
  if (isSedraMarketplace(t)) return site
  const base = String(t.handle).toLowerCase()
  const candidates = [base.replace(/-/g, ""), base, ...Array.from({ length: 20 }, (_, i) => `${base}-${i + 2}`)]
  for (const cand of candidates) {
    if ((await checkAddress(c, cand, tenantId)).available) {
      try {
        return await c.resolve(WEBSITE_MODULE).updateWebsites({ id: site.id, address: cand })
      } catch {
        // Lost a race on the unique index: try the next candidate.
      }
    }
  }
  return site
}

/** Changes the address; the previous one keeps redirecting to the new one. */
export async function setAddress(c: C, tenantId: string, raw: string) {
  if (isSedraMarketplace(await c.resolve(TENANT_MODULE).retrieveTenant(tenantId))) throw new FouladError("forbidden", "The Sedra Marketplace keeps its own address (market.sedra.one)")
  const site = await ensureAddress(c, tenantId)
  const chk = await checkAddress(c, raw, tenantId)
  if (!chk.available) throw new FouladError("invalid_input", chk.reason!, { address: chk.address })
  if (site.address === chk.address) return site
  const aliases = [site.address, ...((site.address_aliases as string[]) ?? [])].filter((x) => x && x !== chk.address).slice(0, 5)
  try {
    return await c.resolve(WEBSITE_MODULE).updateWebsites({ id: site.id, address: chk.address, address_aliases: aliases })
  } catch {
    throw new FouladError("conflict", "This address was just taken", { address: chk.address })
  }
}

/** Finds the business for a sedra.one/<address> request; `redirect_to` is set for old addresses. */
export async function resolveAddress(c: C, raw: string) {
  const a = normalizeAddress(raw)
  if (!PATTERN.test(a)) return null
  const o = await owner(c, a)
  if (!o) return null
  // The business must still exist (a discarded, never completed business keeps no public address).
  if (!(await c.resolve(TENANT_MODULE).listTenants({ id: o.site.tenant_id }, { take: 1 })).length) return null
  return { tenantId: o.site.tenant_id as string, address: o.site.address as string, redirect_to: o.alias ? o.site.address : null }
}

/**
 * The business's public website URL: its primary active custom domain, else its sedra.one address.
 * Pass `tenant` when the caller has already loaded the tenant row in this request, to avoid reading it again.
 */
export async function websiteUrl(c: C, tenantId: string, tenant?: any) {
  const svc = c.resolve(WEBSITE_MODULE)
  const [primary] = await svc.listDomains({ tenant_id: tenantId, is_primary: true, status: "active" }, { take: 1 })
  if (primary) return `https://${primary.hostname}`
  const t = tenant && tenant.id === tenantId ? tenant : await c.resolve(TENANT_MODULE).retrieveTenant(tenantId)
  if (isSedraMarketplace(t)) return SEDRA_MARKETPLACE_URL
  const [site] = await svc.listWebsites({ tenant_id: tenantId }, { take: 1 })
  return site?.address ? addressUrl(site.address) : null
}
