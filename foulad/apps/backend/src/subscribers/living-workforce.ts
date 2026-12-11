import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { featureEnabled } from "../lib/foulad/feature-flags"
import { TenantScope } from "../lib/foulad/scope"
import "../lib/foulad/capabilities"
import { wake } from "../lib/foulad/workforce"
import TenantStockLocationLink from "../links/tenant-stock-location"

/**
 * Wakes the Living Workforce skills that listen to an event (lib/foulad/workforce/engine.ts wake), for the business the
 * event belongs to. Best-effort: never affects the commerce operation; the scheduled tick still guarantees progress.
 */
export const WORKFORCE_EVENTS = ["order.placed", "order.canceled", "order.fulfillment_created", "payment.captured", "foulad.order.preparation_changed", "foulad.approval.created", "inventory.inventory-level.updated", "foulad.customer.request", "foulad.booking.status_changed"]

async function tenantOf(c: any, name: string, data: any): Promise<{ tenantId: string; ref: string } | null> {
  if (data?.tenant_id && name.startsWith("foulad.")) return { tenantId: data.tenant_id, ref: String(data.id ?? data.order_id ?? "") }
  const q = c.resolve(ContainerRegistrationKeys.QUERY)
  if (name.startsWith("order.")) {
    const id = data?.order_id ?? data?.id
    const { data: [o] }: any = await q.graph({ entity: "order", fields: ["id", "sales_channel_id"], filters: { id } })
    const t = o?.sales_channel_id ? await TenantScope.tenantOfSalesChannel(c, o.sales_channel_id) : null
    return t ? { tenantId: t, ref: id } : null
  }
  if (name === "payment.captured") {
    const { data: [p] }: any = await q.graph({ entity: "payment", fields: ["id", "payment_collection.order.sales_channel_id"], filters: { id: data?.id } })
    const sc = p?.payment_collection?.order?.sales_channel_id
    const t = sc ? await TenantScope.tenantOfSalesChannel(c, sc) : null
    return t ? { tenantId: t, ref: data.id } : null
  }
  if (name === "inventory.inventory-level.updated") {
    const { data: [l] }: any = await q.graph({ entity: "inventory_level", fields: ["id", "location_id"], filters: { id: data?.id } })
    if (!l?.location_id) return null
    const { data: links }: any = await q.graph({ entity: TenantStockLocationLink.entryPoint, fields: ["foulad_tenant_id"], filters: { stock_location_id: l.location_id } })
    return links?.[0]?.foulad_tenant_id ? { tenantId: links[0].foulad_tenant_id, ref: data.id } : null
  }
  return null
}

export default async function livingWorkforceEvents({ event, container }: SubscriberArgs<any>) {
  if (!featureEnabled("living_workforce")) return
  try {
    const items = Array.isArray(event.data) ? event.data : [event.data]
    const seen = new Set<string>()
    for (const d of items.slice(0, 20)) {
      const t = await tenantOf(container, event.name, d)
      if (!t || seen.has(t.tenantId)) continue
      seen.add(t.tenantId)
      await wake(container, t.tenantId, event.name, t.ref)
    }
  } catch (e: any) {
    container.resolve("logger")?.warn?.(`[workforce] event ${event.name} not processed: ${e?.message ?? e}`)
  }
}

export const config: SubscriberConfig = { event: WORKFORCE_EVENTS }
