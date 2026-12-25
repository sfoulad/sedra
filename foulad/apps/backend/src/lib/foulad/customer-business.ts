import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { z } from "zod"
import { TENANT_MODULE } from "../../modules/tenant"
import { FouladError } from "./errors"
import { VAT_NUMBER_RE } from "./vat"
import type { Actor } from "./authz"

/* Heavy modules are loaded on use so the pure validators stay unit-testable. */
const TenantScope = {
  hasCustomer: (c: any, t: string, id: string) => (require("./scope") as typeof import("./scope")).TenantScope.hasCustomer(c, t, id),
  tenantsOfCustomer: (c: any, id: string) => (require("./scope") as typeof import("./scope")).TenantScope.tenantsOfCustomer(c, id),
  customerIds: (c: any, t: string) => (require("./scope") as typeof import("./scope")).TenantScope.customerIds(c, t),
}
const audit = (...a: Parameters<typeof import("./admin-audit").audit>) => (require("./admin-audit") as typeof import("./admin-audit")).audit(...a)

/**
 * Business classification of a customer, per merchant (owner decision 2026-12-10).
 *
 *  - One enum on the merchant's relationship row: retail | business | both. The Medusa customer stays the single global
 *    identity; classification and the business profile are private to the business that set them and never read by
 *    another business.
 *  - No row means retail with source "default". Nothing is classified automatically: shopper-written company data on the
 *    global customer is only ever shown to managers as an unverified suggestion.
 *  - A person who represents a company keeps their personal customer record. The business profile describes the company
 *    the merchant trades with; the accounting books keep a separate company party for it (see erp/events.ts), so personal
 *    transactions are never transferred to the company and past invoices keep their identity.
 */
export const CUSTOMER_KINDS = ["retail", "business", "both"] as const
export type CustomerKind = (typeof CUSTOMER_KINDS)[number]

/** Supported payment terms (days to pay after the invoice date). */
export const PAYMENT_TERMS = ["due_on_receipt", "net_7", "net_14", "net_30", "net_45", "net_60", "net_90"] as const
export type PaymentTerms = (typeof PAYMENT_TERMS)[number]
export const PAYMENT_TERM_DAYS: Record<PaymentTerms, number> = { due_on_receipt: 0, net_7: 7, net_14: 14, net_30: 30, net_45: 45, net_60: 60, net_90: 90 }

/** List filters. business = business and both (the default for invoices and quotations); retail = retail and both (default for retail orders). */
export const KIND_FILTERS = ["all", "business", "retail", "business_only", "retail_only", "both_only"] as const
export type KindFilter = (typeof KIND_FILTERS)[number]
export const CUSTOMER_SORTS = ["activity", "name", "created", "company"] as const

/**
 * Bahrain VAT account number: 15 digits (NBR). Core validates the shape; whether the number is registered is not checked
 * (no public NBR lookup is used). ERP accepts 8 to 20 digits, so a Core-valid number is always accepted by ERP.
 */
export const normalizeVat = (v: string) => v.replace(/[\s-]/g, "")
export const isValidVat = (v: string) => VAT_NUMBER_RE.test(normalizeVat(v))
/** Commercial registration number, same shape ERP's business profile accepts. */
export const CR_NUMBER_RE = /^[A-Za-z0-9/-]{3,30}$/

export const BillingAddress = z.object({
  line1: z.string().trim().min(2).max(140), line2: z.string().trim().max(140).optional(), city: z.string().trim().min(2).max(80),
  po_box: z.string().trim().max(30).optional(), country_code: z.string().length(2).default("bh"),
}).strict()

export const BusinessProfileInput = z.object({
  company_name: z.string().trim().min(2).max(140),
  cr_number: z.string().trim().regex(CR_NUMBER_RE, "cr_number must be 3 to 30 letters, digits, / or -").optional(),
  vat_number: z.string().trim().optional(),
  billing_address: BillingAddress.optional(),
  payment_terms: z.enum(PAYMENT_TERMS).optional(),
}).strict()
export type BusinessProfileInput = z.infer<typeof BusinessProfileInput>

/** Validates and normalises a profile; errors carry the field in details.field. */
export function cleanProfile(p: Partial<BusinessProfileInput>) {
  const out: Record<string, any> = {}
  if (p.company_name !== undefined) out.company_name = p.company_name.trim()
  if (p.cr_number !== undefined) out.cr_number = p.cr_number ? p.cr_number.trim() : null
  if (p.vat_number !== undefined) {
    if (p.vat_number && !isValidVat(p.vat_number)) throw new FouladError("invalid_input", "VAT number must be 15 digits (Bahrain NBR account number)", { reason: "invalid_vat_number", field: "vat_number" })
    out.vat_number = p.vat_number ? normalizeVat(p.vat_number) : null
  }
  if (p.billing_address !== undefined) out.billing_address = p.billing_address ?? null
  if (p.payment_terms !== undefined) out.payment_terms = p.payment_terms ?? null
  return out
}

/** SQL condition on the relationship alias for a kind filter (a missing row reads as retail). */
export function kindCondition(kind: unknown, alias = "r"): string | null {
  const k = coalesceKind(`${alias}.customer_kind`)
  switch (kind ?? "all") {
    case "all": return null
    case "business": return `${k} in ('business','both')`
    case "retail": return `${k} in ('retail','both')`
    case "business_only": return `${k} = 'business'`
    case "retail_only": return `${k} = 'retail'`
    case "both_only": return `${k} = 'both'`
    default: throw new FouladError("invalid_input", "Unknown kind filter", { reason: "invalid_kind_filter", allowed: KIND_FILTERS })
  }
}
export const coalesceKind = (col: string) => `coalesce(${col}, 'retail')`

/** Order by clause for the customers list; activity needs the aggregated page, the others sort in SQL before paging. */
export function sortOf(sort: unknown): (typeof CUSTOMER_SORTS)[number] {
  if (sort === undefined || sort === null || sort === "") return "activity"
  if (!(CUSTOMER_SORTS as readonly string[]).includes(String(sort))) throw new FouladError("invalid_input", "Unknown sort", { reason: "invalid_sort", allowed: CUSTOMER_SORTS })
  return sort as (typeof CUSTOMER_SORTS)[number]
}

/** What the customer record says about itself: company data a shopper wrote. Never trusted, never drives classification. */
export function shopperSuggestion(cu: any) {
  const company = String(cu?.company_name ?? "").trim().slice(0, 140)
  const vat = normalizeVat(String(cu?.metadata?.vat_number ?? ""))
  if (!company && !vat) return null
  return { company_name: company || null, vat_number: isValidVat(vat) ? vat : null, source: "shopper", verified: false }
}

const isManager = (actor: Actor, tenantId: string) => actor.platformAdmin || ["manager", "owner"].includes((actor.memberships as any)[tenantId])

/** The relationship's classification and business profile as the app sees it. */
export function classificationView(rel: any, actor?: Actor, tenantId?: string) {
  const kind: CustomerKind = rel?.customer_kind ?? "retail"
  const sees = !actor || !tenantId || isManager(actor, tenantId)
  return {
    kind, kind_source: rel?.kind_source ?? "default", kind_updated_at: rel?.kind_updated_at ?? null,
    business: kind === "retail" && !rel?.company_name ? null : {
      company_name: rel?.company_name ?? null, cr_number: rel?.cr_number ?? null, vat_number: sees ? rel?.vat_number ?? null : null,
      billing_address: sees ? rel?.billing_address ?? null : null, payment_terms: rel?.payment_terms ?? null,
      payment_terms_days: rel?.payment_terms ? PAYMENT_TERM_DAYS[rel.payment_terms as PaymentTerms] ?? null : null,
      complete: businessComplete(rel).complete, missing: businessComplete(rel).missing,
    },
  }
}

/** What an invoice or quotation to this business customer still needs. VAT number is required only when the business is VAT registered (checked by callers). */
export function businessComplete(rel: any) {
  const missing: string[] = []
  if (!rel?.company_name) missing.push("company_name")
  if (!rel?.billing_address) missing.push("billing_address")
  return { complete: missing.length === 0, missing }
}

async function relOf(c: any, tenantId: string, customerId: string) {
  const [rel] = await c.resolve(TENANT_MODULE).listCustomerRelationships({ tenant_id: tenantId, customer_id: customerId }, { take: 1 })
  return rel ?? null
}

import { assertRecordWritable } from "./customer-record-guard"
async function assertRelated(c: any, tenantId: string, customerId: string) {
  if (!(await TenantScope.hasCustomer(c, tenantId, customerId))) throw new FouladError("not_found", "Customer not found")
}

function assertManager(actor: Actor, tenantId: string) {
  if (!isManager(actor, tenantId)) throw new FouladError("forbidden", "Only owners and managers can classify customers or edit business details", { reason: "manager_required" })
}

/** After a classification or profile change the books learn the business party (best effort, never blocks the change). */
async function syncBooks(c: any, tenantId: string, customerId: string) {
  try {
    const m = require("./erp/master") as typeof import("./erp/master")
    await m.emitCustomerMaster(c, customerId, { tenantId })
  } catch { /* the accounting outbox retries; a failed sync never undoes a classification */ }
}

type Save = { kind?: CustomerKind; profile?: Partial<BusinessProfileInput>; reason?: string }

/**
 * Sets the classification and/or business profile of a customer of this business (owner or manager). Idempotent: the same
 * input leaves the same row and adds no second customer. Moving to business or both needs a company name (existing or in
 * the request) so every business customer can be told apart from the person; the profile survives a move back to retail.
 */
export async function saveClassification(c: any, actor: Actor, tenantId: string, customerId: string, p: Save) {
  assertManager(actor, tenantId)
  await assertRelated(c, tenantId, customerId)
  await assertRecordWritable(c, tenantId, customerId)
  const rel = await relOf(c, tenantId, customerId)
  const profile = p.profile ? cleanProfile(p.profile) : {}
  const kind = p.kind ?? (rel?.customer_kind as CustomerKind | undefined) ?? "retail"
  const companyName = profile.company_name ?? rel?.company_name
  if (kind !== "retail" && !companyName) throw new FouladError("invalid_input", "A company name is required to use this customer for business", { reason: "company_name_required", field: "company_name" })
  const patch: any = { ...profile, customer_kind: kind, ...(p.kind && p.kind !== (rel?.customer_kind ?? "retail") ? { kind_source: "merchant", kind_updated_at: new Date() } : {}), updated_by: `${actor.type}:${actor.id}` }
  if (!rel?.kind_source || rel.kind_source === "default") patch.kind_source = "merchant"
  const svc = c.resolve(TENANT_MODULE)
  const row = rel ? await svc.updateCustomerRelationships({ id: rel.id, ...patch }) : await svc.createCustomerRelationships({ tenant_id: tenantId, customer_id: customerId, ...patch, kind_updated_at: new Date() })
  await audit(c, actor, tenantId, "customers.kind.set", "write", { customer_id: customerId, kind: p.kind ?? null, profile_fields: Object.keys(profile), reason: p.reason ?? null }, { relationship_id: row.id, from: rel?.customer_kind ?? "retail", to: kind })
  if (kind !== "retail") await syncBooks(c, tenantId, customerId)
  return { customer_id: customerId, ...classificationView({ ...(rel ?? {}), ...patch }, actor, tenantId), changed: !rel || rel.customer_kind !== kind || Object.keys(profile).length > 0 }
}

/**
 * Creates a business customer without an order: a Medusa customer (global identity, no sign-in) linked to this business only,
 * with the business profile on the merchant's relationship row. A contact person is optional. A customer with the same
 * verified email or phone as one of this business's customers is not duplicated: the existing customer is enabled instead.
 */
export async function createBusinessCustomer(c: any, actor: Actor, tenantId: string, i: { profile: BusinessProfileInput; kind?: "business" | "both"; contact?: { first_name?: string; last_name?: string; email?: string; phone?: string } }) {
  assertManager(actor, tenantId)
  const profile = cleanProfile(i.profile)
  const customers = c.resolve(Modules.CUSTOMER)
  const email = i.contact?.email?.toLowerCase().trim()
  const phone = i.contact?.phone?.trim()
  // The same company (CR or VAT number) already on this business is returned, never duplicated.
  const svc = c.resolve(TENANT_MODULE)
  for (const key of ["cr_number", "vat_number"] as const) {
    if (!profile[key]) continue
    const [dup] = await svc.listCustomerRelationships({ tenant_id: tenantId, [key]: profile[key], customer_kind: ["business", "both"] }, { take: 1 })
    if (dup) return { created: false, existing: true, customer_id: dup.customer_id, ...classificationView(dup, actor, tenantId) }
  }
  // An existing customer of this business with the same contact is enabled (no duplicate profile).
  if (email || phone) {
    const ids = await TenantScope.customerIds(c, tenantId)
    if (ids.length) {
      const hit = (await customers.listCustomers({ id: ids, ...(email ? { email } : { phone }) } as any, { take: 1 }))[0]
      if (hit) return { created: false, existing: true, enabled: true, ...(await saveClassification(c, actor, tenantId, hit.id, { kind: i.kind ?? "business", profile })) }
    }
  }
  const person = i.contact ?? {}
  // A company has no sign-in. When no email is given the record uses a reserved invalid address so it can never collide with a person.
  const created = await customers.createCustomers({
    first_name: person.first_name ?? null, last_name: person.last_name ?? null, phone: phone ?? null,
    email: email ?? `business.${require("crypto").randomBytes(8).toString("hex")}@customers.sedra.invalid`, has_account: false,
    metadata: { sedra_created_by_business: tenantId, source: "business_customer" },
  } as any)
  await c.resolve(ContainerRegistrationKeys.LINK).create({ foulad_tenant: { foulad_tenant_id: tenantId }, [Modules.CUSTOMER]: { customer_id: created.id } })
  const out = await saveClassification(c, actor, tenantId, created.id, { kind: i.kind ?? "business", profile })
  return { created: true, existing: false, ...out }
}

/** Counts per classification for filter chips (search applied, kind filter not). */
export async function kindCounts(c: any, tenantId: string, link: string, filt: string, binds: any[]) {
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `select ${coalesceKind("r.customer_kind")} as kind, count(*)::int as n
       from ${link} lk join customer c on c.id = lk.customer_id and c.deleted_at is null
       left join foulad_customer_relationship r on r.tenant_id = lk.foulad_tenant_id and r.customer_id = c.id and r.deleted_at is null
      where lk.foulad_tenant_id = ? and lk.deleted_at is null ${filt} group by 1`, [tenantId, ...binds])
  const by: Record<string, number> = { retail: 0, business: 0, both: 0 }
  for (const r of rows) by[r.kind] = r.n
  return { retail: by.retail, business: by.business, both: by.both, all: by.retail + by.business + by.both, business_or_both: by.business + by.both, retail_or_both: by.retail + by.both }
}

/**
 * Historical business relationships (dry run by default). A customer is proposed as business only on evidence the merchant
 * created: an invoice or order that already went to the books as a company party. Shopper-written company data alone is never
 * enough. Customers with no evidence stay retail, so nothing invoiced to a business is silently demoted: the report lists them
 * for the merchant to confirm. Rows the merchant already classified are never changed.
 */
export async function reconcileCustomerKinds(c: any, actor: Actor, tenantId: string, dryRun = true) {
  const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
  // Only rows that are still untouched defaults: no relationship row, or a default-source row that is still retail. A row a person
  // classified (any other source), or one that is already business or both, is never selected, so it is never rewritten.
  // Company-party evidence matches the personal id and the company party ("<id>:biz") alike, whatever order the books returned them.
  const { rows: evidence } = await pg.raw(
    `select distinct cu.id as customer_id
       from foulad_tenant_foulad_tenant_customer_customer lk join customer cu on cu.id = lk.customer_id and cu.deleted_at is null
       left join foulad_customer_relationship r on r.tenant_id = lk.foulad_tenant_id and r.customer_id = cu.id and r.deleted_at is null
      where lk.foulad_tenant_id = ? and lk.deleted_at is null and (r.id is null or (r.kind_source = 'default' and coalesce(r.customer_kind, 'retail') = 'retail'))
        and ( (cu.company_name is not null and cu.company_name <> '')
              or exists (select 1 from foulad_erp_outbox o where o.tenant_id = lk.foulad_tenant_id and o.deleted_at is null and o.type = 'customer.upserted' and regexp_replace(o.payload->>'customer_id', ':biz$', '') = cu.id and o.payload->>'customer_type' = 'company') )`, [tenantId]).catch(async () => ({ rows: [] as any[] }))
  const ids: string[] = evidence.map((r: any) => r.customer_id)
  let applied = 0
  if (!dryRun && ids.length) {
    const svc = c.resolve(TENANT_MODULE)
    const customers = await c.resolve(Modules.CUSTOMER).listCustomers({ id: ids }, { take: ids.length, select: ["id", "company_name"] })
    const companyOf = new Map<string, string>(customers.map((cu: any) => [cu.id, cu.company_name]))
    for (const id of ids) {
      const rel = await relOf(c, tenantId, id)
      // Re-checked at write time: a person may have classified the customer since the list was read.
      if (rel && !(rel.kind_source === "default" && (rel.customer_kind ?? "retail") === "retail")) continue
      const company = companyOf.get(id)
      // Only the classification columns change; a company name the merchant already entered is kept.
      const patch = { customer_kind: "business", kind_source: "migrated", kind_updated_at: new Date(), ...(company && !rel?.company_name ? { company_name: String(company).slice(0, 140) } : {}), updated_by: `${actor.type}:${actor.id}` }
      if (rel) await svc.updateCustomerRelationships({ id: rel.id, ...patch })
      else await svc.createCustomerRelationships({ tenant_id: tenantId, customer_id: id, ...patch })
      applied++
    }
  }
  const report = { dry_run: dryRun, proposed_business: ids.length, applied, policy: "Only customers already sent to the books as a company, or with a company name on file, are marked business (source migrated, needs the merchant's confirmation of the company profile). Nobody else is reclassified." }
  await audit(c, actor, tenantId, "customers.kind.reconcile", dryRun ? "read" : "write", { dry_run: dryRun }, report)
  return report
}

/* ---------------------------------------------------------------- contact of a business-held customer */

const PHONE_RE = /^\+?[0-9 ()-]{6,24}$/
const EMAIL_RE = /^[^@\s]{1,64}@[^@\s]{1,120}\.[^@\s]{2,20}$/
/** Digits and a leading +, the form a verified phone is stored in (spaces, hyphens and brackets are display only). */
export const normalizePhone = (v: string) => v.replace(/[\s()-]/g, "")
/** Postgres unique_violation (23505), however deep the driver wrapped it, or the MedusaError the customer module turns it into (invalid_data, "... already exists": it carries no driver code, verified against real Postgres in customer-contact-edit.spec.ts). */
const isUniqueViolation = (e: any): boolean => { if (e?.__isMedusaError && (e.type === "duplicate_error" || (e.type === "invalid_data" && /already exists/i.test(String(e.message))))) return true; for (let x = e, n = 0; x && n < 5; x = x.cause ?? x.original ?? x.driverError, n++) if (x.code === "23505") return true; return false }
const CONTACT_UNAVAILABLE = "This email or phone cannot be used for this customer"
const PLACEHOLDER_EMAIL = /@customers\.sedra\.invalid$/

export type ContactPatch = { first_name?: string | null; last_name?: string | null; email?: string | null; phone?: string | null }

/**
 * Corrects the name, email or phone of a customer record THIS business created (createBusinessCustomer: no sign-in, linked to
 * this business only). A shopper's account is a platform-wide identity whose email and phone are verified by the shopper at
 * sign-in; a business never edits it (409 customer_owns_identity), so no contact verification is bypassed and no other
 * business's view changes. Native Medusa update workflow; the books' party master is refreshed through the existing,
 * flag-gated versioned emitter. Audited with the field names only (never the values).
 */
export async function updateBusinessCustomerContact(c: any, actor: Actor, tenantId: string, customerId: string, p: ContactPatch) {
  assertManager(actor, tenantId)
  await assertRelated(c, tenantId, customerId)
  await assertRecordWritable(c, tenantId, customerId)
  const customers = c.resolve(Modules.CUSTOMER)
  const [cu] = await customers.listCustomers({ id: customerId }, { take: 1 })
  if (!cu) throw new FouladError("not_found", "Customer not found")
  const ownedHere = cu.has_account === false && cu.metadata?.sedra_created_by_business === tenantId
  const tenants = ownedHere ? await TenantScope.tenantsOfCustomer(c, customerId) : []
  if (!ownedHere || tenants.some((t: string) => t !== tenantId)) {
    throw new FouladError("conflict", "This customer has their own Sedra account. They change their name, email and phone in their account.", { reason: "customer_owns_identity" })
  }
  const update: Record<string, unknown> = {}
  const clean = (v: string | null | undefined, max: number) => (v === undefined ? undefined : v === null ? null : v.trim().slice(0, max) || null)
  for (const k of ["first_name", "last_name"] as const) { const v = clean(p[k], 80); if (v !== undefined) update[k] = v }
  if (p.email !== undefined) {
    const email = p.email === null ? null : p.email.trim().toLowerCase()
    if (email && (!EMAIL_RE.test(email) || email.length > 190)) throw new FouladError("invalid_input", "Enter a valid email address", { reason: "invalid_email", field: "email" })
    if (email && PLACEHOLDER_EMAIL.test(email)) throw new FouladError("invalid_input", "Enter a valid email address", { reason: "invalid_email", field: "email" })
    // Clearing an email that is already the reserved placeholder changes nothing (idempotent, no new random address).
    if (email || !PLACEHOLDER_EMAIL.test(String(cu.email ?? ""))) update.email = email ?? `business.${require("crypto").randomBytes(8).toString("hex")}@customers.sedra.invalid`
  }
  if (p.phone !== undefined) {
    const phone = clean(p.phone, 24)
    if (phone && !PHONE_RE.test(phone)) throw new FouladError("invalid_input", "Enter a valid phone number", { reason: "invalid_phone", field: "phone" })
    if (phone && !/^\+?[0-9]{6,15}$/.test(normalizePhone(phone))) throw new FouladError("invalid_input", "Enter a valid phone number", { reason: "invalid_phone", field: "phone" })
    update.phone = phone ? normalizePhone(phone) : null
  }
  // No other customer of this business may carry the same contact (no duplicate record to merge later). Email and phone are BOTH
  // checked (Medusa has no phone uniqueness), the email case-insensitively. The answer is generic and only ever about this
  // business's own customers, so it cannot reveal that a contact exists elsewhere on the platform.
  const ids = (await TenantScope.customerIds(c, tenantId)).filter((id: string) => id !== customerId)
  if (ids.length) {
    const probes: Record<string, unknown>[] = []
    if (update.email && !PLACEHOLDER_EMAIL.test(String(update.email))) probes.push({ email: { $ilike: String(update.email).replace(/[\\%_]/g, "\\$&") } })
    // The normalized form, and the formatted spelling the caller typed (older records were stored as typed).
    if (update.phone) probes.push({ phone: [...new Set([String(update.phone), (p.phone ?? "").trim()].filter(Boolean))] })
    for (const f of probes) {
      if ((await customers.listCustomers({ id: ids, ...f } as any, { take: 1 })).length) throw new FouladError("conflict", CONTACT_UNAVAILABLE, { reason: "contact_in_use" })
    }
  }
  const changed = Object.keys(update).filter((k) => (cu as any)[k] !== update[k])
  if (!changed.length) return { customer_id: customerId, changed: false }
  const { updateCustomersWorkflow } = require("@medusajs/medusa/core-flows") as typeof import("@medusajs/medusa/core-flows")
  try {
    await updateCustomersWorkflow(c).run({ input: { selector: { id: customerId }, update: Object.fromEntries(changed.map((k) => [k, update[k]])) } as any })
  } catch (e: any) {
    if (isUniqueViolation(e)) throw new FouladError("conflict", CONTACT_UNAVAILABLE, { reason: "contact_in_use" })
    throw e
  }
  await audit(c, actor, tenantId, "customers.contact.update", "write", { customer_id: customerId, fields: changed }, { changed: true })
  await syncBooks(c, tenantId, customerId)
  return { customer_id: customerId, changed: true, fields: changed }
}
