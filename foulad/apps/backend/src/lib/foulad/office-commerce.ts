import crypto from "crypto"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { BUSINESS_MEMORY_MODULE } from "../../modules/business-memory"
import { TenantScope } from "./scope"
import { featureEnabled } from "./feature-flags"

/**
 * Commerce events in the Living Office feed (Sedra-Apple, 2026-11-30): source commerce_event, origin system,
 * tenant-scoped, written only from events Core already receives. No customer personal data, no invented values:
 * every field comes from the order or payment record.
 *
 * Covered: order_placed (order.placed), order_fulfilled (order.fulfillment_created), payment_received
 * (payment.captured), refund (payment.refunded). Not covered, because Core emits no such event today: stock_low,
 * stock_out, ticket_opened, ticket_replied, achievement (see living-office-contracts.md §5.1).
 */
export const COMMERCE_EVENTS: Record<string, { kind: string; specialist: string }> = {
  "order.placed": { kind: "order_placed", specialist: "sales" },
  "order.fulfillment_created": { kind: "order_fulfilled", specialist: "sales" },
  "payment.captured": { kind: "payment_received", specialist: "finance" },
  "payment.refunded": { kind: "refund", specialist: "finance" },
}

type Resolved = { tenantId: string; entityId: string; summary: string; data: Record<string, unknown> }

async function resolveOrder(c: any, orderId: string) {
  const q = c.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [o] }: any = await q.graph({ entity: "order", fields: ["id", "display_id", "total", "currency_code", "sales_channel_id"], filters: { id: orderId } })
  if (!o?.sales_channel_id) return null
  const tenantId = await TenantScope.tenantOfSalesChannel(c, o.sales_channel_id)
  return tenantId ? { o, tenantId } : null
}

async function resolve(c: any, name: string, data: any): Promise<Resolved | null> {
  if (name === "order.placed") {
    const r = await resolveOrder(c, data?.id)
    if (!r) return null
    return { tenantId: r.tenantId, entityId: r.o.id, summary: `New order #${r.o.display_id}`, data: { order_id: r.o.id, display_id: r.o.display_id, total: String(r.o.total), currency_code: r.o.currency_code } }
  }
  if (name === "order.fulfillment_created") {
    const r = await resolveOrder(c, data?.order_id)
    if (!r) return null
    return { tenantId: r.tenantId, entityId: String(data?.fulfillment_id ?? r.o.id), summary: `Order #${r.o.display_id} fulfilled`, data: { order_id: r.o.id, display_id: r.o.display_id, fulfillment_id: data?.fulfillment_id ?? null } }
  }
  if (name === "payment.captured" || name === "payment.refunded") {
    const q = c.resolve(ContainerRegistrationKeys.QUERY)
    const { data: [p] }: any = await q.graph({ entity: "payment", fields: ["id", "amount", "currency_code", "payment_collection.order.id", "payment_collection.order.display_id", "payment_collection.order.sales_channel_id"], filters: { id: data?.id } })
    const order = p?.payment_collection?.order
    if (!order?.sales_channel_id) return null
    const tenantId = await TenantScope.tenantOfSalesChannel(c, order.sales_channel_id)
    if (!tenantId) return null
    const what = name === "payment.captured" ? "Payment received" : "Refund"
    // A payment can be refunded more than once: each refund event is its own entry (event id when the bus gives one).
    return { tenantId, entityId: name === "payment.refunded" ? `${p.id}:${data?.refund_id ?? data?.event_id ?? Date.now()}` : p.id, summary: `${what} for order #${order.display_id}`, data: { payment_id: p.id, order_id: order.id, display_id: order.display_id, amount: String(p.amount), currency_code: p.currency_code } }
  }
  return null
}

/** Records one commerce event in the feed of a business the Living Office serves (activated). Idempotent per (business, kind, entity): redeliveries add nothing. */
export async function recordCommerceEvent(c: any, name: string, data: any, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const def = COMMERCE_EVENTS[name]
  if (!def) return false
  // Only for businesses the Living Office serves: nothing at all (not even a read) while its kill switch is set.
  if (!featureEnabled("living_office", env)) return false
  const r = await resolve(c, name, data)
  if (!r) return false
  const { officeEnabled } = require("./capabilities/office")
  if (!(await officeEnabled({ container: c, tenantId: r.tenantId }, env))) return false
  const s = c.resolve(BUSINESS_MEMORY_MODULE)
  // The id is derived from what makes the entry one entry, so two deliveries of the same event at once cannot both insert it.
  const id = `bact_${crypto.createHash("sha256").update(`${r.tenantId}|${def.kind}|${r.entityId}`).digest("hex").slice(0, 26)}`
  const [dup] = await s.listBusinessActivities({ tenant_id: r.tenantId, entity_type: "commerce", action: def.kind, entity_id: r.entityId }, { take: 1 })
  if (dup) return false
  try {
    await s.createBusinessActivities({
    id, tenant_id: r.tenantId, entity_type: "commerce", entity_id: r.entityId, action: def.kind, summary: r.summary.slice(0, 300),
    details: { specialist: def.specialist, severity: "info", data: r.data }, actor_type: "system", actor_id: "sedra", actor_label: "Sedra", channel: "commerce", request_id: null,
    })
  } catch (e) {
    const [there] = await s.listBusinessActivities({ id }, { take: 1 })
    if (there) return false
    throw e
  }
  return true
}
