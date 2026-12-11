import { defineSkill } from "../engine"
import { addDays } from "../finance-kit"
import { aadvice, accounting, commerce, fact, label, loadProductSales, loadStock, loadUnitCosts, moneyOf, monthOf, obreach, onotice, otask, ymd } from "../ops-kit"
import type { Breach } from "../types"

/**
 * Ali: slow and dead stock. Dead: units in stock and none sold in the period. Slow: it sells, but the stock would take longer than the
 * slow-cover period to sell. Value is the ledger's unit cost times the units (`accounting`), or "not available". Only judged when the
 * product sales list is complete and the business has existed longer than the period; otherwise silent. A promotion is a decision for
 * a person (Noor can help): only a task is prepared.
 */
export default defineSkill({
  key: "inventory.dead_stock",
  version: "1.0.0",
  specialist: "inventory",
  kind: "monitor",
  title: { en: "Slow and dead stock", ar: "المخزون البطيء والراكد" },
  description: {
    en: "Monthly: lists items with stock that have not sold for months or would take very long to sell, with the money tied up where your books have the cost, and prepares a review task.",
    ar: "شهريًا: يعرض المنتجات التي لديها مخزون ولم تُبع منذ أشهر أو ستحتاج وقتًا طويلًا جدًا للبيع، مع المبلغ المجمّد حيث تتوفر التكلفة في دفاترك، ويجهّز مهمة مراجعة.",
  },
  triggers_text: { en: "Daily check; one finding per month.", ar: "فحص يومي؛ نتيجة واحدة كل شهر." },
  covers: ["inventory.dead_stock@1"],
  params: {
    no_sale_days: { type: "integer", min: 30, max: 365, default: 90, label: { en: "No sale for (days)", ar: "دون بيع لمدة (أيام)" }, help: { en: "An item with stock and no sale in this time is dead stock.", ar: "المنتج الذي لديه مخزون ولم يُبع خلال هذه المدة يُعدّ راكدًا." } },
    slow_cover_days: { type: "integer", min: 60, max: 730, default: 180, label: { en: "Slow when stock lasts more than (days)", ar: "بطيء عندما يكفي المخزون أكثر من (أيام)" }, help: { en: "At the average pace over the period above.", ar: "بحسب متوسط السرعة خلال المدة أعلاه." } },
    min_units: { type: "integer", min: 1, max: 10000, default: 3, label: { en: "Smallest stock to report (units)", ar: "أصغر مخزون للإبلاغ (وحدات)" }, help: { en: "Ignore items with fewer units.", ar: "تجاهل المنتجات الأقل من هذه الوحدات." } },
  },
  capabilities: ["inventory.levels.list", "reports.product_performance", "finance.erp_report", "memory.assignments.save"],
  events: [],
  schedule: { every_minutes: 1440 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const days = Number(ctx.params.no_sale_days)
    const created = ctx.tenant.created_at ? new Date(ctx.tenant.created_at).getTime() : 0
    if (created && ctx.now.getTime() - created < days * 864e5) return { breaches: [], decision: { enough_history: false } }
    const stock = await loadStock(ctx)
    const sales = await loadProductSales(ctx, days)
    if (!stock || !sales || !sales.complete) return { breaches: [], decision: { judged: false } }
    const byProduct = new Map<string, { name: string; units: number; skus: { sku: string; units: number }[] }>()
    for (const s of stock) {
      if (!s.product_id) continue
      const c = byProduct.get(s.product_id) ?? { name: s.product ?? s.sku ?? "item", units: 0, skus: [] }
      if (s.available > 0) { c.units += s.available; if (s.sku) c.skus.push({ sku: String(s.sku), units: s.available }) }
      byProduct.set(s.product_id, c)
    }
    const today = ymd(ctx.now)
    const costs = await loadUnitCosts(ctx, addDays(today, -89), today)
    const rows: any[] = []
    for (const [pid, p] of byProduct) {
      if (p.units < Number(ctx.params.min_units)) continue
      const sold = sales.units.get(pid) ?? 0
      const dead = sold === 0
      const cover = sold > 0 ? p.units / (sold / days) : null
      if (!dead && !(cover !== null && cover > Number(ctx.params.slow_cover_days))) continue
      const known = costs ? p.skus.filter((k) => costs.costs.has(k.sku)) : []
      const value = known.length && known.length === p.skus.length ? known.reduce((a, k) => a + k.units * costs!.costs.get(k.sku)!.unit_cost, 0) : null
      rows.push({ product_id: pid, name: p.name, state: dead ? "dead" : "slow", units: p.units, sold_in_period: sold, days_to_sell: cover === null ? null : Math.round(cover), value: value === null ? null : Math.round(value * 1000) / 1000, value_source: value === null ? null : "accounting" })
    }
    rows.sort((a, b) => (b.value ?? -1) - (a.value ?? -1) || b.units - a.units)
    const top = rows.slice(0, 8)
    if (!top.length) return { breaches: [], decision: { judged: true, flagged: 0 } }
    const cur = costs?.currency ?? ""
    const known = top.filter((r) => r.value !== null), tied = known.reduce((a, r) => a + r.value, 0)
    const dead = rows.filter((r) => r.state === "dead").length
    const names = top.slice(0, 3).map((r) => r.name).join(", ")
    const advice = aadvice({
      what: { en: `${rows.length} items are selling slowly or not at all (${dead} with no sale in ${days} days): ${names}.`, ar: `${rows.length} منتجات تُباع ببطء أو لا تُباع (${dead} دون أي بيع خلال ${days} يومًا): ${names}.` },
      why: { en: "Stock that does not sell ties up money and space, and may go out of date.", ar: "المخزون الذي لا يُباع يجمّد المال والمساحة وقد يتقادم." },
      recommend: { en: "Decide for each: discount or bundle it, return it to the supplier, or stop reordering.", ar: "قرّر لكل منها: خصم أو حزمة، أو إرجاعه للمورد، أو التوقف عن إعادة طلبه." },
      specialist: "marketing", action: { en: "Review the list; your marketing assistant can help with a promotion.", ar: "راجع القائمة؛ يمكن لمساعد التسويق المساعدة في عرض ترويجي." }, target: { screen: "reports.inventory" },
      supporting: [commerce("Items slow or dead", "منتجات بطيئة أو راكدة", rows.length), commerce("With no sale in the period", "دون بيع في المدة", dead), ...(known.length && cur ? [accounting(`Money tied up (${known.length} costed items)`, `المبلغ المجمّد (${known.length} منتجات لها تكلفة)`, moneyOf(tied, cur))] : [fact("Money tied up", "المبلغ المجمّد", "Not available from your books yet")])],
      prepared: [otask(ctx, { id: "review_slow_stock", label: { en: "Add a task to review slow stock", ar: "أضف مهمة لمراجعة المخزون البطيء" }, title: "Review slow and dead stock", detail: top.map((r) => `${r.name}: ${r.units} units, ${r.state === "dead" ? `no sale in ${days} days` : `about ${r.days_to_sell} days to sell`}${r.value !== null ? `, cost ${moneyOf(r.value, cur)}` : ""}`).join("\n"), priority: "low", dueInDays: 7 })],
    })
    const b: Breach = obreach(`dead_stock:${monthOf(ctx.now)}`, "inventory", monthOf(ctx.now), "info", "Slow and dead stock", advice, { items: top, period_days: days })
    return { breaches: [b], decision: { judged: true, flagged: rows.length } }
  },
  notice: onotice({ en: "Some stock is not selling", ar: "بعض المخزون لا يُباع" }, () => ({ en: "Some stock is not selling", ar: "بعض المخزون لا يُباع" }), "info"),
})
