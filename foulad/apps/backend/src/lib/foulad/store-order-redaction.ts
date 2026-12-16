/**
 * Store order responses never carry Sedra's staff-only order metadata.
 *
 * `GET /store/orders` and `GET /store/orders/:id` return the order's `metadata` (Medusa's default store fields). Some
 * keys there are written for the business, not the shopper:
 * - `note`: the merchant's internal note (orders.note.update, "never shown to the customer");
 * - `sedra_building_contribution`: the anonymous building-cache marker;
 * - `sedra_customer_requests`: the business's handling of the shopper's requests (assignment, who acted, internal
 *   notes; customer-requests.ts).
 * They are removed from every order in the response. Other keys (delivery snapshot, etc.) are the shopper's own data
 * and stay as they are. `customer_requests` (the shopper's own requests) is kept, reduced to its shopper fields
 * (id, kind, reason, status, at, updated_at) as a second line of defence.
 */
export const STAFF_ONLY_ORDER_METADATA = ["note", "sedra_building_contribution", "sedra_customer_requests"] as const
const SHOPPER_REQUEST_FIELDS = ["id", "kind", "reason", "status", "at", "updated_at"] as const

const shopperRequests = (v: any) => (Array.isArray(v)
  ? v.map((r) => (r && typeof r === "object" ? Object.fromEntries(SHOPPER_REQUEST_FIELDS.filter((k) => k in r).map((k) => [k, r[k]])) : r))
  : v)

export function redactOrder<T>(order: T): T {
  const o = order as any
  if (!o || typeof o !== "object" || !o.metadata || typeof o.metadata !== "object") return order
  const hasRequests = Array.isArray(o.metadata.customer_requests)
  if (!STAFF_ONLY_ORDER_METADATA.some((k) => k in o.metadata) && !hasRequests) return order
  const metadata = { ...o.metadata }
  for (const k of STAFF_ONLY_ORDER_METADATA) delete metadata[k]
  if (hasRequests) metadata.customer_requests = shopperRequests(metadata.customer_requests)
  return { ...o, metadata }
}

export function redactStoreOrderBody(body: any) {
  if (!body || typeof body !== "object") return body
  let out = body
  if (out.order) out = { ...out, order: redactOrder(out.order) }
  if (Array.isArray(out.orders)) out = { ...out, orders: out.orders.map(redactOrder) }
  return out
}

/** Middleware for the stock store order routes: strips staff-only metadata from the JSON response. */
export function storeOrderMetadataRedaction() {
  return (_req: any, res: any, next: any) => {
    const json = res.json.bind(res)
    res.json = (body: any) => json(redactStoreOrderBody(body))
    next()
  }
}
