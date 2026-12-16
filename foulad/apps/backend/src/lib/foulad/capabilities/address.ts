import { z } from "zod"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { updateStockLocationsWorkflow } from "@medusajs/medusa/core-flows"
import { defineCapability } from "../registry"
import { FouladError } from "../errors"
import { TenantScope } from "../scope"
import { AddressInput, resolveAddress, toMedusaAddress, validateAddress } from "../address/core"
import { orderDeliveryLocation } from "../address/delivery"

/** Sedra Address Intelligence for the Sedra app and authorized AI assistants. */
defineCapability({
  name: "address.resolve",
  title: "Locate an address",
  description: "Validates a structured address and finds its area and approximate or exact map location (Bahrain: block, road, building). Exact building locations come from an authorized official locator or from locations people confirmed; otherwise the block centre is returned and a person must confirm the pin. Never uses paid map services.",
  action: "read", scope: "orders:read", minRole: "viewer", tenantScoped: true,
  input: z.object({ country_code: z.string().length(2), block: z.string().max(10).optional(), road: z.string().max(10).optional(), building: z.string().max(10).optional() }).strict(),
  handler: async (ctx, i) => resolveAddress(ctx.container, i),
})

defineCapability({
  name: "orders.delivery_location.get",
  title: "Order delivery location",
  description: "The delivery address and map location of one of this business's orders (the immutable snapshot taken when the order was placed), with directions links. For AI assistants and API clients the view is redacted: country, region, area, city and block, an area-level point (about 1 km, no directions), ready_for_delivery and missing_for_delivery, and has_phone / has_recipient_name; no name, phone, road, building, flat, floor, instructions or postal code.",
  action: "read", scope: "orders:read", minRole: "operator", tenantScoped: true, vendorAware: true, returnsUntrustedContent: true,
  input: z.object({ order_id: z.string().min(3).max(64) }).strict(),
  handler: async (ctx, i) => orderDeliveryLocation(ctx.container, { tenantId: ctx.tenantId!, vendorId: (ctx as any).vendorId ?? null, actor: ctx.actor }, i.order_id),
})

defineCapability({
  name: "locations.address.set",
  title: "Set a branch address",
  description: "Sets the structured address and map location of one of this business's branches (stock and pickup locations). The address is validated with the country's address schema (Bahrain: building, road and block, plus a map point). Supports dry_run.",
  action: "write", scope: "inventory:write", minRole: "manager", tenantScoped: true,
  input: z.object({ location_id: z.string().min(3).max(64), address: AddressInput }).strict(),
  preview: async (ctx, i) => {
    const v = await validateAddress(ctx.container, i.address, "location")
    return { valid: v.ok, errors: v.errors, address: v.address }
  },
  handler: async (ctx, i) => {
    if (!(await TenantScope.stockLocationIds(ctx.container, ctx.tenantId!)).includes(i.location_id)) throw new FouladError("not_found", "Location not found in this business")
    const v = await validateAddress(ctx.container, i.address, "location", { contribute: true })
    if (!v.ok) throw new FouladError("invalid_input", "Complete the location address", { reason: "location_address_incomplete", errors: v.errors })
    const m = toMedusaAddress(v.address)
    const { data: [loc] } = await ctx.container.resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "stock_location", fields: ["id", "metadata"], filters: { id: i.location_id } })
    await updateStockLocationsWorkflow(ctx.container).run({
      input: { selector: { id: i.location_id }, update: { address: { address_1: m.address_1 ?? "", address_2: m.address_2, city: m.city, country_code: v.address.country_code.toUpperCase(), postal_code: m.postal_code, province: m.province, phone: m.phone }, metadata: { ...(loc?.metadata ?? {}), sedra_address: v.address } } as any },
    })
    // The structured branch address is what the ledger's profile takes its city from: a waiting ledger is checked at once (best effort).
    await require("../erp/hooks").afterMerchantDetailsChanged(ctx.container, ctx.tenantId!, "profile_updated")
    return { location_id: i.location_id, address: v.address }
  },
})
