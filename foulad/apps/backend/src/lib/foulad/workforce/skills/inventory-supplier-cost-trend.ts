import { defineSkill } from "../engine"
import { changePct } from "../ops-engines"
import { addDays, erpReport, num } from "../finance-kit"
import { aadvice, accounting, fact, moneyOf, monthOf, obreach, onotice, otask, ymd } from "../ops-kit"
import type { Breach } from "../types"

/**
 * Ali: what you pay per unit is rising. Unit cost per SKU is the books' cost of goods sold divided by units sold (product
 * profitability), compared between the last 30 days and the 90 days before. Accounting figures only; the selling margin is shown when
 * the books have the revenue. Price changes are Sara's and the owner's decision: only a review task is prepared.
 */
export default defineSkill({
  key: "inventory.supplier_cost_trend",
  version: "1.0.0",
  specialist: "inventory",
  kind: "monitor",
  title: { en: "Rising purchase costs", ar: "ارتفاع تكاليف الشراء" },
  description: {
    en: "Monthly: lists items whose cost per unit in your books rose noticeably against the previous months, with the margin left, and prepares a task to renegotiate or review prices.",
    ar: "شهريًا: يعرض المنتجات التي ارتفعت تكلفة وحدتها في دفاترك بوضوح مقارنة بالأشهر السابقة، مع الهامش المتبقي، ويجهّز مهمة للتفاوض أو لمراجعة الأسعار.",
  },
  triggers_text: { en: "Daily check; one finding per month.", ar: "فحص يومي؛ نتيجة واحدة كل شهر." },
  covers: ["inventory.supplier_cost_trend@1"],
  params: {
    increase_pct: { type: "integer", min: 3, max: 200, default: 10, label: { en: "Cost rise to flag (%)", ar: "ارتفاع التكلفة للتنبيه (%)" }, help: { en: "Cost per unit in the last 30 days against the 90 days before.", ar: "تكلفة الوحدة في آخر 30 يومًا مقارنة بالـ 90 يومًا قبلها." } },
    min_units: { type: "integer", min: 1, max: 1000, default: 5, label: { en: "Smallest units sold in each period", ar: "أقل وحدات مباعة في كل فترة" }, help: { en: "Avoids judging items that barely sold.", ar: "لتجنب الحكم على منتجات بالكاد بيعت." } },
  },
  capabilities: ["finance.erp_report", "memory.assignments.save"],
  events: [],
  schedule: { every_minutes: 1440 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const today = ymd(ctx.now)
    const recent = await erpReport(ctx, "product_profitability", { from: addDays(today, -29), to: today })
    const before = await erpReport(ctx, "product_profitability", { from: addDays(today, -119), to: addDays(today, -30) })
    if (!recent || !before) return { breaches: [], decision: { ledger_available: false } }
    const prior = new Map<string, any>((before.data.rows ?? []).map((r: any) => [String(r.sku), r]))
    const min = Number(ctx.params.min_units), thr = Number(ctx.params.increase_pct)
    const rows: any[] = []
    for (const r of recent.data.rows ?? []) {
      const p = prior.get(String(r.sku))
      const q1 = num(r.qty), c1 = num(r.cogs), q0 = p ? num(p.qty) : NaN, c0 = p ? num(p.cogs) : NaN
      if (!(q1 >= min) || !(q0 >= min) || !(c1 > 0) || !(c0 > 0)) continue
      const u1 = c1 / q1, u0 = c0 / q0, ch = changePct(u0, u1)
      if (ch === null || ch < thr) continue
      const rev = num(r.revenue)
      rows.push({ sku: String(r.sku), name: String(r.name ?? r.sku), unit_cost_before: Math.round(u0 * 1000) / 1000, unit_cost_now: Math.round(u1 * 1000) / 1000, change_pct: ch, margin_now_pct: rev > 0 ? Math.round(((rev - c1) / rev) * 1000) / 10 : null })
    }
    rows.sort((a, b) => b.change_pct - a.change_pct)
    const top = rows.slice(0, 5)
    if (!top.length) return { breaches: [], decision: { ledger_available: true, flagged: 0 } }
    const cur = recent.currency
    const advice = aadvice({
      what: { en: `Your cost per unit rose on ${rows.length} items, most on ${top[0].name} (+${top[0].change_pct}%).`, ar: `ارتفعت تكلفة الوحدة في ${rows.length} منتجات، وأكثرها في ${top[0].name} (+${top[0].change_pct}%).` },
      why: { en: "A higher cost shrinks your margin unless you change the price or the supplier.", ar: "ارتفاع التكلفة يقلّص هامشك ما لم تغيّر السعر أو المورد." },
      recommend: { en: "Ask the supplier about the increase, compare other suppliers, or review the selling price.", ar: "اسأل المورد عن الزيادة، وقارن موردين آخرين، أو راجع سعر البيع." },
      specialist: "sales", action: { en: "Review the items.", ar: "راجع المنتجات." }, target: { screen: "finance.reports", id: "product_profitability" },
      supporting: top.slice(0, 3).flatMap((r) => [accounting(`${r.name}: cost per unit now`, `${r.name}: تكلفة الوحدة الآن`, moneyOf(r.unit_cost_now, cur)), accounting(`${r.name}: before`, `${r.name}: سابقًا`, moneyOf(r.unit_cost_before, cur))]).concat(top[0].margin_now_pct !== null ? [fact(`${top[0].name}: margin now (%)`, `${top[0].name}: الهامش الآن (%)`, top[0].margin_now_pct)] : []).slice(0, 6),
      prepared: [otask(ctx, { id: "review_costs", label: { en: "Add a task to review these costs", ar: "أضف مهمة لمراجعة هذه التكاليف" }, title: "Review rising purchase costs", detail: top.map((r) => `${r.name} (${r.sku}): ${moneyOf(r.unit_cost_before, cur)} to ${moneyOf(r.unit_cost_now, cur)} per unit (+${r.change_pct}%)`).join("\n"), priority: "normal", dueInDays: 7, target: { screen: "finance.reports", id: "product_profitability" } })],
    })
    const b: Breach = obreach(`cost_trend:${monthOf(ctx.now)}`, "inventory", monthOf(ctx.now), "warning", "Rising purchase costs", advice, { items: top })
    return { breaches: [b], decision: { ledger_available: true, flagged: rows.length } }
  },
  notice: onotice({ en: "Your purchase costs are rising", ar: "تكاليف الشراء لديك ترتفع" }, () => ({ en: "Your purchase costs are rising", ar: "تكاليف الشراء لديك ترتفع" })),
})
