import { defineSkill } from "../engine"
import { fill, listOf, money } from "../text"
import type { Breach } from "../types"

const OPEN_STEPS = ["placed", "accepted", "preparing"]
const PAGE = 100
const MAX_PAGES = 3
const LOOKBACK_DAYS = 14

/**
 * Khalid (manager): large order review (catalogue manager.large_order_review@1). An order at or above the merchant's
 * amount, in the business currency, that is still being prepared opens one episode: the managers and owners are told
 * once so a person can look at stock, delivery and payment before it goes out. Ready, fulfilled or canceled orders
 * resolve it. Reads orders.list only; it never changes an order and never touches money. Amounts of another currency
 * are never compared or added to the business currency.
 */
export default defineSkill({
  key: "manager.large_order_review",
  version: "1.0.0",
  specialist: "manager",
  kind: "monitor",
  title: { en: "Large order review", ar: "مراجعة الطلبات الكبيرة" },
  description: {
    en: "Tells the managers and owners once when an order above your amount is placed and still being prepared, so a person can check it before it goes out. It never changes an order.",
    ar: "يبلّغ المديرين والمالكين مرة واحدة عند تسجيل طلب يتجاوز المبلغ الذي تحدده وما زال قيد التجهيز، ليراجعه شخص قبل خروجه. لا يغيّر أي طلب.",
  },
  triggers_text: { en: "When orders are placed, prepared, fulfilled or canceled, and every 30 minutes.", ar: "عند تسجيل الطلبات أو تجهيزها أو تنفيذها أو إلغائها، وكل 30 دقيقة." },
  covers: ["manager.large_order_review@1"],
  params: {
    amount: { type: "integer", min: 1, max: 1000000, default: 500, label: { en: "Large order amount", ar: "مبلغ الطلب الكبير" }, help: { en: "In your business currency. Orders at or above this amount are flagged.", ar: "بعملة نشاطك. تُنبَّه الطلبات التي تبلغ هذا المبلغ أو تتجاوزه." } },
  },
  capabilities: ["orders.list"],
  events: ["order.placed", "order.canceled", "order.fulfillment_created", "foulad.order.preparation_changed"],
  schedule: { every_minutes: 30 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const threshold = Number(ctx.params.amount)
    const currency = String(ctx.tenant.currency).toLowerCase()
    const since = new Date(ctx.now.getTime() - LOOKBACK_DAYS * 864e5).toISOString()
    const orders: any[] = []
    let total = 0
    for (let p = 0; p < MAX_PAGES; p++) {
      const r: any = await ctx.call("orders.list", { fulfillment_status: "not_fulfilled", since, limit: PAGE, offset: p * PAGE })
      orders.push(...(r.orders ?? []))
      total = Number(r.count ?? orders.length)
      if ((r.orders ?? []).length < PAGE) break
    }
    const breaches: Breach[] = []
    let skippedCurrency = 0
    let skippedSandbox = 0
    for (const o of orders) {
      if (o.status === "canceled" || !OPEN_STEPS.includes(o.preparation_status)) continue
      // orders.list returns is_sandbox per order (order-queries.ts orderMeta: a sandbox payment, or any order of a test business).
      // Fail closed: only an explicit false counts on a real business, so a missing field never lets a sandbox order through.
      if (o.is_sandbox !== false && !ctx.tenant.is_test) { skippedSandbox++; continue }
      if (String(o.currency_code ?? "").toLowerCase() !== currency) { skippedCurrency++; continue }
      if (!(Number(o.total) >= threshold)) continue
      breaches.push({
        subject_key: `order_large:${o.id}`, subject_type: "order", subject_id: o.id, severity: "info",
        data: { label: `#${o.display_id}`, display_id: o.display_id, amount: Number(o.total), currency_code: o.currency_code, placed_at: o.created_at, step: o.preparation_status, payment_status: o.payment_status },
      })
    }
    return { breaches, next_check_at: null, decision: { orders_checked: orders.length, threshold, currency, large_open: breaches.length, other_currency_skipped: skippedCurrency, sandbox_skipped: skippedSandbox, orders_total: total, truncated: total > orders.length } }
  },
  notice(ctx, kind, eps) {
    if (kind !== "opened") return null
    const items = listOf(eps.map((e: any) => `${e.data?.label ?? e.subject_id} (${money(e.data?.amount ?? "", e.data?.currency_code ?? "")})`), 4)
    return {
      severity: "info",
      title: { en: eps.length === 1 ? `Large order ${eps[0].data?.label}` : `${eps.length} large orders`, ar: eps.length === 1 ? `طلب كبير ${eps[0].data?.label}` : `${eps.length} طلبات كبيرة` },
      body: fill({ en: "At or above {n} {c}, still being prepared: {items}. Please review before it goes out.", ar: "بلغ {n} {c} أو أكثر وما زال قيد التجهيز: {items}. يُرجى مراجعته قبل خروجه." }, { n: Number(ctx.params.amount), c: String(ctx.tenant.currency).toUpperCase(), items }),
    }
  },
})
