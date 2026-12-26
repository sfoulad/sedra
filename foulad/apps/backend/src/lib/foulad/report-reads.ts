import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { TenantScope, vendorOrderShares } from "./scope"
import { listTenantOrders } from "./capabilities/orders"
import { withReportSlot } from "./sales-aggregates"

/**
 * Bounded order reads for money reports.
 *
 * A report must know EVERY currency its period holds (a currency sold only in an old order must still be seen), but it must
 * not load every order of an arbitrary period into memory (a viewer could ask for 1970 on a business with 200k orders; the
 * platform comparison repeats that per business). So detection and summing are separated:
 *  1. one indexed `select distinct currency_code` over the tenant's sales channels and the period finds the currencies
 *     (at most MAX_CURRENCIES; more sets `truncated`);
 *  2. the newest `reportRowCap()` orders of EACH currency are read for the sums (default 1000, as before #460), and
 *     `truncated` is true as soon as one currency had more.
 * `truncated` is therefore a real value: false means every order of the period is in the figures.
 */
export const REPORT_ROW_CAP_DEFAULT = 1000
export const MAX_CURRENCIES = 20

/** Orders read per currency for a report (env SEDRA_REPORT_ROW_CAP, a positive integer; mainly for tests). */
export const reportRowCap = (): number => {
  const v = Number(process.env.SEDRA_REPORT_ROW_CAP)
  return Number.isInteger(v) && v > 0 ? v : REPORT_ROW_CAP_DEFAULT
}

export type BoundedOrders = { rows: any[]; truncated: boolean; truncated_currencies: string[]; currencies: string[] }

/**
 * Orders of the caller's business (or vendor share) in [from, to] (`to` inclusive unless `exclusiveTo`), grouped-ready:
 * the newest `reportRowCap()` per currency. Same tenant, sales-channel and vendor scoping as `listTenantOrders`.
 */
export async function boundedPeriodOrders(ctx: any, o: { from: Date; to: Date; exclusiveTo?: boolean; fields: string[] }): Promise<BoundedOrders> {
  // The vendor-seat report read takes the same per-instance report slot as the SQL aggregates (it is never nested inside one).
  return withReportSlot(ctx.tenantId, () => boundedPeriodOrders_(ctx, o))
}

async function boundedPeriodOrders_(ctx: any, o: { from: Date; to: Date; exclusiveTo?: boolean; fields: string[] }): Promise<BoundedOrders> {
  const empty: BoundedOrders = { rows: [], truncated: false, truncated_currencies: [], currencies: [] }
  const scIds = await TenantScope.salesChannelIds(ctx.container, ctx.tenantId)
  if (!scIds.length) return empty
  const shares = await vendorOrderShares(ctx)
  if (shares && shares.size === 0) return { ...empty, truncated: !!(shares as any).truncated }
  const binds: any[] = [scIds, o.from.toISOString(), o.to.toISOString()]
  if (shares) binds.push([...shares.keys()])
  const { rows: codes } = await ctx.container.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
    `select distinct o.currency_code from "order" o where o.deleted_at is null and o.is_draft_order = false and o.sales_channel_id = any(?)
        and o.created_at >= ? and o.created_at ${o.exclusiveTo ? "<" : "<="} ? ${shares ? "and o.id = any(?)" : ""} limit ${MAX_CURRENCIES + 1}`, binds)
  // A null or empty code (not expected: the column is NOT NULL) is still read, so its orders land in the `unknown_currency` group instead of vanishing.
  const raw: Array<string | null> = [...new Set<string | null>(codes.map((r: any) => (typeof r.currency_code === "string" ? r.currency_code : null)))]
  const cap = reportRowCap()
  const rows: any[] = []
  const truncatedCurrencies: string[] = []
  for (const code of raw.slice(0, MAX_CURRENCIES)) {
    const got = (await listTenantOrders(ctx, { created_at: { $gte: o.from.toISOString(), [o.exclusiveTo ? "$lt" : "$lte"]: o.to.toISOString() }, currency_code: code }, cap + 1, 0, o.fields, shares)).rows as any[]
    if (got.length > cap) { truncatedCurrencies.push(String(code ?? "").toLowerCase()); rows.push(...got.slice(0, cap)) } else rows.push(...got)
  }
  return {
    rows,
    truncated: truncatedCurrencies.length > 0 || raw.length > MAX_CURRENCIES || !!(shares as any)?.truncated,
    truncated_currencies: truncatedCurrencies,
    currencies: raw.slice(0, MAX_CURRENCIES).map((c) => String(c ?? "").toLowerCase()),
  }
}
