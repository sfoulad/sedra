import crypto from "crypto"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { QA_CTES, TEST_IDENTITY_FLAG, qaApplicationSql, testTenantFlagSql } from "./production-metrics"
import { testEmailSql } from "./test-accounts"
import { PERMANENT_QA_BUSINESSES } from "./qa-scope"

/**
 * READ-ONLY report for the owner (changes nothing). Two parts:
 *
 * 1. `businesses`: the three permanent QA businesses (qa-shop, qa-market, qa-sedra-app-1; qa-scope.ts): current flags,
 *    non-test members, non-test customers, real orders and payments, live payment accounts, published storefront and
 *    domains, creation date. Nothing about them changes.
 * 1b. `real_businesses_formerly_used_by_suites`: noqat and arab-backup are REAL businesses (owner decision 2026-11-30),
 *    never classified as QA here. The same read-only facts are reported for them, labelled `classification: "real"`,
 *    so the owner can review the QA residue (suite-invited members, QA credentials) in a separate step. Their
 *    test_business flag is never changed by code.
 * 2. `qa_seller_applications`: pending seller applications that a later, owner-approved step would withdraw (QA by
 *    authoritative flags: a flagged applicant or a flagged test marketplace), by status, age, target classification
 *    and applicant classification, with short sha256 hashes of their ids.
 *
 * Output: aggregates and booleans only. Ids appear only as 12-character sha256 hashes; no emails, names or inputs.
 * Each query is isolated: one that fails is reported as { error } and the rest still run.
 */
type C = any
const pg = (c: C) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
export const hashId = (id: string) => crypto.createHash("sha256").update(String(id)).digest("hex").slice(0, 12)

/**
 * The businesses the owner asked about, reported by handle label only (no names, no raw ids). Looked up by id when one
 * is given, by handle as the fallback.
 */
export const AUDITED_BUSINESSES: { handle: string; id?: string }[] = PERMANENT_QA_BUSINESSES.map((b) => ({ ...b }))
/** Real businesses the suites used before 2026-11-30: reported as real (residue review), never as QA. */
export const FORMER_SUITE_BUSINESSES: { handle: string }[] = [{ handle: "noqat" }, { handle: "arab-backup" }]

const SC_LINK = "foulad_tenant_foulad_tenant_sales_channel_sales_channel"
const CUST_LINK = "foulad_tenant_foulad_tenant_customer_customer"
const VALID_ORDER = `o.deleted_at is null and o.is_draft_order = false and o.status <> 'canceled'`
const flaggedCustomer = (alias: string) => `coalesce(${alias}.metadata->>'${TEST_IDENTITY_FLAG}', 'false') = 'true'`

async function safe<T>(fn: () => Promise<T>): Promise<T | { error: string }> {
  try {
    return await fn()
  } catch (e: any) {
    return { error: String(e?.message ?? e).slice(0, 200) }
  }
}

async function one(c: C, sql: string, bindings: any[]) {
  const { rows } = await pg(c).raw(sql, bindings)
  return rows[0] ?? null
}

const reservedEmail = (col: string) => testEmailSql(col)
const flaggedUser = (alias: string) => `coalesce(${alias}.metadata->>'${TEST_IDENTITY_FLAG}', 'false') = 'true'`
const providerClass = (col: string) => `case when ${col} ilike '%sandbox%' then 'sandbox' when ${col} in ('pp_offline_sedra', 'pp_system_default') then 'offline' else 'other' end`
const tenantOrders = `select o.id, o.customer_id, o.created_at from "order" o join ${SC_LINK} l on l.sales_channel_id = o.sales_channel_id and l.deleted_at is null where ${VALID_ORDER} and l.foulad_tenant_id = ?`

async function rows(c: C, sql: string, bindings: any[]) {
  return (await pg(c).raw(sql, bindings)).rows
}

export async function auditBusiness(c: C, ref: { handle: string; id?: string }) {
  const handle = ref.handle
  let t = ref.id ? await one(c, `select id, handle, status, mode, created_at, settings from foulad_tenant where id = ? and deleted_at is null`, [ref.id]) : null
  const found_by = t ? "id" : "handle"
  if (!t) t = await one(c, `select id, handle, status, mode, created_at, settings from foulad_tenant where handle = ? and deleted_at is null`, [handle])
  if (!t) return { handle, exists: false }
  const s = (typeof t.settings === "string" ? JSON.parse(t.settings) : t.settings) ?? {}
  const id = t.id
  return {
    handle, exists: true, found_by, handle_matches: t.handle === handle, tenant_hash: hashId(id), status: t.status, mode: t.mode,
    created_on: new Date(t.created_at).toISOString().slice(0, 10),
    flags: { test_business: s.test_business === true, demo_data: s.demo_data !== false, sedra_marketplace: s.sedra_marketplace === true, accepting_vendors: s.accepting_vendors ?? null, self_service: s.onboarding?.self_service === true, qa_plan: s.onboarding?.qa_plan === true },
    plan: await safe(async () => {
      const b = await one(c, `select plan_code, mode, status from foulad_billing_account where tenant_id = ? and deleted_at is null`, [id])
      return { settings_plan_code: s.plan_code ?? null, billing_plan_code: b?.plan_code ?? null, billing_mode: b?.mode ?? null, billing_status: b?.status ?? null }
    }),
    // Who created it: the self-service onboarding applicant when recorded, otherwise the owners. Classified only.
    created_by: await safe(async () => {
      const appId = s.onboarding?.application_id
      if (appId) {
        const r = await one(c, `select ${flaggedUser("u")} as flagged, ${reservedEmail("u.email")} as reserved from foulad_onboarding_application a left join "user" u on u.id = a.user_id where a.id = ?`, [appId])
        return { source: "onboarding_application", qa_identity: r ? r.flagged || r.reserved : null, by_flag: r?.flagged ?? null, by_reserved_email: r?.reserved ?? null }
      }
      const r = await one(c,
        `select count(*)::int as owners, count(*) filter (where ${flaggedUser("u")} or ${reservedEmail("u.email")})::int as qa_owners
           from foulad_tenant_member m left join "user" u on u.id = m.actor_id
          where m.tenant_id = ? and m.actor_type = 'user' and m.role = 'owner' and m.deleted_at is null`, [id])
      return { source: "owner_membership", owners: r.owners, qa_identity_owners: r.qa_owners, qa_identity: r.owners > 0 ? r.qa_owners === r.owners : null }
    }),
    members: await safe(() => one(c,
      `with ${QA_CTES}
       select count(*)::int as total,
              count(*) filter (where m.actor_type = 'user')::int as people,
              count(*) filter (where m.actor_type = 'user' and m.actor_id not in (select id from qa_user))::int as people_without_test_flag,
              count(*) filter (where m.actor_type = 'user' and m.role = 'owner' and m.actor_id not in (select id from qa_user))::int as owners_without_test_flag,
              count(*) filter (where m.actor_type = 'api_client')::int as credentials,
              count(*) filter (where m.actor_type = 'api_client' and m.actor_id not in (select id from qa_client))::int as credentials_not_test
         from foulad_tenant_member m where m.tenant_id = ? and m.deleted_at is null`, [id])),
    customers: await safe(() => one(c,
      `select count(*)::int as linked,
              count(*) filter (where not ${flaggedCustomer("cu")})::int as without_test_flag,
              count(*) filter (where not ${flaggedCustomer("cu")} and cu.has_account)::int as registered_without_test_flag,
              count(*) filter (where cu.has_account and not ${flaggedCustomer("cu")} and not ${reservedEmail("cu.email")})::int as registered_non_test_email
         from ${CUST_LINK} l join customer cu on cu.id = l.customer_id
        where l.foulad_tenant_id = ? and l.deleted_at is null and cu.deleted_at is null`, [id])),
    orders: await safe(async () => {
      const base = await one(c,
        `select count(*)::int as valid_orders,
                count(*) filter (where cu.id is null or not ${flaggedCustomer("cu")})::int as by_customers_without_test_flag,
                count(*) filter (where coalesce((s.totals->'raw_paid_total'->>'value')::numeric, 0) > 0)::int as with_captured_payment,
                min(o.created_at)::date::text as first_on, max(o.created_at)::date::text as last_on
           from (${tenantOrders}) o
           left join lateral (select os.totals from order_summary os where os.order_id = o.id and os.deleted_at is null order by os.version desc limit 1) s on true
           left join customer cu on cu.id = o.customer_id`, [id])
      const byPayment = await rows(c,
        `select coalesce(pc.status, 'none') as payment_status, count(distinct o.id)::int as orders
           from (${tenantOrders}) o
           left join order_payment_collection opc on opc.order_id = o.id and opc.deleted_at is null
           left join payment_collection pc on pc.id = opc.payment_collection_id and pc.deleted_at is null
          group by 1`, [id])
      return { ...base, by_payment_status: byPayment }
    }),
    financial_transactions: await safe(async () => {
      const payments = await rows(c,
        `select ${providerClass("p.provider_id")} as provider, count(distinct p.id)::int as payments,
                count(distinct p.id) filter (where p.captured_at is not null)::int as captured, count(distinct r.id)::int as refunds
           from (${tenantOrders}) o
           join order_payment_collection opc on opc.order_id = o.id and opc.deleted_at is null
           join payment p on p.payment_collection_id = opc.payment_collection_id and p.deleted_at is null
           left join refund r on r.payment_id = p.id and r.deleted_at is null
          group by 1`, [id])
      const manual = await one(c, `select count(*)::int as total, count(*) filter (where kind = 'payment')::int as payments, count(*) filter (where kind = 'refund')::int as refunds from foulad_payment_record where tenant_id = ? and deleted_at is null`, [id])
      const accounts = await rows(c, `select mode, status, count(*)::int as n from foulad_merchant_payment_account where tenant_id = ? and deleted_at is null group by 1, 2`, [id])
      const invoices = await rows(c, `select mode, status, count(*)::int as n from foulad_billing_invoice where tenant_id = ? and deleted_at is null group by 1, 2`, [id])
      return {
        engine_payments_by_provider: payments, manual_payment_records: manual,
        payment_accounts_by_mode_and_status: accounts, live_payment_accounts: accounts.filter((r: any) => r.mode === "live").reduce((n: number, r: any) => n + r.n, 0),
        live_enabled: accounts.filter((r: any) => r.mode === "live" && r.status === "enabled").reduce((n: number, r: any) => n + r.n, 0),
        billing_invoices_by_mode_and_status: invoices,
      }
    }),
    storefront: await safe(async () => {
      const w = await one(c, `select published_version, published_at from foulad_website where tenant_id = ? and deleted_at is null`, [id])
      const ds = await rows(c, `select kind, status, count(*)::int as n from foulad_domain where tenant_id = ? and deleted_at is null group by 1, 2`, [id])
      return {
        website_published: !!w && Number(w.published_version) > 0, published_on: w?.published_at ? new Date(w.published_at).toISOString().slice(0, 10) : null,
        domains_by_kind_and_status: ds, custom_domains_active: ds.filter((r: any) => r.kind === "custom" && ["verified", "active", "provisioning"].includes(r.status)).reduce((n: number, r: any) => n + r.n, 0),
      }
    }),
    marketplace: await safe(async () => {
      const asMerchant = await rows(c,
        `select p.status, count(*)::int as n, count(*) filter (where p.vendor_id is not null)::int as vendor_seats,
                count(*) filter (where not exists (select 1 from foulad_tenant mt where mt.id = p.marketplace_tenant_id and ${testTenantFlagSql("mt")}))::int as in_real_marketplaces
           from foulad_marketplace_participation p where p.merchant_tenant_id = ? and p.deleted_at is null group by 1`, [id])
      const asMarketplace = await rows(c, `select p.status, count(*)::int as n from foulad_marketplace_participation p where p.marketplace_tenant_id = ? and p.deleted_at is null group by 1`, [id])
      const listings = await one(c,
        `select count(*)::int as total, count(*) filter (where l.status = 'published')::int as published,
                count(*) filter (where l.status = 'published' and not exists (select 1 from foulad_tenant mt where mt.id = l.marketplace_tenant_id and ${testTenantFlagSql("mt")}))::int as published_in_real_marketplaces
           from foulad_marketplace_listing l where l.merchant_tenant_id = ? and l.deleted_at is null`, [id])
      const vendors = await one(c, `select count(*)::int as n from foulad_vendor where tenant_id = ? and deleted_at is null`, [id])
      const applications = await rows(c, `select status, count(*)::int as n from foulad_vendor_application where target_tenant_id = ? and deleted_at is null group by 1`, [id])
      return { participations_as_merchant: asMerchant, participations_as_marketplace: asMarketplace, listings, vendors_in_this_business: vendors?.n ?? 0, seller_applications_targeting_it: applications }
    }),
    credentials: await safe(() => one(c,
      `with ${QA_CTES},
       seats as (select distinct m.actor_id from foulad_tenant_member m where m.tenant_id = ? and m.actor_type = 'api_client' and m.deleted_at is null)
       select count(*)::int as total,
              count(*) filter (where ac.kind = 'ai_assistant')::int as ai_assistants,
              count(*) filter (where ac.kind = 'ai_assistant' and ac.scopes->'connected' is not null)::int as ai_connections_oauth,
              count(*) filter (where ac.kind <> 'ai_assistant')::int as integrations,
              count(*) filter (where ac.status = 'active')::int as active,
              count(*) filter (where ac.status <> 'active')::int as revoked,
              count(*) filter (where ac.test_identity)::int as test_identity_flagged,
              count(*) filter (where ac.id in (select id from qa_client))::int as classified_qa,
              count(*) filter (where exists (select 1 from foulad_tenant_member m2 join foulad_tenant t2 on t2.id = m2.tenant_id
                                             where m2.actor_type = 'api_client' and m2.actor_id = ac.id and m2.deleted_at is null and not ${testTenantFlagSql("t2")}))::int as also_on_non_test_business,
              count(*) filter (where ac.status = 'active' and exists (select 1 from foulad_tenant_member m2 join foulad_tenant t2 on t2.id = m2.tenant_id
                                             where m2.actor_type = 'api_client' and m2.actor_id = ac.id and m2.deleted_at is null and not ${testTenantFlagSql("t2")}))::int as active_also_on_non_test_business
         from seats join foulad_api_client ac on ac.id = seats.actor_id and ac.deleted_at is null`, [id])),
  }
}

export async function auditQaSellerApplications(c: C) {
  const { rows } = await pg(c).raw(
    `with ${QA_CTES}
     select v.id, v.status,
            case when v.created_at >= now() - interval '1 day' then '<1d' when v.created_at >= now() - interval '7 days' then '1-7d'
                 when v.created_at >= now() - interval '30 days' then '7-30d' else '>30d' end as age,
            case when v.target_tenant_id is null then 'none' when v.target_tenant_id in (select id from qa_tenant) then 'test_business'
                 when exists (select 1 from foulad_tenant t where t.id = v.target_tenant_id) then 'real_business' else 'missing' end as target,
            case when v.applicant_user_id in (select id from qa_user) then 'test_identity' else 'not_flagged' end as applicant
       from foulad_vendor_application v
      where v.deleted_at is null and ${qaApplicationSql("v")}`
  )
  const group = (key: string) => rows.reduce((m: Record<string, number>, r: any) => ((m[r[key]] = (m[r[key]] ?? 0) + 1), m), {})
  const pending = rows.filter((r: any) => r.status === "pending")
  return {
    qa_total: rows.length,
    by_status: group("status"),
    would_withdraw: {
      count: pending.length,
      by_age: pending.reduce((m: Record<string, number>, r: any) => ((m[r.age] = (m[r.age] ?? 0) + 1), m), {}),
      by_target: pending.reduce((m: Record<string, number>, r: any) => ((m[r.target] = (m[r.target] ?? 0) + 1), m), {}),
      by_applicant: pending.reduce((m: Record<string, number>, r: any) => ((m[r.applicant] = (m[r.applicant] ?? 0) + 1), m), {}),
      id_hashes: pending.map((r: any) => hashId(r.id)),
    },
  }
}

/** Designated qa- handle businesses that still lack the authoritative flag (they count as production in metrics). */
export async function auditQaHandlesWithoutFlag(c: C) {
  const { rows } = await pg(c).raw(`select t.id from foulad_tenant t where t.deleted_at is null and t.handle like 'qa-%' and not ${testTenantFlagSql("t")}`)
  return { count: rows.length, tenant_hashes: rows.map((r: any) => hashId(r.id)) }
}

export async function qaMetricsAudit(c: C) {
  const businesses: any[] = []
  for (const b of AUDITED_BUSINESSES) businesses.push({ handle: b.handle, classification: "permanent_qa", ...(await safe(() => auditBusiness(c, b))) })
  const former: any[] = []
  for (const b of FORMER_SUITE_BUSINESSES) former.push({ handle: b.handle, classification: "real", ...(await safe(() => auditBusiness(c, b))) })
  return {
    businesses,
    real_businesses_formerly_used_by_suites: former,
    qa_seller_applications: await safe(() => auditQaSellerApplications(c)),
    qa_handles_without_test_business_flag: await safe(() => auditQaHandlesWithoutFlag(c)),
  }
}
