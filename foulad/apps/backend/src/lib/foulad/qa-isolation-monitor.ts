import crypto from "crypto"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { AGENT_GOVERNANCE_MODULE } from "../../modules/agent-governance"
import { TENANT_MODULE } from "../../modules/tenant"
import { testTenantFlagSql } from "./production-metrics"
import { testEmailSql } from "./test-accounts"
import { notifyUsers } from "./push"
import { PERMANENT_QA_BUSINESSES } from "./qa-scope"

/**
 * QA isolation monitor (owner decision 2026-11-30). A daily, read-only check of the designated QA/test businesses:
 * QA flag and status, and whether anything real has reached them (customers, orders and payments from non-test
 * customers, live payment accounts, marketplace participation with real businesses, credentials that also hold
 * seats on real businesses). Each run is compared with the previous run's snapshot; a QA flag or status flip, a
 * designated business disappearing, or an isolation count going from 0 to more than 0 is a QA-monitoring alert:
 * a warning log line and a platform-admin notification (type "qa_monitoring"). It is never a production error count.
 *
 * Writes: only the job's own heartbeat row (aggregates, in foulad_job_run.details) and, on an alert, the admins'
 * notification inbox. No business data is written. Output holds handles, 12-character id hashes and counts only.
 */
type C = any
export const QA_ISOLATION_JOB = "qa-isolation-monitor"
/**
 * The three permanent QA businesses only (owner decision 2026-11-30; the same list as qa-scope.ts). noqat and
 * arab-backup are real Foulad businesses: they are not monitored as QA.
 */
export const DESIGNATED_QA_BUSINESSES: { handle: string; id?: string }[] = PERMANENT_QA_BUSINESSES.map((b) => ({ ...b }))
/** Isolation counts: each should stay 0 for a business that is purely QA. */
export const ISOLATION_KEYS = ["non_test_customers", "orders_by_non_test_customers", "paid_orders_by_non_test_customers", "live_payment_accounts", "participations_with_real_businesses", "listings_in_real_marketplaces", "credentials_on_real_businesses"] as const

const hash = (id: string) => crypto.createHash("sha256").update(String(id)).digest("hex").slice(0, 12)
const pg = (c: C) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
const SC_LINK = "foulad_tenant_foulad_tenant_sales_channel_sales_channel"
const CUST_LINK = "foulad_tenant_foulad_tenant_customer_customer"
/**
 * A real (non-test) shopper: not a reserved test address. Customer metadata is NOT trusted here: shoppers can write
 * their own metadata through the Store API, so a metadata flag could hide a real customer from this check.
 */
const realCustomer = (a: string) => `(not ${testEmailSql(`${a}.email`)})`
const NOT_TEST_TENANT = (a: string) => `not ${testTenantFlagSql(a)}`

export type BusinessSnapshot = { exists: boolean; tenant_hash?: string; test_business?: boolean; status?: string } & Partial<Record<(typeof ISOLATION_KEYS)[number], number>>

async function one(c: C, sql: string, b: any[]) {
  return (await pg(c).raw(sql, b)).rows[0] ?? null
}

export async function businessSnapshot(c: C, ref: { handle: string; id?: string }): Promise<BusinessSnapshot> {
  const sel = `select id, status, settings from foulad_tenant where deleted_at is null and`
  const t = (ref.id ? await one(c, `${sel} id = ?`, [ref.id]) : null) ?? (await one(c, `${sel} handle = ?`, [ref.handle]))
  if (!t) return { exists: false }
  const s = (typeof t.settings === "string" ? JSON.parse(t.settings) : t.settings) ?? {}
  const r = await one(c,
    `with o as (select o.id, o.customer_id, o.email from "order" o join ${SC_LINK} l on l.sales_channel_id = o.sales_channel_id and l.deleted_at is null
                 where o.deleted_at is null and o.is_draft_order = false and o.status <> 'canceled' and l.foulad_tenant_id = ?),
          ro as (select o.id from o left join customer cu on cu.id = o.customer_id
                  where (cu.id is not null and ${realCustomer("cu")}) or (cu.id is null and not ${testEmailSql("o.email")}))
     select
       (select count(*)::int from ${CUST_LINK} l join customer cu on cu.id = l.customer_id and cu.deleted_at is null
         where l.foulad_tenant_id = ? and l.deleted_at is null and ${realCustomer("cu")}) as non_test_customers,
       (select count(*)::int from ro) as orders_by_non_test_customers,
       -- latest summary of THIS business's own orders only (no scan of every order summary)
       (select count(*)::int from ro cross join lateral (select os.totals from order_summary os where os.order_id = ro.id and os.deleted_at is null order by os.version desc limit 1) s
         where coalesce((s.totals->'raw_paid_total'->>'value')::numeric, 0) > 0) as paid_orders_by_non_test_customers,
       (select count(*)::int from foulad_merchant_payment_account a where a.tenant_id = ? and a.deleted_at is null and a.mode = 'live' and a.status <> 'removed') as live_payment_accounts,
       (select count(*)::int from foulad_marketplace_participation p
          join foulad_tenant other on other.id = case when p.merchant_tenant_id = ? then p.marketplace_tenant_id else p.merchant_tenant_id end
         where (p.merchant_tenant_id = ? or p.marketplace_tenant_id = ?) and p.deleted_at is null
           and p.status in ('pending', 'approved', 'suspended') and ${NOT_TEST_TENANT("other")}) as participations_with_real_businesses,
       (select count(*)::int from foulad_marketplace_listing ml join foulad_tenant mt on mt.id = ml.marketplace_tenant_id
         where ml.merchant_tenant_id = ? and ml.deleted_at is null and ml.status = 'published' and ${NOT_TEST_TENANT("mt")}) as listings_in_real_marketplaces,
       (select count(distinct m.actor_id)::int from foulad_tenant_member m
         where m.tenant_id = ? and m.actor_type = 'api_client' and m.deleted_at is null
           and exists (select 1 from foulad_tenant_member m2 join foulad_tenant t2 on t2.id = m2.tenant_id join foulad_api_client ac on ac.id = m2.actor_id and ac.status = 'active'
                        where m2.actor_type = 'api_client' and m2.actor_id = m.actor_id and m2.deleted_at is null and ${NOT_TEST_TENANT("t2")})) as credentials_on_real_businesses`,
    Array(8).fill(t.id)
  )
  return { exists: true, tenant_hash: hash(t.id), test_business: s.test_business === true, status: t.status, ...r }
}

export type Alert = { handle: string; kind: "disappeared" | "reappeared" | "qa_flag_changed" | "status_changed" | "isolation_degraded"; detail: string }

/** Changes between two runs that the owner must see. No alert on the first run (no baseline). */
export function compareSnapshots(prev: Record<string, BusinessSnapshot> | null | undefined, cur: Record<string, BusinessSnapshot>): Alert[] {
  if (!prev) return []
  const alerts: Alert[] = []
  for (const [handle, now] of Object.entries(cur)) {
    const was = prev[handle]
    if (!was) continue
    if (was.exists && !now.exists) { alerts.push({ handle, kind: "disappeared", detail: "designated business no longer found" }); continue }
    if (!was.exists && now.exists) { alerts.push({ handle, kind: "reappeared", detail: "designated business found again" }); continue }
    if (!now.exists) continue
    if (was.test_business !== now.test_business) alerts.push({ handle, kind: "qa_flag_changed", detail: `test_business ${was.test_business} -> ${now.test_business}` })
    if (was.status !== now.status) alerts.push({ handle, kind: "status_changed", detail: `status ${was.status} -> ${now.status}` })
    for (const k of ISOLATION_KEYS) {
      if ((was[k] ?? 0) === 0 && (now[k] ?? 0) > 0) alerts.push({ handle, kind: "isolation_degraded", detail: `${k} 0 -> ${now[k]}` })
    }
  }
  return alerts
}

/** The job body. Returns the details stored on the job's heartbeat row. */
export async function runQaIsolationMonitor(c: C) {
  const gov = c.resolve(AGENT_GOVERNANCE_MODULE)
  const [row] = await gov.listJobRuns({ name: QA_ISOLATION_JOB }, { take: 1 })
  const previous = (row?.details as any)?.snapshot ?? null
  try {
    return await monitorFrom(c, previous)
  } catch (e: any) {
    // Keep the baseline: the heartbeat stores e.keep with the error, so the next run still compares and alerts.
    throw Object.assign(e instanceof Error ? e : new Error(String(e)), { keep: { snapshot: previous } })
  }
}

async function monitorFrom(c: C, previous: Record<string, BusinessSnapshot> | null) {
  const snapshot: Record<string, BusinessSnapshot> = {}
  const errors: Record<string, string> = {}
  for (const b of DESIGNATED_QA_BUSINESSES) {
    try {
      snapshot[b.handle] = await businessSnapshot(c, b)
    } catch (e: any) {
      errors[b.handle] = String(e?.message ?? e).slice(0, 160)
      if (previous?.[b.handle]) snapshot[b.handle] = previous[b.handle] // keep the baseline; never alert on a failed read
    }
  }
  const alerts = compareSnapshots(previous, snapshot)
  const log = c.resolve("logger")
  if (alerts.length) {
    log?.warn?.(`[sedra] QA isolation monitor: ${alerts.length} change(s): ${JSON.stringify(alerts)}`)
    try {
      const admins = await c.resolve(TENANT_MODULE).listPlatformAdmins({}, { take: 50 })
      await notifyUsers(c, admins.map((a: any) => a.user_id), {
        title: "QA isolation changed",
        body: alerts.slice(0, 3).map((a) => `${a.handle}: ${a.detail}`).join("; ") + (alerts.length > 3 ? ` (+${alerts.length - 3} more)` : ""),
        data: { type: "qa_monitoring", alerts: String(alerts.length) },
      })
    } catch (e: any) {
      log?.error?.(`[sedra] QA isolation monitor notification failed: ${e?.message ?? e}`)
    }
  } else {
    log?.info?.(`[sedra] QA isolation monitor: no change (${Object.keys(snapshot).length} designated businesses)`)
  }
  return { checked_at: new Date().toISOString(), baseline: !previous, snapshot, alerts, ...(Object.keys(errors).length ? { errors } : {}) }
}

/** Latest stored result (for the admin overview's qa_activity). */
export async function latestQaIsolation(c: C) {
  const [row] = await c.resolve(AGENT_GOVERNANCE_MODULE).listJobRuns({ name: QA_ISOLATION_JOB }, { take: 1 })
  if (!row) return { status: "never_run" as const }
  return { status: row.status, last_finished_at: row.last_finished_at, ...(row.details ?? {}) }
}
