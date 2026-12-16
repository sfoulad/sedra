import { FouladError } from "./errors"

/**
 * Minimum-necessary disclosure for AI assistants and API clients (every actor that is not a person signed in to
 * the Sedra app). People's views are never changed by this module: callers apply it only when isPerson() is false.
 *
 * For assistants:
 *  - contact values are withheld, not masked: any key matching /(^|_)(email|phone|mobile)$/ or starting with
 *    "contact_" becomes null, and has_<key> says whether a value existed (has_phone, has_email, ...),
 *  - person names are withheld: any key matching /(^|_)name$/ (first_name, last_name, full_name, customer_name,
 *    guest_name, recipient_name, name, ...) and "recipient" become null, except inside business-owned objects
 *    (products, items, shipping methods, sales channels, businesses, locations, services, staff, resources, ...),
 *  - addresses keep city / area / block / province / country only (deliveryView "assistant", assistantShipTo),
 *  - free text written by or about the customer (customer notes, internal notes) is withheld by the capability.
 * A capability that needs contact for its documented purpose must say so and require an explicit scope; none does
 * today. The per-capability table is in docs/address-intelligence.md.
 */
export const isPerson = (actor: any) => actor?.type === "user"

const CONTACT_KEY = /(^|_)(email|phone|mobile)$|^contact_/
const NAME_KEY = /(^|_)name$|^recipient$/
/** Parent keys whose objects are business-owned: their names are kept (contact values are still withheld). */
export const BUSINESS_OWNED = new Set([
  "items", "items_detail", "item", "product", "products", "variant", "variants", "shipping_methods", "shipping_method", "sales_channel", "sales_channels",
  "business", "businesses", "tenant", "location", "locations", "service", "services", "staff", "resource", "resources", "vendor", "vendors",
  "discounts", "promotion", "promotions", "categories", "collection", "collections", "options", "option", "region", "store",
  // The specialist a customer request is assigned to (the business's own team member name, not the customer's).
  "assigned_to",
])

const present = (x: unknown) => typeof x === "string" ? x.trim() !== "" : x !== null && x !== undefined

/** Deep copy with customer contact values and person names withheld (has_<key> flags for contact presence). */
export function withholdContact<T>(v: T): T {
  const walk = (o: any, businessOwned: boolean): any => {
    if (Array.isArray(o)) return o.map((x) => walk(x, businessOwned))
    if (!o || typeof o !== "object" || o instanceof Date) return o
    const out: Record<string, any> = {}
    const flags: Record<string, boolean> = {}
    for (const [k, x] of Object.entries(o)) {
      const scalar = x === null || typeof x !== "object"
      if (k.startsWith("has_") && typeof x === "boolean") {
        out[k] = x // presence flags (has_email, has_name, ...) are not personal data
      } else if (CONTACT_KEY.test(k) && scalar) {
        out[k] = null
        flags[`has_${k}`] = present(x)
      } else if (NAME_KEY.test(k) && scalar && !businessOwned) {
        out[k] = null
      } else out[k] = walk(x, BUSINESS_OWNED.has(k))
    }
    for (const [k, b] of Object.entries(flags)) if (!(k in out) || typeof out[k] !== "boolean") out[k] = b
    return out
  }
  return walk(v, false)
}

/** An order's ship_to for assistants: same keys as the people's view, location at city/province level only. */
export function assistantShipTo(a: any) {
  if (!a) return null
  return {
    name: null, company: null, address_1: null, address_2: null, city: a.city ?? null, province: a.province ?? null, postal_code: null, country_code: a.country_code ?? null,
    phone: null, has_phone: !!(a.phone && String(a.phone).trim()), redacted: true,
  }
}

/** Free-text fields withheld from assistants: value null plus has_<key>. */
export function withholdText<T extends Record<string, any>>(o: T, keys: string[]): T {
  const out: Record<string, any> = { ...o }
  for (const k of keys) if (k in out) { out[`has_${k}`] = Array.isArray(out[k]) ? out[k].length > 0 : present(out[k]); out[k] = null }
  return out as T
}

/**
 * Person lookups (by name, email or phone) are for people in the Sedra app. Assistants may look up by order number
 * or by id only. Owner-adjustable later through an explicit scope (not granted today).
 */
export function assertAssistantLookup(actor: any, q: string | undefined | null, allowed: RegExp) {
  if (isPerson(actor) || q === undefined || q === null || String(q).trim() === "") return
  if (allowed.test(String(q).trim())) return
  throw new FouladError("forbidden", "AI assistants can look up by order number or id only, not by a person's name, email or phone", { reason: "person_search_not_allowed_for_assistants" })
}
export const ORDER_LOOKUP = /^(#?\d{1,12}|order_[0-9A-Za-z]{10,40})$/
export const CUSTOMER_LOOKUP = /^cus_[0-9A-Za-z]{10,40}$/
