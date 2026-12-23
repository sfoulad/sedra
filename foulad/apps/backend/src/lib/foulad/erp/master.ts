import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { ERP_MODULE } from "../../../modules/erp"
import { TENANT_MODULE } from "../../../modules/tenant"
import { TenantScope } from "../scope"
import { resolveProfile } from "../business-profile"
import { vatRegistrationOf } from "../vat"
import { erpBusinessOf } from "./business"
import { branchAddressOf } from "./address"
import {
  buildCustomerEvent, buildBusinessPartyEvent, businessPartyEnabled, businessPartyId, buildDeliveryItemEvent, contentHash, buildProductEvent, buildProfile, customerEventId, productEventId, profileEventId, DELIVERY_SKU,
  type Built, type ErpEventType, type ProfileInput,
} from "./events"
import { enqueueErpEvent, erpEligible, erpSyncEnabled, type ErpActor } from "./outbox"
import { settleDeterministic, type EnqueueSettled } from "./enqueue-settle"

/**
 * Master data for the ERP ledger (PR #10): the merchant profile, customers and products (one item per variant, keyed by
 * its sku), plus the delivery service item. Core owns this data; ERP keeps accounting records linked to the Sedra ids.
 *
 * Change detection without a second table: the latest outbox row of a (type, source) carries the content hash and the
 * monotonic `version` ERP gates on. An unchanged record never emits again; a changed one emits version + 1 with a
 * deterministic id, so a retry or a duplicate subscriber call returns the existing row. Two writers racing on the same
 * next version lose on the unique event id and the loser re-reads and retries (at most three times).
 *
 * Master data is only emitted for a business that already has an ERP row (it asked for a ledger through its first
 * financial fact or `settings.erp_profile.auto_provision`), so the catalogue of an unrelated test business is never
 * pushed. The first `seedMasterData` after provisioning sends the whole current state.
 */
const svc = (c: any) => c.resolve(ERP_MODULE)
const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
const SYSTEM: ErpActor = { type: "system", id: null, correlation_id: null }

export type MasterResult = EnqueueSettled | { status: "unchanged"; row: any } | { status: "skipped"; reason: string }

const versionOf = (row: any): number => Number(row?.payload?.version ?? row?.payload?.profile?.version ?? 0)

async function latest(c: any, tenantId: string, type: ErpEventType, sourceId: string) {
  const [row] = await svc(c).listErpOutboxEvents({ tenant_id: tenantId, type, source_id: sourceId }, { take: 1, order: { created_at: "DESC" } })
  return row ?? null
}

/** Whether this business has asked for an ERP ledger (a row exists). Master data of other businesses is never pushed. */
async function wantsLedger(c: any, tenantId: string) {
  return !!(await erpBusinessOf(c, tenantId))
}

async function emitVersioned(
  c: any, tenantId: string, type: ErpEventType, sourceId: string, build: (version: number) => Built<any>, first: number, env: NodeJS.ProcessEnv, actor: ErpActor,
): Promise<MasterResult> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const prev = await latest(c, tenantId, type, sourceId)
    const version = Math.max(versionOf(prev) + 1, first)
    const built = build(version)
    if (!built.ok) return prev && prev.status === "failed_permanent" && prev.last_error_reason === built.reason ? { status: "unchanged", row: prev } : enqueueFailure(c, tenantId, type, sourceId, built.reason, actor, env)
    const hash = contentHash(built.event)
    if (prev && prev.meta?.content_hash === hash) return { status: "unchanged", row: prev }
    const r = await enqueueErpEvent(c, { tenantId, type, eventId: String(built.event.event_id), sourceId, event: built.event, actor, meta: { content_hash: hash } }, env)
    // This version is already taken by a row with other content (refused: held, sent or applied under this id): take the next version, never rewrite it.
    if (r.status === "refused") continue
    if (r.status !== "exists") return r
    // Someone else wrote this version first: if it is the same content we are done, otherwise take the next version.
    if (r.row.meta?.content_hash === hash) return { status: "unchanged", row: r.row }
  }
  return { status: "skipped", reason: "version_conflict" }
}

async function enqueueFailure(c: any, tenantId: string, type: ErpEventType, sourceId: string, reason: string, actor: ErpActor, env: NodeJS.ProcessEnv): Promise<MasterResult> {
  const id = `${type.split(".")[0].slice(0, 4)}_${sourceId}:unbuildable`
  return settleDeterministic(c, await enqueueErpEvent(c, { tenantId, type, eventId: id.slice(0, 96), sourceId, event: null, failure: reason, actor }, env), "master unbuildable")
}

export async function emitProductMaster(c: any, productId: string, opts: { env?: NodeJS.ProcessEnv; actor?: ErpActor; requireLedger?: boolean } = {}): Promise<MasterResult[]> {
  const env = opts.env ?? process.env
  if (!erpSyncEnabled(env)) return [{ status: "skipped", reason: "disabled" }]
  const tenantId = await TenantScope.tenantOfProduct(c, productId)
  if (!tenantId) return [{ status: "skipped", reason: "no_tenant" }]
  const gate = await erpEligible(c, tenantId, env)
  if (!gate.ok) return [{ status: "skipped", reason: gate.reason }]
  if (opts.requireLedger !== false && !(await wantsLedger(c, tenantId))) return [{ status: "skipped", reason: "no_ledger_requested" }]
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [product] } = await query.graph({
    entity: "product", fields: ["id", "title", "metadata", "categories.name", "variants.id", "variants.sku", "variants.title", "variants.manage_inventory"], filters: { id: productId },
  })
  if (!product) return [{ status: "skipped", reason: "product_not_found" }]
  const out: MasterResult[] = []
  for (const v of product.variants ?? []) out.push(await emitVersioned(c, tenantId, "product.upserted", v.id, (n) => buildProductEvent(product, v, n), 1, env, opts.actor ?? SYSTEM))
  return out
}

/** The tenant a Medusa customer is linked to (null when none). */
export async function tenantOfCustomer(c: any, customerId: string): Promise<string | null> {
  const { rows } = await pg(c).raw(`select foulad_tenant_id from foulad_tenant_foulad_tenant_customer_customer where customer_id = ? and deleted_at is null limit 1`, [customerId])
  return rows[0]?.foulad_tenant_id ?? null
}

export async function emitCustomerMaster(c: any, customerId: string, opts: { env?: NodeJS.ProcessEnv; actor?: ErpActor; requireLedger?: boolean; tenantId?: string } = {}): Promise<MasterResult> {
  const env = opts.env ?? process.env
  if (!erpSyncEnabled(env)) return { status: "skipped", reason: "disabled" }
  const tenantId = opts.tenantId ?? (await tenantOfCustomer(c, customerId))
  if (!tenantId) return { status: "skipped", reason: "no_tenant" }
  const gate = await erpEligible(c, tenantId, env)
  if (!gate.ok) return { status: "skipped", reason: gate.reason }
  if (opts.requireLedger !== false && !(await wantsLedger(c, tenantId))) return { status: "skipped", reason: "no_ledger_requested" }
  const query = c.resolve(ContainerRegistrationKeys.QUERY)
  const { data: [customer] } = await query.graph({
    entity: "customer", fields: ["id", "first_name", "last_name", "company_name", "metadata", "addresses.is_default_billing", "addresses.address_1", "addresses.address_2", "addresses.city", "addresses.postal_code"], filters: { id: customerId },
  })
  if (!customer) return { status: "skipped", reason: "customer_not_found" }
  const personal = await emitVersioned(c, tenantId, "customer.upserted", customerId, (n) => buildCustomerEvent(customer, n), 1, env, opts.actor ?? SYSTEM)
  // A customer enabled for business use also gets a separate company party (never a retype of the personal one).
  if (businessPartyEnabled(env)) {
    const [rel] = await c.resolve(TENANT_MODULE).listCustomerRelationships({ tenant_id: tenantId, customer_id: customerId }, { take: 1 })
    if (rel && rel.customer_kind !== "retail" && rel.company_name) {
      await emitVersioned(c, tenantId, "customer.upserted", businessPartyId(customerId), (n) => buildBusinessPartyEvent(customerId, rel, n), 1, env, opts.actor ?? SYSTEM)
    }
  }
  return personal
}

/** The delivery service item every invoice with a delivery charge uses. */
export async function emitDeliveryItem(c: any, tenantId: string, env: NodeJS.ProcessEnv = process.env): Promise<MasterResult> {
  return emitVersioned(c, tenantId, "product.upserted", "delivery", (n) => ({ ok: true, event: buildDeliveryItemEvent(n), core: undefined }), 1, env, SYSTEM)
}

/** The profile as ERP wants it, from Core's resolved business profile and the tenant record. */
export async function profileInputOf(c: any, tenantId: string, tenant?: any): Promise<ProfileInput> {
  const t = tenant ?? (await c.resolve(TENANT_MODULE).retrieveTenant(tenantId))
  const p = await resolveProfile(c, tenantId, { tenant: t })
  const addr = p.registered_address.value ?? p.contact.address.value ?? null
  // The city and, when the profile has no address text, the street line come from the structured branch address a person
  // set (address.ts). A source that is not there stays null: the merchant is asked for it (setup status), nothing is invented.
  const branch = await branchAddressOf(c, tenantId)
  return {
    tenant: { name: t.name, settings: typeof t.settings === "string" ? JSON.parse(t.settings) : t.settings },
    vat: vatRegistrationOf(t),
    names: { legal_en: p.legal_name.value?.en ?? null, legal_ar: p.legal_name.value?.ar ?? null, trading_en: p.trading_name.value?.en ?? null, trading_ar: p.trading_name.value?.ar ?? null },
    cr_number: p.cr_number.value ?? null,
    address: { line1: addr?.en ?? addr?.ar ?? branch?.line1 ?? null, city: branch?.city ?? null, po_box: null },
    phone: p.contact.phone.value ?? null,
    email: p.contact.email.value ?? null,
  }
}

/** profile.updated when the profile changed since the last one sent (the first one after provisioning is version 2: provisioning itself applied version 1). */
export async function emitProfileMaster(c: any, tenantId: string, opts: { env?: NodeJS.ProcessEnv; actor?: ErpActor } = {}): Promise<MasterResult> {
  const env = opts.env ?? process.env
  const gate = await erpEligible(c, tenantId, env)
  if (!gate.ok) return { status: "skipped", reason: gate.reason }
  const biz = await erpBusinessOf(c, tenantId)
  if (!biz) return { status: "skipped", reason: "no_ledger_requested" }
  const input = await profileInputOf(c, tenantId, gate.tenant)
  const built = (n: number): Built<any> => {
    const r = buildProfile(input, n)
    return r.ok ? { ok: true, event: { type: "profile.updated", event_id: profileEventId(biz.erp_business_id, n), profile: r.profile }, core: undefined } : { ok: false, reason: "invalid_input" }
  }
  return emitVersioned(c, tenantId, "profile.updated", biz.erp_business_id, built, 2, env, opts.actor ?? SYSTEM)
}

/**
 * Everything the invoice of an order needs to exist in ERP first: the customer, an item per line variant and the delivery
 * item. Returns the ids the invoice must wait for (the latest row of each, applied or still queued).
 */
export async function ensureOrderMaster(c: any, tenantId: string, order: any, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const deps: string[] = []
  const add = (r: MasterResult | MasterResult[]) => {
    for (const x of Array.isArray(r) ? r : [r]) {
      if ("row" in x && x.row?.status !== "failed_permanent") deps.push(x.row.event_id)
    }
  }
  if (order.customer_id) add(await emitCustomerMaster(c, String(order.customer_id), { env, tenantId, requireLedger: false }))
  const productIds = new Set<string>()
  if ((order.shipping_methods ?? []).length) add(await emitDeliveryItem(c, tenantId, env))
  for (const i of order.items ?? []) if (i.product_id) productIds.add(String(i.product_id))
  for (const pid of productIds) add(await emitProductMaster(c, pid, { env, requireLedger: false }))
  return [...new Set(deps)]
}

/** The line products of an order that belong to another business than the order's (a marketplace order: vendor items). */
export async function foreignProductsOf(c: any, tenantId: string, order: any): Promise<string[]> {
  const out: string[] = []
  const ids = new Set<string>((order.items ?? []).filter((i: any) => i.product_id).map((i: any) => String(i.product_id)))
  for (const pid of ids) {
    const owner = await TenantScope.tenantOfProduct(c, pid)
    if (owner && owner !== tenantId) out.push(pid)
  }
  return out
}

/** Sends the current profile, the delivery item, every product and every customer of the business (idempotent: unchanged records add nothing). */
export async function seedMasterData(c: any, tenantId: string, env: NodeJS.ProcessEnv = process.env, opts: { max?: number } = {}) {
  const out = { profile: 0, products: 0, customers: 0, unchanged: 0, skipped: 0 }
  const tally = (r: MasterResult, kind: "profile" | "products" | "customers") => {
    if (r.status === "created") out[kind] += 1
    else if (r.status === "unchanged" || r.status === "exists") out.unchanged += 1
    else out.skipped += 1
  }
  tally(await emitProfileMaster(c, tenantId, { env }), "profile")
  await emitDeliveryItem(c, tenantId, env)
  const max = opts.max ?? 2000
  for (const pid of (await TenantScope.productIds(c, tenantId)).slice(0, max)) for (const r of await emitProductMaster(c, pid, { env })) tally(r, "products")
  for (const cid of (await TenantScope.customerIds(c, tenantId)).slice(0, max)) tally(await emitCustomerMaster(c, cid, { env, tenantId }), "customers")
  return out
}

export { DELIVERY_SKU, customerEventId, productEventId, contentHash }
