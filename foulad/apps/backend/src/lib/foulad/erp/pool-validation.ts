import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../../../modules/tenant"
import { erpBusinessId, erpBusinessOf } from "./business"
import { TenantScope } from "../scope"
import { isTestBusiness } from "../test-business"

/**
 * Read-only routing check for the two synthetic pool businesses (owner-approved pooled-accounting validation, 2026-12-11).
 * Selects only: it never requests a ledger, enqueues or changes anything, and never prints a payload.
 *
 * Fails (ok false) when a synthetic business or its ledger is missing, when an outbox row of one carries the other's
 * `erp_business_id`, when any row of a synthetic tenant carries an id other than its own, when a row of a non-synthetic business
 * carries a synthetic `erp_business_id`, or when the two businesses share a non-empty ERP company.
 */
export const POOL_HANDLES = ["qa-pool-a", "qa-pool-b"] as const

export type PoolLine = {
  kind: "business"
  handle: string
  tenant_id: string | null
  test_business: boolean
  erp_business_id: string | null
  expected_erp_business_id: string | null
  erp_company: string | null
  ledger: string
  outbox_by_type: Record<string, number>
  outbox_by_erp_business_id: Record<string, number>
  products: number
  members: number
}
export type PoolReport = { ok: boolean; violations: string[]; lines: PoolLine[] }

const pg = (c: any) => c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
const tally = (rows: Array<{ k: string; n: number }>) => Object.fromEntries(rows.map((r) => [r.k, r.n])) as Record<string, number>

export async function verifyPoolRouting(c: any): Promise<PoolReport> {
  const violations: string[] = []
  const lines: PoolLine[] = []
  const tenants = c.resolve(TENANT_MODULE)
  const known: Array<{ handle: string; id: string; expected: string }> = []
  for (const handle of POOL_HANDLES) {
    const [t] = await tenants.listTenants({ handle }, { take: 1 })
    if (!t) {
      violations.push(`${handle}:tenant_missing`)
      lines.push({ kind: "business", handle, tenant_id: null, test_business: false, erp_business_id: null, expected_erp_business_id: null, erp_company: null, ledger: "none", outbox_by_type: {}, outbox_by_erp_business_id: {}, products: 0, members: 0 })
      continue
    }
    const biz = await erpBusinessOf(c, t.id)
    const expected = erpBusinessId(t.id)
    const byType = await pg(c).raw(`select type as k, count(*)::int as n from foulad_erp_outbox where tenant_id = ? and deleted_at is null group by type order by type`, [t.id])
    const byBiz = await pg(c).raw(`select erp_business_id as k, count(*)::int as n from foulad_erp_outbox where tenant_id = ? and deleted_at is null group by erp_business_id order by erp_business_id`, [t.id])
    const productIds = await TenantScope.productIds(c, t.id)
    const members = await tenants.listTenantMembers({ tenant_id: t.id }, { take: 200 })
    if (!isTestBusiness(t)) violations.push(`${handle}:not_test_business`)
    if (!biz) violations.push(`${handle}:ledger_missing`)
    else if (biz.erp_business_id !== expected) violations.push(`${handle}:erp_business_id_not_derived_from_tenant`)
    known.push({ handle, id: t.id, expected })
    lines.push({
      kind: "business", handle, tenant_id: t.id, test_business: isTestBusiness(t), erp_business_id: biz?.erp_business_id ?? null, expected_erp_business_id: expected,
      erp_company: biz?.erp_company ?? null, ledger: biz?.state ?? "none", outbox_by_type: tally(byType.rows), outbox_by_erp_business_id: tally(byBiz.rows),
      products: productIds.length, members: members.length,
    })
  }
  for (const k of known) {
    // Both directions: every row of this tenant, and every row (of any tenant) that names this erp business id.
    const own = await pg(c).raw(`select count(*)::int as n from foulad_erp_outbox where tenant_id = ? and erp_business_id <> ? and deleted_at is null`, [k.id, k.expected])
    if (own.rows[0].n) violations.push(`${k.handle}:outbox_rows_with_foreign_erp_business_id:${own.rows[0].n}`)
    const named = await pg(c).raw(`select count(*)::int as n from foulad_erp_outbox where erp_business_id = ? and tenant_id <> ? and deleted_at is null`, [k.expected, k.id])
    if (named.rows[0].n) violations.push(`${k.handle}:erp_business_id_used_by_other_tenant:${named.rows[0].n}`)
  }
  const [a, b] = lines
  if (a.erp_company && a.erp_company === b.erp_company) violations.push("pool:same_erp_company")
  return { ok: violations.length === 0, violations, lines }
}
