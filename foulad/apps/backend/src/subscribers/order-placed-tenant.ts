import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { TenantScope } from "../lib/foulad/scope"

/** Background job: attach the ordering customer to the tenant that owns the order's sales channel. */
export default async function orderPlacedTenant({ event, container }: SubscriberArgs<{ id: string }>) {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [order] } = await query.graph({ entity: "order", fields: ["id", "customer_id", "sales_channel_id"], filters: { id: event.data.id } })
  if (!order?.customer_id || !order.sales_channel_id) return
  const tenantId = await TenantScope.tenantOfSalesChannel(container, order.sales_channel_id)
  if (!tenantId) return
  if (await TenantScope.hasCustomer(container, tenantId, order.customer_id)) return
  await container.resolve(ContainerRegistrationKeys.LINK).create({ foulad_tenant: { foulad_tenant_id: tenantId }, [Modules.CUSTOMER]: { customer_id: order.customer_id } })
  container.resolve("logger").info(`[foulad] linked customer ${order.customer_id} to tenant ${tenantId}`)
}

export const config: SubscriberConfig = { event: "order.placed" }
