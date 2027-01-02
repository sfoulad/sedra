import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import {
  addShippingMethodToCartWorkflow,
  cancelOrderWorkflow,
  completeCartWorkflow,
  createCartWorkflow,
  createOrderFulfillmentWorkflow,
  createPaymentCollectionForCartWorkflow,
  createPaymentSessionsWorkflow,
  createShippingOptionsWorkflow,
  createStockLocationsWorkflow,
  linkSalesChannelsToStockLocationWorkflow,
  linkProductsToSalesChannelWorkflow,
  createSalesChannelsWorkflow,
  updateInventoryLevelsWorkflow,
  createInventoryLevelsWorkflow,
} from "@medusajs/medusa/core-flows"
import { DEVICE_MODULE } from "../../modules/device"
import { assertNoOpenCapture } from "./payment-capture-guard"
import { TENANT_MODULE } from "../../modules/tenant"
import { BUSINESS_MODULE } from "../../modules/business"
import { invalidateModuleGate } from "./business-modules"
import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { FouladError } from "./errors"
import { generateSecret, hashSecret, parseToken, safeEqualHex } from "./keys"
import { TenantScope } from "./scope"
import { withOrderCreditLock } from "./order-credit-lock"
import { capturePaymentGuarded } from "./payment-capture-guard"
import { SANDBOX_PROVIDER_ID, ensurePlatformBase } from "./provision"
import { redactDeep } from "./redact"
import { assertCanTransact } from "./onboarding/verification"

type Container = any
const CLOCK_SKEW_MS = 5 * 60 * 1000

/** Registers a vending machine with its own stock location + zero-cost pickup option. Returns the device secret once. */
export async function registerDevice(container: Container, tenantId: string, spec: { code: string; name: string; city?: string }) {
  const tenants = container.resolve(TENANT_MODULE)
  const devices = container.resolve(DEVICE_MODULE)
  const link = container.resolve(ContainerRegistrationKeys.LINK)
  const fulfillment = container.resolve(Modules.FULFILLMENT)
  const tenant = await tenants.retrieveTenant(tenantId)
  const { region, shippingProfile } = await ensurePlatformBase(container)
  // Each machine is its own sales channel: web carts never see machine stock or
  // the vend option, and vend orders reserve stock only from this machine.
  const { result: [sc] } = await createSalesChannelsWorkflow(container).run({
    input: { salesChannelsData: [{ name: `${tenant.name} ${spec.code}`, description: `Sedra device channel ${spec.code} (${tenantId})` }] },
  })
  const scId = sc.id
  await link.create({ foulad_tenant: { foulad_tenant_id: tenantId }, [Modules.SALES_CHANNEL]: { sales_channel_id: scId } })
  const productIds = await TenantScope.productIds(container, tenantId)
  if (productIds.length) await linkProductsToSalesChannelWorkflow(container).run({ input: { id: scId, add: productIds } })
  const { result: [loc] } = await createStockLocationsWorkflow(container).run({
    input: { locations: [{ name: `${spec.name} (${spec.code})`, address: { city: spec.city ?? "Manama", country_code: "BH", address_1: "" }, metadata: { foulad_tenant_id: tenantId, kind: "vending_machine", device_code: spec.code } }] },
  })
  await link.create({ [Modules.STOCK_LOCATION]: { stock_location_id: loc.id }, [Modules.FULFILLMENT]: { fulfillment_provider_id: "manual_manual" } })
  const fset = await fulfillment.createFulfillmentSets({ name: `${tenant.handle} ${spec.code} vend`, type: "pickup", service_zones: [{ name: `${spec.code} zone`, geo_zones: [{ country_code: "bh", type: "country" }] }] })
  await link.create({ [Modules.STOCK_LOCATION]: { stock_location_id: loc.id }, [Modules.FULFILLMENT]: { fulfillment_set_id: fset.id } })
  const { result: [opt] } = await createShippingOptionsWorkflow(container).run({
    input: [{
      name: `Vend at ${spec.code}`,
      price_type: "flat",
      provider_id: "manual_manual",
      service_zone_id: fset.service_zones[0].id,
      shipping_profile_id: shippingProfile.id,
      type: { label: "Vending machine", description: "Dispensed by the machine", code: `vend-${spec.code.toLowerCase()}` },
      prices: [{ currency_code: "bhd", amount: 0 }, { region_id: region.id, amount: 0 }],
      // Only reachable from this device's own sales channel (see above).
      rules: [{ attribute: "enabled_in_store", value: "true", operator: "eq" }, { attribute: "is_return", value: "false", operator: "eq" }],
    }] as any,
  })
  await linkSalesChannelsToStockLocationWorkflow(container).run({ input: { id: loc.id, add: [scId] } })
  await link.create({ foulad_tenant: { foulad_tenant_id: tenantId }, [Modules.STOCK_LOCATION]: { stock_location_id: loc.id } })
  const secret = generateSecret("dev")
  const device = await devices.createDevices({
    tenant_id: tenantId, code: spec.code, name: spec.name, kind: "vending_machine",
    stock_location_id: loc.id, sales_channel_id: scId, region_id: region.id,
    key_prefix: secret.prefix, key_hash: secret.hash, config: { shipping_option_id: opt.id },
  })
  // A business with machines uses the vending module (same rule as the data migration for existing businesses).
  const bm = container.resolve(BUSINESS_MODULE)
  const [mod] = await bm.listBusinessModules({ tenant_id: tenantId, module_id: "devices.vending" }, { take: 1 })
  if (!mod) await bm.createBusinessModules({ tenant_id: tenantId, module_id: "devices.vending", status: "enabled", enabled_at: new Date(), changed_by: "system:device-registration" })
  invalidateModuleGate(tenantId)
  return { device, token: secret.token }
}

/**
 * Device authentication: Bearer device token + X-Device-Timestamp (±5 min) +
 * X-Device-Nonce (unique per device for every state-changing request).
 */
export async function authenticateDevice(container: Container, headers: Record<string, any>, mutating: boolean) {
  const parsed = parseToken(String(headers.authorization ?? "").replace(/^Bearer\s+/i, ""))
  if (!parsed || !/^(fos|sdr)_dev_/.test(parsed.prefix)) throw new FouladError("unauthenticated", "Device credential required")
  const svc = container.resolve(DEVICE_MODULE)
  const [device] = await svc.listDevices({ key_prefix: parsed.prefix }, { take: 1 })
  if (!device || !safeEqualHex(hashSecret(parsed.secret), device.key_hash)) throw new FouladError("unauthenticated", "Invalid device credential")
  if (device.status === "disabled") throw new FouladError("forbidden", "Device disabled")
  const ts = Number(headers["x-device-timestamp"])
  if (!ts || Math.abs(Date.now() - ts) > CLOCK_SKEW_MS) throw new FouladError("unauthenticated", "Missing or stale X-Device-Timestamp")
  const nonce = String(headers["x-device-nonce"] ?? "")
  if (mutating && !/^[A-Za-z0-9_-]{16,64}$/.test(nonce)) throw new FouladError("invalid_input", "X-Device-Nonce (16-64 chars) required")
  await svc.updateDevices({ id: device.id, last_seen_at: new Date() })
  return { device, nonce }
}

export async function recordDeviceEvent(container: Container, device: any, type: string, nonce: string, payload: any, vendId?: string) {
  const svc = container.resolve(DEVICE_MODULE)
  try {
    await svc.createDeviceEvents({ device_id: device.id, tenant_id: device.tenant_id, type, nonce, payload: redactDeep(payload), vend_id: vendId ?? null })
  } catch (e: any) {
    if (/unique|duplicate|already exists/i.test(String(e?.message))) throw new FouladError("conflict", "Replayed request (nonce already used)")
    throw e
  }
  await container.resolve(AGENT_GOVERNANCE_MODULE).createAuditLogs({
    actor_type: "device", actor_id: device.id, tenant_id: device.tenant_id, capability: `device.${type}`,
    action_class: type === "telemetry" ? "read" : "write", status: "success", channel: "device", input_redacted: redactDeep(payload), duration_ms: 0,
  })
}

/** Catalog for one machine: tenant products with stock available at THIS machine's location. */
export async function deviceCatalog(container: Container, device: any) {
  const productIds = await TenantScope.productIds(container, device.tenant_id)
  if (!productIds.length) return []
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data } = await query.graph({
    entity: "variant",
    fields: ["id", "title", "sku", "product.title", "product.status", "product.metadata", "prices.amount", "prices.currency_code", "inventory_items.inventory.location_levels.location_id", "inventory_items.inventory.location_levels.stocked_quantity", "inventory_items.inventory.location_levels.reserved_quantity"],
    filters: { product_id: productIds },
  })
  return data
    .filter((v: any) => v.product?.status === "published")
    .map((v: any) => {
      const lvl = v.inventory_items?.[0]?.inventory?.location_levels?.find((l: any) => l.location_id === device.stock_location_id)
      const available = lvl ? Number(lvl.stocked_quantity) - Number(lvl.reserved_quantity) : 0
      const price = v.prices?.find((p: any) => p.currency_code === "bhd")
      return { variant_id: v.id, sku: v.sku, title: v.product.title, title_ar: v.product.metadata?.title_ar ?? null, variant: v.title, price: price ? Number(price.amount) : null, currency_code: "bhd", available }
    })
    .filter((r: any) => r.available > 0 && r.price !== null)
}

export async function startVend(container: Container, device: any, items: { variant_id: string; quantity: number }[], scenario = "success") {
  await assertCanTransact(container, device.tenant_id, "device")
  if (device.status !== "active") throw new FouladError("conflict", `Device is in ${device.status} mode`)
  const catalog = await deviceCatalog(container, device)
  for (const i of items) {
    const row = catalog.find((c: any) => c.variant_id === i.variant_id)
    if (!row) throw new FouladError("not_found", `Variant ${i.variant_id} not sold at this machine`)
    if (row.available < i.quantity) throw new FouladError("conflict", `Insufficient stock for ${row.title}`)
  }
  const { result: cart } = await createCartWorkflow(container).run({
    input: {
      region_id: device.region_id,
      sales_channel_id: device.sales_channel_id,
      currency_code: "bhd",
      email: `${device.code.toLowerCase()}@devices.foulad-os.invalid`,
      shipping_address: { first_name: "Vending", last_name: device.code, address_1: device.name, city: "Manama", country_code: "bh" },
      items,
      metadata: { foulad_device_id: device.id, channel: "vending" },
    } as any,
  })
  await addShippingMethodToCartWorkflow(container).run({ input: { cart_id: cart.id, options: [{ id: device.config?.shipping_option_id }] } })
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [c] } = await query.graph({ entity: "cart", fields: ["id", "total", "currency_code"], filters: { id: cart.id } })
  const { result: pc } = await createPaymentCollectionForCartWorkflow(container).run({ input: { cart_id: cart.id } })
  await createPaymentSessionsWorkflow(container).run({ input: { payment_collection_id: (pc as any).id, provider_id: SANDBOX_PROVIDER_ID, data: { scenario, capture: "manual" } } })
  const vend = await container.resolve(DEVICE_MODULE).createVendTransactions({ device_id: device.id, tenant_id: device.tenant_id, cart_id: cart.id, status: "created", items, amount: c.total, currency_code: "bhd" })
  return { vend_id: vend.id, amount: Number(c.total), currency_code: "bhd" }
}

async function vendOf(container: Container, device: any, vendId: string) {
  const [vend] = await container.resolve(DEVICE_MODULE).listVendTransactions({ id: vendId, device_id: device.id }, { take: 1 })
  if (!vend) throw new FouladError("not_found", "Vend not found for this device")
  return vend
}

/** The machine's payment terminal approved: authorize via sandbox and create the order (payment NOT yet captured). */
export async function confirmVendPayment(container: Container, device: any, vendId: string, paymentReference: string) {
  const vend = await vendOf(container, device, vendId)
  if (vend.status !== "created") throw new FouladError("conflict", `Vend already ${vend.status}`)
  const { result } = await completeCartWorkflow(container).run({ input: { id: vend.cart_id } })
  await container.resolve(DEVICE_MODULE).updateVendTransactions({ id: vend.id, status: "paid", order_id: (result as any).id, payment_reference: paymentReference })
  return { vend_id: vend.id, order_id: (result as any).id, status: "paid", instruction: "dispense" }
}

/** Dispensing physically succeeded: fulfill from the machine's location, then capture the payment. */
export async function confirmDispensed(container: Container, device: any, vendId: string) {
  const first = await vendOf(container, device, vendId)
  // A second request for the same vend (a retried or doubled dispense report) waits for the first under the order's lock, then sees the vend
  // as dispensed and gets the same answer: it fulfils nothing and captures nothing again (payment-capture-guard.ts).
  if (first.status === "dispensed") return { vend_id: first.id, order_id: first.order_id, status: "dispensed" }
  if (first.status !== "paid") throw new FouladError("conflict", `Vend is ${first.status}`)
  return withOrderCreditLock(container, device.tenant_id, first.order_id, async () => {
  const vend = await vendOf(container, device, vendId)
  if (vend.status === "dispensed") return { vend_id: vend.id, order_id: vend.order_id, status: "dispensed" }
  if (vend.status !== "paid") throw new FouladError("conflict", `Vend is ${vend.status}`)
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [order] } = await query.graph({ entity: "order", fields: ["id", "items.id", "items.quantity", "payment_collections.payments.id"], filters: { id: vend.order_id } })
  await createOrderFulfillmentWorkflow(container).run({ input: { order_id: order.id, location_id: device.stock_location_id, items: order.items.map((i: any) => ({ id: i.id, quantity: Number(i.quantity) })), created_by: `device:${device.id}` } })
  for (const p of order.payment_collections?.flatMap((pc: any) => pc.payments ?? []) ?? []) {
    await capturePaymentGuarded(container, { paymentId: p.id, capturedBy: `device:${device.id}`, entryPoint: "device_dispense", idempotencyKey: `vend:${vend.id}`, tenantId: device.tenant_id })
  }
  await container.resolve(DEVICE_MODULE).updateVendTransactions({ id: vend.id, status: "dispensed" })
  return { vend_id: vend.id, order_id: order.id, status: "dispensed" }
  })
}

/** Dispensing failed: cancel the order, which voids the uncaptured authorization and releases the reservation. */
export async function reportDispenseFailure(container: Container, device: any, vendId: string, reason: string) {
  const first = await vendOf(container, device, vendId)
  if (first.status !== "paid") throw new FouladError("conflict", `Vend is ${first.status}`)
  // Medusa refunds what the order has captured when it cancels: one of the order credit paths (order-credit-lock.ts). The status check, the
  // status write and the cancel run in one lock, against confirmDispensed (which captures under the same lock).
  return withOrderCreditLock(container, device.tenant_id, first.order_id, async () => {
    const vend = await vendOf(container, device, vendId)
    if (vend.status !== "paid") throw new FouladError("conflict", `Vend is ${vend.status}`)
    await assertNoOpenCapture(container, { orderId: vend.order_id })
    await container.resolve(DEVICE_MODULE).updateVendTransactions({ id: vend.id, status: "dispense_failed", failure_reason: reason })
    await cancelOrderWorkflow(container).run({ input: { order_id: vend.order_id, canceled_by: `device:${device.id}` } as any })
    await container.resolve(DEVICE_MODULE).updateVendTransactions({ id: vend.id, status: "refunded" })
    return { vend_id: vend.id, order_id: vend.order_id, status: "refunded", detail: "Authorization voided; customer not charged." }
  })
}

/** Physical count from the machine. Sets platform stock to the counted value and reports discrepancies. */
export async function reconcileStock(container: Container, device: any, counts: { variant_id: string; quantity: number }[]) {
  const query = container.resolve(ContainerRegistrationKeys.QUERY)
  const productIds = await TenantScope.productIds(container, device.tenant_id)
  const { data } = await query.graph({ entity: "variant", fields: ["id", "product_id", "inventory_items.inventory_item_id", "inventory_items.inventory.location_levels.location_id", "inventory_items.inventory.location_levels.stocked_quantity"], filters: { id: counts.map((c) => c.variant_id) } })
  const discrepancies: any[] = []
  for (const c of counts) {
    const v = data.find((d: any) => d.id === c.variant_id)
    if (!v || !productIds.includes(v.product_id)) throw new FouladError("not_found", `Variant ${c.variant_id} not in this business`)
    const itemId = v.inventory_items?.[0]?.inventory_item_id
    const lvl = v.inventory_items?.[0]?.inventory?.location_levels?.find((l: any) => l.location_id === device.stock_location_id)
    const before = lvl ? Number(lvl.stocked_quantity) : 0
    if (lvl) await updateInventoryLevelsWorkflow(container).run({ input: { updates: [{ inventory_item_id: itemId, location_id: device.stock_location_id, stocked_quantity: c.quantity }] } })
    else await createInventoryLevelsWorkflow(container).run({ input: { inventory_levels: [{ inventory_item_id: itemId, location_id: device.stock_location_id, stocked_quantity: c.quantity }] } })
    if (before !== c.quantity) discrepancies.push({ variant_id: c.variant_id, recorded: before, counted: c.quantity, delta: c.quantity - before })
  }
  return { reconciled: counts.length, discrepancies }
}
