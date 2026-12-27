import crypto from "crypto"
import { ContainerRegistrationKeys, Modules, generateJwtToken } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../../modules/tenant"
import { WEBSITE_MODULE } from "../../modules/website"
import { FouladError } from "./errors"
import { TenantScope } from "./scope"
import { audit, auditInTransaction, auditStrict } from "./admin-audit"
import { resolveAddress } from "./website-address"
import type { Actor } from "./authz"
import { isLocalDevelopment } from "./runtime-env"
import { AMR_OF, assertCustomerTokenCurrent, assertHandoffCurrent } from "./customer-auth"
import { jwtExpiresIn } from "./customer-session"
import { customerAuthV2 } from "./customer-auth-v2"
import { assertQaCustomerAllowed } from "./qa-customer"
import { testEmailSql } from "./test-accounts"
import { testBusinessSql } from "./test-business"
import { classificationView, kindCondition, kindCounts, shopperSuggestion, sortOf } from "./customer-business"
import { SERVING_FILTER, isPlatformHost } from "./custom-domain-policy"

/**
 * Central Sedra customers. One platform-wide identity: the Medusa customer (registered = has_account, signs in with
 * Medusa's customer auth; guest records are created by guest checkouts). Business relationships are the
 * tenant-customer link plus an optional foulad_customer_relationship row for merchant-only data (notes, consent).
 * A customer of five businesses is one customer with five relationships. Merchants only ever see customers linked
 * to them, with their own orders and bookings; platform administrators see the directory (audited).
 * Records are never merged by name or unverified email: guest records stay separate (see docs/customers.md).
 */
type C = any
const pg = (c: C) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
const LINK = "foulad_tenant_foulad_tenant_customer_customer"
const LATEST_SUMMARY = `(select distinct on (order_id) order_id, totals from order_summary where deleted_at is null order by order_id, version desc)`
const ORDER_TOTAL = `coalesce((s.totals->'raw_current_order_total'->>'value')::numeric, 0)`
const SC_LINK = "foulad_tenant_foulad_tenant_sales_channel_sales_channel"

export const maskEmail = (e?: string | null) => (e ? e.replace(/^(.)[^@]*(@.*)$/, "$1***$2") : null)
export const maskPhone = (p?: string | null) => (p ? p.replace(/.(?=.{3})/g, "*") : null)
const cursorOf = (q: any) => {
  const off = q.cursor ? Number(Buffer.from(String(q.cursor), "base64url").toString()) : 0
  if (!Number.isInteger(off) || off < 0) throw new FouladError("invalid_input", "Invalid cursor")
  return off
}
const next = (off: number, n: number, count: number) => (off + n < count ? Buffer.from(String(off + n)).toString("base64url") : null)
// Wildcards are escaped, not removed: removing "_" made an email such as a_b@example.com unfindable.
const like = (q?: string) => (q ? `%${String(q).slice(0, 80).replace(/[%_\\]/g, "\\$&")}%` : null)
const visibleEmail = (e?: string | null) => (e && !e.endsWith(".sedra.invalid") ? e : null)

/* ---------------------------------------------------------------- platform directory (super admin) */

export async function platformCustomers(c: C, q: Record<string, any>) {
  const limit = Math.min(Math.max(Number(q.limit ?? 50) || 50, 1), 100)
  const off = cursorOf(q)
  const l = like(q.q)
  const account = q.account === "guest" ? "and c.has_account = false" : q.account === "all" ? "" : "and c.has_account = true"
  // QA identities are not customers: hidden from the directory and its totals unless include_test=1 asks for them (they
  // are then labelled). A QA identity is a reserved test email or a customer whose every business relationship is with a
  // test business (e.g. qa-shop, qa-market). Customer metadata is never trusted here: shoppers can write their own
  // metadata through the Store API, so a metadata flag could hide a real customer. Relationships with test businesses
  // are not counted.
  const includeTest = q.include_test === "1" || q.include_test === "true" || q.include_test === true
  const isTest = (a: string) => `(${testEmailSql(`${a}.email`)}
    or (exists (select 1 from ${LINK} lq where lq.customer_id = ${a}.id and lq.deleted_at is null)
        and not exists (select 1 from ${LINK} lq join foulad_tenant tq on tq.id = lq.foulad_tenant_id where lq.customer_id = ${a}.id and lq.deleted_at is null and not ${testBusinessSql("tq")})))`
  const notTest = `not ${isTest("c")}`
  const where = `c.deleted_at is null ${account} ${includeTest ? "" : `and ${notTest}`} ${l ? "and (c.email ilike ? or c.first_name ilike ? or c.last_name ilike ? or c.phone ilike ?)" : ""}`
  const binds = l ? [l, l, l, l] : []
  const [{ rows }, { rows: [cnt] }, { rows: [tot] }] = await Promise.all([
    pg(c).raw(`select c.id, c.first_name, c.last_name, c.email, c.phone, c.has_account, c.created_at,
                      (select count(distinct l.foulad_tenant_id)::int from ${LINK} l where l.customer_id = c.id and l.deleted_at is null) as businesses_count,
                      ${isTest("c")} as is_test
                 from customer c where ${where} order by c.created_at desc, c.id limit ? offset ?`, [...binds, limit, off]),
    pg(c).raw(`select count(*)::int as n from customer c where ${where}`, binds),
    pg(c).raw(`select count(*) filter (where c.has_account and ${notTest})::int as registered, count(*) filter (where not c.has_account and ${notTest})::int as guests,
                      count(*) filter (where ${isTest("c")})::int as test_identities,
                      (select count(*)::int from ${LINK} lr join customer cr on cr.id = lr.customer_id join foulad_tenant tr on tr.id = lr.foulad_tenant_id
                        where lr.deleted_at is null and not ${isTest("cr")} and not ${testBusinessSql("tr")}) as relationships
                 from customer c where c.deleted_at is null`),
  ])
  return {
    customers: rows.map((r: any) => ({ id: r.id, first_name: r.first_name, last_name: r.last_name, full_name: [r.first_name, r.last_name].filter(Boolean).join(" ") || null, email: visibleEmail(r.email), phone: r.phone, account_type: r.has_account ? "registered" : "guest", has_account: r.has_account, created_at: r.created_at, businesses_count: r.businesses_count, is_test_identity: r.is_test === true })),
    count: cnt.n, next_cursor: next(off, rows.length, cnt.n),
    totals: {
      unique_registered_customers: tot.registered, guest_records: tot.guests, business_relationships: tot.relationships,
      excluded_test_identities: tot.test_identities,
      note: "unique_registered_customers counts platform accounts once; business_relationships counts each customer once per business. QA test identities (reserved test email, QA flag, or customers of test businesses only) and test businesses are excluded.",
    },
  }
}

/** Activity of one customer per business: counts and dates only (no amounts, notes or order details). */
async function activityByBusiness(c: C, customerId: string, tenantId?: string) {
  const { rows } = await pg(c).raw(
    `with rel as (select foulad_tenant_id as tenant_id from ${LINK} where customer_id = ? and deleted_at is null ${tenantId ? "and foulad_tenant_id = ?" : ""}),
          ord as (select l.foulad_tenant_id as tenant_id, count(*)::int as n, min(o.created_at) as first_at, max(o.created_at) as last_at
                    from "order" o join ${SC_LINK} l on l.sales_channel_id = o.sales_channel_id and l.deleted_at is null
                   where o.customer_id = ? and o.deleted_at is null and o.is_draft_order = false group by 1),
          bk as (select tenant_id, count(*)::int as n, min(starts_at) as first_at, max(starts_at) as last_at
                   from foulad_booking where customer_id = ? and deleted_at is null and status not in ('hold','expired') group by 1)
     select t.id as tenant_id, t.handle, t.name, coalesce(ord.n, 0) as orders_count, coalesce(bk.n, 0) as reservations_count,
            least(ord.first_at, bk.first_at) as first_activity_at, greatest(ord.last_at, bk.last_at) as last_activity_at
       from rel join foulad_tenant t on t.id = rel.tenant_id left join ord on ord.tenant_id = rel.tenant_id left join bk on bk.tenant_id = rel.tenant_id
      order by last_activity_at desc nulls last`,
    [customerId, ...(tenantId ? [tenantId] : []), customerId, customerId]
  )
  return rows
}

export async function platformCustomer(c: C, actor: Actor, id: string) {
  const cust = await c.resolve(Modules.CUSTOMER).listCustomers({ id }, { take: 1 })
  if (!cust[0]) throw new FouladError("not_found", "Customer not found")
  const cu = cust[0]
  const { rows: auth } = await pg(c).raw(
    `select pi.provider, pi.created_at from provider_identity pi join auth_identity ai on ai.id = pi.auth_identity_id
      where ai.deleted_at is null and pi.deleted_at is null and ai.app_metadata->>'customer_id' = ?`, [cu.id])
  const businesses = await activityByBusiness(c, cu.id)
  await audit(c, actor, null, "admin.customers.view", "read", { customer_id: cu.id }, { businesses: businesses.length })
  return {
    customer: {
      id: cu.id, first_name: cu.first_name, last_name: cu.last_name, email: visibleEmail(cu.email), email_verified: false, phone: cu.phone, phone_verified: false,
      account_type: cu.has_account ? "registered" : "guest", account_status: cu.metadata?.sedra_erased_at ? "erased" : "active", created_at: cu.created_at,
      sign_in_methods: auth.map((a: any) => ({ provider: a.provider === "emailpass" ? "email_password" : a.provider, linked_at: a.created_at })),
    },
    businesses,
    businesses_count: businesses.length,
    note: "Counts and dates only. Business notes, order contents and payments stay with each business.",
  }
}

/* ---------------------------------------------------------------- business directory (merchant or super admin) */

export const canSeeContact = (actor: Actor, tenantId: string) => actor.platformAdmin || ["manager", "owner"].includes((actor.memberships as any)?.[tenantId])

export async function businessCustomers(c: C, actor: Actor, tenantId: string, q: Record<string, any>) {
  const limit = Math.min(Math.max(Number(q.limit ?? 50) || 50, 1), 100)
  const off = cursorOf(q)
  const l = like(q.q)
  // Searching also matches the merchant's company name, CR and VAT number (business customers are found by company).
  // A role that sees a value masked must not learn it piece by piece from matches: phone and VAT number do not match for
  // it, and email and last name match only when the whole value is entered (case-insensitive).
  const full = canSeeContact(actor, tenantId)
  const cols = ["c.email", "c.first_name", "c.last_name", "r.company_name", "r.cr_number", ...(full ? ["c.phone", "r.vat_number"] : [])]
  const filt = l ? `and (${cols.map((col) => `${col} ilike ?`).join(" or ")})` : ""
  const kindSql = kindCondition(q.kind)
  const sort = sortOf(q.sort)
  const join = `left join foulad_customer_relationship r on r.tenant_id = lk.foulad_tenant_id and r.customer_id = c.id and r.deleted_at is null`
  const base = `from ${LINK} lk join customer c on c.id = lk.customer_id and c.deleted_at is null ${join} where lk.foulad_tenant_id = ? and lk.deleted_at is null ${filt} ${kindSql ? `and ${kindSql}` : ""}`
  const whole = l?.slice(1, -1) // the same escaped text without the surrounding wildcards
  const likeBinds = l ? cols.map((col) => (!full && (col === "c.email" || col === "c.last_name") ? whole! : l)) : []
  const binds = [tenantId, ...likeBinds]
  // Name, created and company sorts page in SQL first (so only the page is aggregated); activity sorts the aggregated set.
  // Name order follows what the role is shown (last initial and masked email), so positions say nothing more.
  const lastSql = full ? "c.last_name" : "left(c.last_name, 1)"
  const emailSql = full ? "c.email" : "regexp_replace(c.email, '^(.)[^@]*(@.*)$', '\\1***\\2')"
  const presort = sort === "name" ? `order by lower(coalesce(r.company_name, nullif(trim(coalesce(c.first_name,'') || ' ' || coalesce(${lastSql},'')), ''), ${emailSql})), c.id` : sort === "company" ? `order by lower(r.company_name) nulls last, c.id` : sort === "created" ? `order by c.created_at desc, c.id` : ""
  const paged = presort ? `${presort} limit ${limit} offset ${off}` : ""
  const finalOrder = presort ? `order by p.ord` : `order by last_activity_at desc nulls last, p.created_at desc, p.id limit ? offset ?`
  const { rows } = await pg(c).raw(
    `with page as (select c.id, c.first_name, c.last_name, c.email, c.phone, c.has_account, c.created_at, c.company_name as shopper_company, c.metadata as shopper_metadata, lk.created_at as related_at,
                          r.customer_kind, r.kind_source, r.kind_updated_at, r.company_name, r.cr_number, r.vat_number, r.billing_address, r.payment_terms,
                          row_number() over (${presort || "order by c.id"})::int as ord ${base} ${paged}),
          ord as (select o.customer_id, o.currency_code, count(*)::int as n, sum(${ORDER_TOTAL})::text as total, min(o.created_at) as first_at, max(o.created_at) as last_at
                    from "order" o join ${LATEST_SUMMARY} s on s.order_id = o.id join ${SC_LINK} l on l.sales_channel_id = o.sales_channel_id and l.deleted_at is null and l.foulad_tenant_id = ?
                   where o.customer_id in (select id from page) and o.deleted_at is null and o.is_draft_order = false and o.status <> 'canceled' group by 1, 2),
          bk as (select customer_id, count(*)::int as n, min(starts_at) as first_at, max(starts_at) as last_at from foulad_booking
                   where tenant_id = ? and customer_id in (select id from page) and deleted_at is null and status not in ('hold','expired') group by 1)
     select p.*, coalesce((select sum(n) from ord where ord.customer_id = p.id), 0)::int as orders_count,
            coalesce(bk.n, 0) as reservations_count,
            coalesce((select json_agg(json_build_object('currency_code', currency_code, 'amount', total)) from ord where ord.customer_id = p.id), '[]'::json) as total_spent,
            least((select min(first_at) from ord where ord.customer_id = p.id), bk.first_at, p.related_at) as first_activity_at,
            greatest((select max(last_at) from ord where ord.customer_id = p.id), bk.last_at) as last_activity_at,
            r.marketing_consent, r.status as relationship_status
       from page p left join bk on bk.customer_id = p.id
       left join foulad_customer_relationship r on r.tenant_id = ? and r.customer_id = p.id and r.deleted_at is null
      ${finalOrder}`,
    [...binds, tenantId, tenantId, tenantId, ...(presort ? [] : [limit, off])]
  )
  const { rows: [cnt] } = await pg(c).raw(`select count(*)::int as n ${base}`, binds)
  return {
    customers: rows.map((r: any) => ({
      id: r.id, first_name: r.first_name, last_name: full ? r.last_name : r.last_name ? `${r.last_name[0]}.` : null,
      email: full ? visibleEmail(r.email) : maskEmail(visibleEmail(r.email)), phone: full ? r.phone : maskPhone(r.phone), contact_masked: !full,
      account_type: r.has_account ? "registered" : "guest", created_at: r.created_at, orders_count: r.orders_count, reservations_count: r.reservations_count,
      total_spent: r.total_spent, first_activity_at: r.first_activity_at, last_activity_at: r.last_activity_at,
      marketing_consent: r.marketing_consent ?? false, relationship_status: r.relationship_status ?? "active",
      ...classificationView(r, actor, tenantId),
      // Company details the shopper wrote on their own record: unverified, shown to managers only, never used as the classification.
      ...(full && (r.customer_kind ?? "retail") === "retail" ? { business_suggestion: shopperSuggestion({ company_name: r.shopper_company, metadata: r.shopper_metadata }) } : {}),
    })),
    count: cnt.n, next_cursor: next(off, rows.length, cnt.n), kind: q.kind ?? "all", sort,
    counts: await kindCounts(c, tenantId, LINK, filt, likeBinds),
    note: "total_spent sums non-canceled order totals per currency (decimal strings), before refunds; it is merchant sales, not payments collected. kind=business returns business and both; kind=retail returns retail and both; a customer with no classification is retail.",
  }
}

export async function assertRelated(c: C, tenantId: string, customerId: string) {
  if (!(await TenantScope.hasCustomer(c, tenantId, customerId))) throw new FouladError("not_found", "Customer not found")
}

export async function businessCustomer(c: C, actor: Actor, tenantId: string, customerId: string) {
  await assertRelated(c, tenantId, customerId)
  const [cu] = await c.resolve(Modules.CUSTOMER).listCustomers({ id: customerId }, { take: 1 })
  if (!cu) throw new FouladError("not_found", "Customer not found")
  const full = canSeeContact(actor, tenantId)
  const { rows: orders } = await pg(c).raw(
    `select o.id, o.display_id, o.status, o.currency_code, o.created_at, ${ORDER_TOTAL}::text as total
       from "order" o join ${LATEST_SUMMARY} s on s.order_id = o.id join ${SC_LINK} l on l.sales_channel_id = o.sales_channel_id and l.deleted_at is null and l.foulad_tenant_id = ?
      where o.customer_id = ? and o.deleted_at is null and o.is_draft_order = false order by o.created_at desc limit 50`, [tenantId, customerId])
  const { rows: bookings } = await pg(c).raw(
    `select id, reference, status, starts_at, currency_code, price::text as price from foulad_booking
      where tenant_id = ? and customer_id = ? and deleted_at is null and status not in ('hold','expired') order by starts_at desc limit 50`, [tenantId, customerId])
  const [rel] = await c.resolve(TENANT_MODULE).listCustomerRelationships({ tenant_id: tenantId, customer_id: customerId }, { take: 1 })
  const [act] = await activityByBusiness(c, customerId, tenantId)
  return {
    customer: {
      id: cu.id, first_name: cu.first_name, last_name: full ? cu.last_name : cu.last_name ? `${cu.last_name[0]}.` : null,
      email: full ? visibleEmail(cu.email) : maskEmail(visibleEmail(cu.email)), phone: full ? cu.phone : maskPhone(cu.phone), contact_masked: !full,
      account_type: cu.has_account ? "registered" : "guest",
    },
    classification: classificationView(rel, actor, tenantId),
    business_suggestion: full && (rel?.customer_kind ?? "retail") === "retail" ? shopperSuggestion(cu) : null,
    relationship: {
      status: rel?.status ?? "active", block_enforced: true, notes: rel?.notes ?? null, marketing_consent: rel?.marketing_consent ?? false,
      consent_updated_at: rel?.consent_updated_at ?? null, consent_source: rel?.consent_source ?? null,
      communication_preferences: rel?.communication_preferences ?? {}, loyalty: rel?.loyalty ?? null,
      first_activity_at: act?.first_activity_at ?? null, last_activity_at: act?.last_activity_at ?? null,
    },
    orders, reservations: bookings,
  }
}

/** Reason codes for withdrawing consent or blocking a customer (audited; never shown to the customer). */
export { CUSTOMER_CHANGE_REASONS }
import { CUSTOMER_CHANGE_REASONS } from "./customer-change-reasons"

export { assertRecordWritable }
import { assertRecordWritable } from "./customer-record-guard"

export async function updateRelationship(c: C, actor: Actor, tenantId: string, customerId: string, p: { notes?: string | null; marketing_consent?: boolean; communication_preferences?: Record<string, boolean>; status?: "active" | "blocked"; reason?: string }) {
  // Marketing consent is given by the customer (account preferences). Staff can only record a withdrawal, with a reason, and can only switch channels off.
  if (p.marketing_consent === true) throw new FouladError("forbidden", "Marketing consent can only be given by the customer. Staff can record a withdrawal.", { reason: "consent_customer_only" })
  if (Object.values(p.communication_preferences ?? {}).some((v) => v !== false)) throw new FouladError("forbidden", "Only the customer can turn a channel on. Staff can turn a channel off.", { reason: "channel_customer_only" })
  if ((p.marketing_consent === false || p.status === "blocked") && !p.reason) throw new FouladError("invalid_input", "A reason is required to withdraw consent or block a customer", { reason: "reason_required", allowed: CUSTOMER_CHANGE_REASONS })
  if (p.reason !== undefined && !(CUSTOMER_CHANGE_REASONS as readonly string[]).includes(p.reason)) throw new FouladError("invalid_input", "Unknown reason code", { reason: "reason_required", allowed: CUSTOMER_CHANGE_REASONS })
  await assertRelated(c, tenantId, customerId)
  const svc = c.resolve(TENANT_MODULE)
  const [rel] = await svc.listCustomerRelationships({ tenant_id: tenantId, customer_id: customerId }, { take: 1 })
  // Before the create branch and for every field: an erased record stays erased, with or without a relationship row.
  await assertRecordWritable(c, tenantId, customerId, rel ?? null)
  // Withdrawing consent that is already withdrawn, or blocking an already blocked customer, changes nothing and is not audited again.
  const consentChange = p.marketing_consent === false && !(rel && rel.marketing_consent === false)
  const statusChange = !!p.status && p.status !== (rel?.status ?? "active")
  const channels = Object.fromEntries(Object.entries(p.communication_preferences ?? {}).filter(([k, v]) => (rel?.communication_preferences ?? {})[k] !== v))
  const changed: string[] = [...(p.notes !== undefined ? ["notes"] : []), ...(statusChange ? ["status"] : []), ...(consentChange ? ["marketing_consent"] : []), ...(Object.keys(channels).length ? ["communication_preferences"] : [])]
  if (!changed.length) return businessCustomer(c, actor, tenantId, customerId)
  const patch: any = {
    ...(p.notes !== undefined ? { notes: p.notes } : {}),
    ...(statusChange ? { status: p.status } : {}),
    ...(Object.keys(channels).length ? { communication_preferences: { ...(rel?.communication_preferences ?? {}), ...channels } } : {}),
    // The source is set by the server from the actor; a client-supplied source is not accepted.
    ...(consentChange ? { marketing_consent: false, consent_updated_at: new Date(), consent_source: `staff:${actor.id}` } : {}),
    updated_by: `${actor.type}:${actor.id}`,
  }
  const row = rel ? await svc.updateCustomerRelationships({ id: rel.id, ...patch }) : await svc.createCustomerRelationships({ tenant_id: tenantId, customer_id: customerId, ...patch })
  try {
    // Strict: a change that cannot be audited does not stand.
    await auditStrict(c, actor, tenantId, "customers.relationship.update", "write",
      { customer_id: customerId, fields: changed, reason: p.reason ?? null, ...(statusChange ? { status: p.status } : {}), ...(consentChange ? { consent_withdrawn: true } : {}) }, { relationship_id: row.id })
  } catch (e) {
    if (rel) await svc.updateCustomerRelationships({ id: rel.id, notes: rel.notes ?? null, status: rel.status, communication_preferences: rel.communication_preferences ?? {}, marketing_consent: rel.marketing_consent, consent_updated_at: rel.consent_updated_at ?? null, consent_source: rel.consent_source ?? null, updated_by: rel.updated_by ?? null })
    else await svc.deleteCustomerRelationships(row.id)
    throw new FouladError("unavailable", "The change could not be recorded in the audit log, so it was not applied. Try again.", { reason: "audit_unavailable", retryable: true })
  }
  return businessCustomer(c, actor, tenantId, customerId)
}

/* ---------------------------------------------------------------- customer self-service (store API) */

export async function customerAccount(c: C, customerId: string) {
  const [cu] = await c.resolve(Modules.CUSTOMER).listCustomers({ id: customerId }, { take: 1 })
  if (!cu) throw new FouladError("not_found", "Customer not found")
  const businesses = await activityByBusiness(c, customerId)
  return {
    customer: { id: cu.id, first_name: cu.first_name, last_name: cu.last_name, email: visibleEmail(cu.email), phone: cu.phone, created_at: cu.created_at, account_type: cu.has_account ? "registered" : "guest" },
    businesses: businesses.map((b: any) => ({ handle: b.handle, name: b.name, orders_count: b.orders_count, reservations_count: b.reservations_count, last_activity_at: b.last_activity_at })),
    note: "One Sedra customer account works on every Sedra store. Each business sees only its own orders and bookings.",
  }
}

export async function customerDataExport(c: C, customerId: string) {
  const acct = await customerAccount(c, customerId)
  const { rows: orders } = await pg(c).raw(
    `select o.id, o.display_id, o.status, o.currency_code, o.created_at, t.handle as business, ${ORDER_TOTAL}::text as total
       from "order" o join ${LATEST_SUMMARY} s on s.order_id = o.id left join ${SC_LINK} l on l.sales_channel_id = o.sales_channel_id and l.deleted_at is null
       left join foulad_tenant t on t.id = l.foulad_tenant_id where o.customer_id = ? and o.deleted_at is null order by o.created_at desc limit 1000`, [customerId])
  const { rows: bookings } = await pg(c).raw(
    `select b.reference, b.status, b.starts_at, t.handle as business from foulad_booking b join foulad_tenant t on t.id = b.tenant_id
      where b.customer_id = ? and b.deleted_at is null order by b.starts_at desc limit 1000`, [customerId])
  const { rows: consents } = await pg(c).raw(
    `select t.handle as business, r.marketing_consent, r.consent_updated_at, r.communication_preferences from foulad_customer_relationship r
       join foulad_tenant t on t.id = r.tenant_id where r.customer_id = ? and r.deleted_at is null`, [customerId])
  return { generated_at: new Date().toISOString(), format_version: 1, ...acct, orders, reservations: bookings, consents }
}

/**
 * Erases the customer's personal data and sign-in: the customer id, orders and bookings remain (merchants' financial
 * and tax records), but name, email, phone and addresses are removed and the account can no longer sign in.
 */
export async function eraseCustomer(c: C, customerId: string, confirm: string, startedBy: "self" | "inactivity" = "inactivity") {
  if (confirm !== "DELETE") throw new FouladError("invalid_input", 'Send confirm: "DELETE" to delete your account', { reason: "confirmation_required" })
  const auth = c.resolve(Modules.AUTH)
  const customers = c.resolve(Modules.CUSTOMER)
  // Safe to repeat and to run in parallel for EVERY caller (the shopper's own route, the store route, the inactivity closure, the merchant request). The steps
  // below are idempotent; two conditional UPDATEs make the outcome single: this one records that an erasure STARTED (`sedra_erase_claimed_at`, written once; the
  // inactivity closure reads it so it finishes an erasure that failed midway, even after the sign-in methods are gone), and the final one writes the pseudonym and
  // the completion marker `sedra_erased_at` together, only for the first finisher, and only after the personal fields are gone. A failed step therefore leaves the
  // account visibly unfinished (original email, no completion marker) and the retry or the closure completes it. The erase audit row is written once (see the end).
  await pg(c).raw(
    `update customer set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('sedra_erase_claimed_at', ?::text, 'sedra_erase_claimed_by', ?::text), updated_at = now()
      where id = ? and not jsonb_exists(coalesce(metadata, '{}'::jsonb), 'sedra_erased_at') and not jsonb_exists(coalesce(metadata, '{}'::jsonb), 'sedra_erase_claimed_at')`,
    [new Date().toISOString(), startedBy, customerId])
  // WHO asked decides whether the job may finish it: only a request ("self", passed explicitly by the request paths) is finished without the
  // closure still being due. It outranks an inactivity closure, never the other way round; a caller that says nothing is not a request.
  if (startedBy === "self") await pg(c).raw(
    `update customer set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('sedra_erase_claimed_by', 'self'), updated_at = now()
      where id = ? and not jsonb_exists(coalesce(metadata, '{}'::jsonb), 'sedra_erased_at')`, [customerId])
  const ids = await auth.listAuthIdentities({ app_metadata: { customer_id: customerId } } as any, { take: 10 }).catch(() => [])
  const { rows } = await pg(c).raw(`select id from auth_identity where deleted_at is null and app_metadata->>'customer_id' = ?`, [customerId])
  const authIds = [...new Set([...ids.map((i: any) => i.id), ...rows.map((r: any) => r.id)])]
  if (authIds.length) await auth.deleteAuthIdentities(authIds)
  const addresses = await customers.listCustomerAddresses({ customer_id: customerId }, { take: 100 }).catch(() => [])
  if (addresses.length) await customers.deleteCustomerAddresses(addresses.map((a: any) => a.id))
  await customers.updateCustomers(customerId, { first_name: null, last_name: null, phone: null, company_name: null } as any)
  const svc = c.resolve(TENANT_MODULE)
  const rels = await svc.listCustomerRelationships({ customer_id: customerId }, { take: 500 })
  if (rels.length) await svc.updateCustomerRelationships(rels.map((r: any) => ({ id: r.id, status: "erased", notes: null, communication_preferences: null, loyalty: null })))
  // File names the shopper typed on support attachments (they can be a name). The column is required, so it becomes the neutral "file"; the files stay with the conversation.
  await pg(c).raw(`update foulad_helpdesk_attachment set filename = 'file', updated_at = now() where uploaded_by = ? and deleted_at is null and filename <> 'file'`, [customerId])
  // The name on the shopper's support messages and on the conversation history (no record-keeping reason keeps it; the message text stays).
  await pg(c).raw(`update foulad_helpdesk_message set sender_name = null, updated_at = now() where sender_type = 'customer' and sender_id = ? and sender_name is not null`, [customerId])
  await pg(c).raw(
    `update foulad_helpdesk_conversation set history = (select jsonb_agg(case when e->'actor'->>'type' = 'customer' and e->'actor'->>'id' = ? then jsonb_set(e, '{actor,display_name}', 'null'::jsonb) else e end order by n)
        from jsonb_array_elements(history) with ordinality as t(e, n)), updated_at = now()
      where customer_id = ? and jsonb_typeof(history) = 'array' and history @> '[{"actor":{"type":"customer"}}]'::jsonb`, [customerId, customerId])
  // Complete, in ONE statement: the pseudonym, the completion marker and the personal fields. A profile write that landed after the fields were
  // cleared above cannot leave an account marked erased that still carries a name or phone. One pseudonym, from the first finisher only.
  await pg(c).raw(
    `update customer set email = ?, first_name = null, last_name = null, phone = null, company_name = null, metadata = (coalesce(metadata, '{}'::jsonb) - 'sedra_erase_claimed_at' - 'sedra_erase_claimed_by') || jsonb_build_object('sedra_erased_at', ?::text), updated_at = now()
      where id = ? and not jsonb_exists(coalesce(metadata, '{}'::jsonb), 'sedra_erased_at')`,
    [`erased.${crypto.randomBytes(8).toString("hex")}@customers.sedra.invalid`, new Date().toISOString(), customerId])
  // The erase audit row: exactly one, whichever caller gets there (a short transaction of one lock and one insert, no other work under it; a caller after a crash writes
  // the row the first one did not).
  const actorOf = { type: "customer", id: customerId, platformAdmin: false, memberships: {} } as any
  await pg(c).transaction(async (trx: any) => {
    await trx.raw("select pg_advisory_xact_lock(hashtextextended(?, 0))", [`sedra:customer-erase-audit:${customerId}`])
    const seen = (await trx.raw(`select 1 from foulad_audit_log where capability = 'customer.account.erase' and actor_id = ? limit 1`, [customerId])).rows.length > 0
    if (!seen) await auditInTransaction(trx, actorOf, null, "customer.account.erase", "sensitive", {}, { auth_identities_removed: authIds.length, addresses_removed: addresses.length })
  })
  return { deleted: true, customer_id: customerId, kept: ["orders", "reservations"], removed: ["name", "email", "phone", "addresses", "sign_in"] }
}

/* ---------------------------------------------------------------- cross-domain sign-in handoff */

/**
 * Sign in once, use every Sedra store: a store where the customer is signed in asks for a one-time code bound to the
 * destination host and a PKCE challenge (S256); the destination store exchanges code + verifier for its own customer
 * token. Codes live 120 s, work once and only for the host they were issued for. Cookies are never shared across
 * domains; each store keeps its own first-party session.
 */
const HANDOFF_TTL_S = 120
const memory = new Map<string, { v: string; exp: number }>()
async function cacheSet(c: C, key: string, value: any) {
  try { await c.resolve(Modules.CACHE).set(key, value, HANDOFF_TTL_S); return } catch {}
  memory.set(key, { v: JSON.stringify(value), exp: Date.now() + HANDOFF_TTL_S * 1000 })
}
async function cacheTake(c: C, key: string) {
  try {
    const cache = c.resolve(Modules.CACHE)
    const v = await cache.get(key)
    if (v) { await cache.invalidate(key); return v }
  } catch {}
  const m = memory.get(key)
  memory.delete(key)
  return m && m.exp > Date.now() ? JSON.parse(m.v) : null
}
const sha256url = (v: string) => crypto.createHash("sha256").update(v).digest("base64url")

/** The destination must be a Sedra store host: a tenant's active website domain or its sedra.one subdomain. */
export async function tenantOfHost(c: C, host: string) {
  // Free website addresses: "sedra.one/<address>" identifies one business on the shared sedra.one origin.
  const addr = /^sedra\.one\/([a-z0-9-]{3,40})$/.exec(host.toLowerCase())
  if (addr) { const r = await resolveAddress(c, addr[1]); return r?.tenantId ?? null }
  const h = host.toLowerCase().replace(/:\d+$/, "")
  // A custom domain is a handoff target only while active (its own business's domain); legacy Sedra subdomain rows keep working.
  const [d] = await c.resolve(WEBSITE_MODULE).listDomains({ hostname: h, ...SERVING_FILTER }, { take: 1 })
  if (d && !(d.kind === "custom" && isPlatformHost(h))) return d.tenant_id as string
  const m = /^([a-z0-9-]+)\.sedra\.one$/.exec(h)
  if (m) {
    const [t] = await c.resolve(TENANT_MODULE).listTenants({ handle: m[1] === "foulad" ? "foulad-store" : m[1] === "midad" ? "midad-store" : m[1] === "market" ? "foulad-market" : m[1] }, { take: 1 })
    if (t) return t.id as string
  }
  if (isLocalDevelopment() && /^(localhost|127\.0\.0\.1)$/.test(h)) return "local"
  return null
}

export async function startHandoff(c: C, authCtx: { actor_id: string; auth_identity_id: string }, host: string, codeChallenge: string, authTime: number | null = null, sfSince: number | null = null, authorization?: string) {
  // A revoked token (support recovery) cannot carry its session to another store.
  await assertCustomerTokenCurrent(c, authCtx.actor_id, authorization)
  if (!/^[A-Za-z0-9_-]{43}$/.test(codeChallenge)) throw new FouladError("invalid_input", "code_challenge must be BASE64URL(SHA-256(code_verifier))")
  const dest = await tenantOfHost(c, host)
  if (!dest) throw new FouladError("invalid_input", "Unknown store host", { reason: "unknown_host" })
  // Identity containment: a customer whose only proof is a test number cannot carry its session to a real business.
  if (dest !== "local") await assertQaCustomerAllowed(c, authCtx.actor_id, null, dest)
  const code = `sdr_ho_${crypto.randomBytes(24).toString("base64url")}`
  await cacheSet(c, `sedra:handoff:${sha256url(code)}`, { customer_id: authCtx.actor_id, auth_identity_id: authCtx.auth_identity_id, host: host.toLowerCase(), challenge: codeChallenge, auth_time: authTime, sf_since: sfSince })
  return { code, expires_in: HANDOFF_TTL_S, host: host.toLowerCase() }
}

export async function exchangeHandoff(c: C, tenantId: string, code: string, verifier: string, host: string) {
  const h = await cacheTake(c, `sedra:handoff:${sha256url(String(code))}`)
  if (!h) throw new FouladError("unauthenticated", "Invalid or expired code", { reason: "invalid_code" })
  if (h.host !== host.toLowerCase() || sha256url(String(verifier)) !== h.challenge) throw new FouladError("unauthenticated", "Code does not match this store", { reason: "code_mismatch" })
  const dest = await tenantOfHost(c, host)
  if (dest !== "local" && dest !== tenantId) throw new FouladError("unauthenticated", "Code does not match this store", { reason: "code_mismatch" })
  // Identity containment: no session and no business link for a test-number-only (QA) customer at a real business.
  if (tenantId && tenantId !== "local") await assertQaCustomerAllowed(c, h.customer_id, null, tenantId)
  const auth = c.resolve(Modules.AUTH)
  const ai = await auth.retrieveAuthIdentity(h.auth_identity_id, { relations: ["provider_identities"] })
  if (ai.app_metadata?.customer_id !== h.customer_id) throw new FouladError("unauthenticated", "Account changed", { reason: "invalid_code" })
  // A sign-out (or support recovery) after the code was issued: the code cannot bring the old session to this store.
  assertHandoffCurrent(ai.app_metadata, typeof h.auth_time === "number" ? h.auth_time : null)
  const { http } = c.resolve(ContainerRegistrationKeys.CONFIG_MODULE).projectConfig
  const pi = ai.provider_identities?.[0]
  // sedra_amr is derived from the auth identity's method here (never copied from the inbound token). A phone session
  // keeps its window (sf_since); a phone method without one gets the sign-in time, or now (nothing older visible).
  const amr = pi ? AMR_OF[pi.provider] : undefined
  const sfSince = amr === "phone" ? (typeof h.sf_since === "number" ? h.sf_since : typeof h.auth_time === "number" ? h.auth_time : Math.floor(Date.now() / 1000)) : null
  const token = generateJwtToken(
    { actor_id: h.customer_id, actor_type: "customer", auth_identity_id: ai.id, ...(pi ? { auth_provider: pi.provider } : {}), ...(typeof h.auth_time === "number" ? { auth_time: h.auth_time } : {}), ...(amr ? { sedra_amr: amr } : {}), ...(sfSince ? { sf_since: sfSince } : {}), mfa_enabled: false, mfa_challenge_completed_at: null, app_metadata: { ...(ai.app_metadata ?? {}), customer_id: h.customer_id }, user_metadata: pi?.user_metadata ?? {} },
    { secret: http.jwtSecret!, expiresIn: jwtExpiresIn(http.jwtExpiresIn, typeof h.auth_time === "number" ? h.auth_time : Math.floor(Date.now() / 1000)), jwtOptions: http.jwtOptions } as any
  )
  if (customerAuthV2()) { try { void (require("./customer-lifecycle") as typeof import("./customer-lifecycle")).touchLastSignIn(c, h.customer_id).catch(() => undefined) } catch { /* ignore */ } }
  if (tenantId && tenantId !== "local" && !(await TenantScope.hasCustomer(c, tenantId, h.customer_id))) {
    await c.resolve(ContainerRegistrationKeys.LINK).create({ foulad_tenant: { foulad_tenant_id: tenantId }, [Modules.CUSTOMER]: { customer_id: h.customer_id } })
  }
  return { token, token_type: "Bearer", customer_id: h.customer_id }
}

/* ---------------------------------------------------------------- migration (audited, dry run by default) */

/**
 * Reconciles existing records with the central model without merging anything:
 *  - links customers who ordered or booked at a business but have no relationship link yet,
 *  - reports guest records whose email also belongs to a registered account (ambiguous: never merged automatically;
 *    they can be claimed only after the customer proves the email),
 *  - reports orders and bookings without a customer (guest checkouts), which stay as they are.
 */
export async function reconcileCustomers(c: C, actor: Actor, dryRun = true) {
  const { rows: missing } = await pg(c).raw(
    `select distinct x.tenant_id, x.customer_id from (
        select l.foulad_tenant_id as tenant_id, o.customer_id from "order" o
          join ${SC_LINK} l on l.sales_channel_id = o.sales_channel_id and l.deleted_at is null
         where o.customer_id is not null and o.deleted_at is null
        union
        select tenant_id, customer_id from foulad_booking where customer_id is not null and deleted_at is null
     ) x join customer cu on cu.id = x.customer_id and cu.deleted_at is null
     where not exists (select 1 from ${LINK} k where k.foulad_tenant_id = x.tenant_id and k.customer_id = x.customer_id and k.deleted_at is null)`)
  const { rows: [amb] } = await pg(c).raw(
    `select count(*)::int as n from customer g where g.has_account = false and g.deleted_at is null
        and exists (select 1 from customer r where r.has_account = true and r.deleted_at is null and lower(r.email) = lower(g.email))`)
  const { rows: [noCust] } = await pg(c).raw(
    `select (select count(*)::int from "order" where customer_id is null and deleted_at is null) as orders,
            (select count(*)::int from foulad_booking where customer_id is null and deleted_at is null) as bookings`)
  if (!dryRun && missing.length) {
    const link = c.resolve(ContainerRegistrationKeys.LINK)
    await link.create(missing.map((m: any) => ({ foulad_tenant: { foulad_tenant_id: m.tenant_id }, [Modules.CUSTOMER]: { customer_id: m.customer_id } })))
  }
  const report = {
    dry_run: dryRun, relationships_to_link: missing.length, relationships_linked: dryRun ? 0 : missing.length,
    ambiguous_guest_records: amb.n, guest_orders_without_customer: noCust.orders, guest_bookings_without_customer: noCust.bookings,
    merged: 0, deleted: 0,
    policy: "No records are merged or deleted. Ambiguous guest records stay separate until the customer proves the email.",
  }
  await audit(c, actor, null, "admin.customers.reconcile", dryRun ? "read" : "write", { dry_run: dryRun }, report)
  return report
}

/**
 * The history of changes a business made to one customer's record (relationship, classification, contact), from the audit log, newest
 * first, with the current consent and block state. Field names and reason codes only: never note text or contact values.
 * Merchant-private and tenant-scoped in the query; a customer unrelated to the business is 404. People appear by id, assistants as "assistant".
 */
const HISTORY_CAPS: Record<string, { type: "relationship" | "classification" | "contact"; label: { en: string; ar: string } }> = {
  "customers.relationship.update": { type: "relationship", label: { en: "Notes, consent or block status changed", ar: "تغيير الملاحظات أو الموافقة أو حالة الحظر" } },
  "customers.kind.set": { type: "classification", label: { en: "Customer type or company details changed", ar: "تغيير نوع العميل أو بيانات الشركة" } },
  "customers.consent.update": { type: "relationship", label: { en: "Customer changed their own marketing consent", ar: "غيّر العميل موافقته على التسويق بنفسه" } },
  "customers.contact.update": { type: "contact", label: { en: "Contact details corrected", ar: "تصحيح بيانات التواصل" } },
}
export async function customerHistory(c: C, actor: Actor, tenantId: string, customerId: string, o: { limit: number; before?: string }) {
  await assertRelated(c, tenantId, customerId)
  // Cursor: "<time>|<id>" (time and id break ties); a plain time is accepted too.
  const [bt, bid] = o.before ? o.before.split("|") : [undefined, undefined]
  const before = bt ? new Date(bt) : null
  if (bt && Number.isNaN(before!.getTime())) throw new FouladError("invalid_input", "before must be a date-time", { reason: "invalid_cursor" })
  // Handler rows only: the pipeline writes its own row for the same call (raw input, free text); handler rows carry field names (fields / profile_fields).
  const { rows } = await pg(c).raw(
    `select id, created_at, to_char(created_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cur, capability, actor_type, actor_id, input_redacted from foulad_audit_log
      where tenant_id = ? and capability = any(?) and status = 'success' and input_redacted->>'customer_id' = ? and deleted_at is null
        and (input_redacted->'fields' is not null or input_redacted->'profile_fields' is not null)
        ${bt ? (bid ? "and (created_at, id) < (?::timestamptz, ?)" : "and created_at < ?::timestamptz") : ""}
      order by created_at desc, id desc limit ?`,
    [tenantId, Object.keys(HISTORY_CAPS), customerId, ...(bt ? (bid ? [bt, bid] : [before!.toISOString()]) : []), o.limit + 1])
  const page = rows.slice(0, o.limit)
  const [rel] = await c.resolve(TENANT_MODULE).listCustomerRelationships({ tenant_id: tenantId, customer_id: customerId }, { take: 1 })
  const [act] = await activityByBusiness(c, customerId, tenantId)
  return {
    customer_id: customerId,
    current: {
      status: rel?.status ?? "active", block_enforced: true, marketing_consent: rel?.marketing_consent ?? false, consent_updated_at: rel?.consent_updated_at ?? null, consent_source: rel?.consent_source ?? null,
      first_activity_at: act?.first_activity_at ?? null, last_activity_at: act?.last_activity_at ?? null,
    },
    events: page.map((r: any) => {
      const i = r.input_redacted ?? {}
      const blocked = i.status === "blocked" ? "blocked" : i.status === "active" ? "unblocked" : null
      // Only reason codes from the list are returned: kind.set carries a free-text reason that must never reach the history.
      const reason = typeof i.reason === "string" && (CUSTOMER_CHANGE_REASONS as readonly string[]).includes(i.reason) ? i.reason : null
      return {
        id: r.id, at: r.created_at, type: HISTORY_CAPS[r.capability].type, label: HISTORY_CAPS[r.capability].label,
        fields: Array.isArray(i.fields) ? i.fields : Array.isArray(i.profile_fields) ? i.profile_fields : [],
        ...(reason ? { reason } : {}), ...(blocked ? { status_change: blocked } : {}), ...(i.consent_withdrawn ? { consent_withdrawn: true } : {}), ...(i.consent_granted ? { consent_granted: true } : {}),
        by: r.actor_type === "user" ? { type: "person", id: r.actor_id } : r.actor_type === "customer" ? { type: "customer" } : { type: "assistant" },
      }
    }),
    next_cursor: rows.length > o.limit ? `${page[page.length - 1].cur}|${page[page.length - 1].id}` : null,
  }
}
