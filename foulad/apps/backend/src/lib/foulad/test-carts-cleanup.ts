import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { insertMigrationAudit, type AuditInserter } from "./migration-audit"
import { TenantScope } from "./scope"

/**
 * Owner-approved clean-up of the six abandoned test carts a storefront assessment left on the real business
 * Foulad Store on 2026-12-02 (owner instruction 2026-12-02). Carts cannot be deleted through the Store API or MCP,
 * so this is a run-once migration script with a dry-run report and an exact approved list (pattern of CORE-021).
 *
 * Selection (read only): carts of the business's sales channel, created inside [WINDOW_START, WINDOW_END), not
 * completed, not deleted and with no order. More than MAX_CANDIDATES candidates is refused (nothing is changed).
 *
 * Real-data proof, computed IN THE DATABASE so no personal value is ever read into the process or logged. Per
 * candidate: email is null or ends in @example.com; customer_id is null; the phone of each address is null or the
 * fake +97336000000. Only booleans, the cart id, created_at, the line-item count and product handles are reported.
 *
 * Apply rule: a cart is soft-deleted only when every check is true AND its id is in the explicit approved list.
 * An empty list (the first deploy) only reports.
 */
export const TENANT_ID = "ten_01M8FVC7G6563JZZ8D54WYEME5"
export const WINDOW_START = "2026-12-02T07:30:00Z"
export const WINDOW_END = "2026-12-02T09:00:00Z"
export const MAX_CANDIDATES = 10
export const FAKE_PHONE = "+97336000000"
export const TEST_EMAIL_DOMAIN = "@example.com"
const ACTOR_ID = "migration:foulad-test-carts-cleanup"

export type CartFacts = {
  id: string
  created_at: string
  item_count: number
  product_handles: string[]
  /** Email is null or ends in @example.com. */
  email_ok: boolean
  /** customer_id is null. */
  customer_ok: boolean
  /** The shipping and billing address phones are each null or the fake phone. */
  phones_ok: boolean
  has_order: boolean
  completed: boolean
  has_payment_collection: boolean
}

export type Verification = { verified: boolean; failed: string[] }

/** Pure: every check must be true. Completed or ordered carts never verify, whatever the selection said. */
export function verifyCart(f: CartFacts): Verification {
  const failed: string[] = []
  if (!f.email_ok) failed.push("email")
  if (!f.customer_ok) failed.push("customer")
  if (!f.phones_ok) failed.push("phone")
  if (f.has_order) failed.push("has_order")
  if (f.completed) failed.push("completed")
  return { verified: failed.length === 0, failed }
}

/** Pure: the ids to delete = verified AND in the approved list, de-duplicated. Never an id that is not a candidate. */
export function selectApplicable(facts: CartFacts[], approvedIds: readonly string[]): string[] {
  const approved = new Set(approvedIds)
  const out: string[] = []
  for (const f of facts) if (approved.has(f.id) && verifyCart(f).verified && !out.includes(f.id)) out.push(f.id)
  return out
}

/** Facts for the candidate carts (read only; personal values stay in the database, only booleans come back). */
export async function candidateCartFacts(
  container: any, salesChannelIds: string[], windowStart: string = WINDOW_START, windowEnd: string = WINDOW_END
): Promise<CartFacts[]> {
  const { rows } = await container.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `select c.id, c.created_at,
            (c.email is null or lower(c.email) like ?) as email_ok,
            (c.customer_id is null) as customer_ok,
            ((sa.id is null or sa.phone is null or sa.phone = ?) and (ba.id is null or ba.phone is null or ba.phone = ?)) as phones_ok,
            false as has_order,
            false as completed,
            exists (select 1 from cart_payment_collection cpc where cpc.cart_id = c.id and cpc.deleted_at is null) as has_payment_collection,
            li.n as item_count, li.handles as product_handles
       from cart c
       left join cart_address sa on sa.id = c.shipping_address_id and sa.deleted_at is null
       left join cart_address ba on ba.id = c.billing_address_id and ba.deleted_at is null
       left join lateral (
         select count(*)::int as n, coalesce(array_agg(distinct x.product_handle) filter (where x.product_handle is not null), '{}') as handles
           from cart_line_item x where x.cart_id = c.id and x.deleted_at is null) li on true
      where c.deleted_at is null and c.completed_at is null
        and c.sales_channel_id = any(?)
        and c.created_at >= ?::timestamptz and c.created_at < ?::timestamptz
        and not exists (select 1 from order_cart oc where oc.cart_id = c.id and oc.deleted_at is null)
      order by c.created_at, c.id`,
    [`%${TEST_EMAIL_DOMAIN}`, FAKE_PHONE, FAKE_PHONE, salesChannelIds, windowStart, windowEnd]
  )
  return rows.map((r: any) => ({
    id: r.id,
    created_at: new Date(r.created_at).toISOString(),
    item_count: Number(r.item_count) || 0,
    product_handles: [...(r.product_handles ?? [])].sort(),
    email_ok: !!r.email_ok,
    customer_ok: !!r.customer_ok,
    phones_ok: !!r.phones_ok,
    has_order: !!r.has_order,
    completed: !!r.completed,
    has_payment_collection: !!r.has_payment_collection,
  }))
}

export type CleanupResult = {
  refused?: "no_sales_channel" | "too_many_candidates" | "error"
  error?: string
  candidates: number
  verified: number
  approved: number
  applied: number
  /** Approved ids that are not (or no longer) verified candidates; never deleted. */
  approved_not_applicable: number
  facts: CartFacts[]
}

export type CleanupOptions = {
  approvedIds: readonly string[]
  insertAudit?: AuditInserter
  windowStart?: string
  windowEnd?: string
  max?: number
}

/** The clean-up (exported for tests). Soft-deletes exactly the verified + approved carts, or nothing. Fails closed. */
export async function runTestCartsCleanup(container: any, opts: CleanupOptions): Promise<CleanupResult> {
  const approvedIds = [...new Set(opts.approvedIds)]
  const base: CleanupResult = { candidates: 0, verified: 0, approved: approvedIds.length, applied: 0, approved_not_applicable: 0, facts: [] }
  try {
    const channels = await TenantScope.salesChannelIds(container, TENANT_ID)
    if (!channels.length) return { ...base, refused: "no_sales_channel" }
    const facts = await candidateCartFacts(container, channels, opts.windowStart, opts.windowEnd)
    const counts = { ...base, facts, candidates: facts.length, verified: facts.filter((f) => verifyCart(f).verified).length }
    if (facts.length > (opts.max ?? MAX_CANDIDATES)) return { ...counts, refused: "too_many_candidates" }
    const ids = selectApplicable(facts, approvedIds)
    const out = { ...counts, approved_not_applicable: approvedIds.length - ids.length }
    if (!ids.length) return out
    await container.resolve(Modules.CART).softDeleteCarts(ids)
    const result = { ...out, applied: ids.length }
    try {
      const insertAudit = opts.insertAudit ?? insertMigrationAudit
      const pg = container.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      await pg.transaction(async (trx: any) => {
        for (const id of ids) {
          await insertAudit(trx, {
            actor_id: ACTOR_ID, tenant_id: TENANT_ID, capability: "carts.cleanup_test", action_class: "write", channel: "migration.cleanup",
            input_redacted: { cart_id: id, approval: "owner instruction 2026-12-02" },
            result_summary: { soft_deleted: true },
          })
        }
      })
    } catch {
      // The audit row is best effort: the soft delete is already done and must not be reported as failed.
    }
    return result
  } catch (e: any) {
    // Fails closed: only the error's class/code is kept (an error message could quote row data).
    return { ...base, refused: "error", error: String(e?.code ?? e?.name ?? "Error").slice(0, 40) }
  }
}

export function describeCart(f: CartFacts, approvedIds: readonly string[]) {
  const v = verifyCart(f)
  return (
    `foulad-test-carts-cleanup cart=${f.id} created_at=${f.created_at} items=${f.item_count} handles=${f.product_handles.join(",") || "-"} ` +
    `email_ok=${f.email_ok} customer_ok=${f.customer_ok} phones_ok=${f.phones_ok} payment_collection=${f.has_payment_collection} ` +
    `verified=${v.verified} approved=${approvedIds.includes(f.id)}`
  )
}

export function summaryLine(r: CleanupResult) {
  return `foulad-test-carts-cleanup: candidates=${r.candidates} verified=${r.verified} approved=${r.approved} applied=${r.applied}`
}
