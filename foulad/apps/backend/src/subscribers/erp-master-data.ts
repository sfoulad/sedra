import type { SubscriberArgs, SubscriberConfig } from "@medusajs/framework"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { emitCustomerMaster, emitProductMaster } from "../lib/foulad/erp/master"

/**
 * Core to ERP master data (ADR 0021, SEDRA_ERP_SYNC, test businesses with an ERP ledger only): a product, variant or
 * customer that changed is sent as `product.upserted` / `customer.upserted` when its content changed (hash and version in
 * the outbox). The catch-up sweep repeats it for anything this subscriber missed.
 */
export default async function erpMasterData({ event, container }: SubscriberArgs<{ id: string }>) {
  try {
    const name = event.name
    if (name.startsWith("customer.")) await emitCustomerMaster(container, event.data.id)
    else if (name.startsWith("product-variant.")) {
      const query = container.resolve(ContainerRegistrationKeys.QUERY)
      const { data: [v] } = await query.graph({ entity: "product_variant", fields: ["id", "product_id"], filters: { id: event.data.id } })
      if (v?.product_id) await emitProductMaster(container, v.product_id)
    } else await emitProductMaster(container, event.data.id)
  } catch (e: any) {
    container.resolve("logger").error(`[erp] master data enqueue failed for ${event.data.id}: ${e?.name ?? "Error"}`)
    throw e
  }
}

export const config: SubscriberConfig = {
  event: ["product.created", "product.updated", "product-variant.created", "product-variant.updated", "customer.created", "customer.updated"],
  context: { subscriberId: "sedra-erp-master-data" },
}
