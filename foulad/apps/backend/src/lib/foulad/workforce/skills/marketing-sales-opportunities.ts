import { defineSkill } from "../engine"
import { reportIncomplete } from "../../currency-totals"
import { fact } from "../advice"
import { mkadvice, mkbreach, mknotice, mktask } from "../marketing-kit"
import type { Breach } from "../types"

const dayMs = 864e5

/**
 * Noor: a marketing opportunity from sales data. A product whose units sold rose sharply against the 30 days before, and that is in
 * stock, is worth featuring (campaign or home page). Units only, so no currency is ever mixed. Out-of-stock products are never
 * promoted (Ali owns restocking). Prepares a task; nothing is published or discounted.
 */
export default defineSkill({
  key: "marketing.sales_opportunities",
  version: "1.0.0",
  specialist: "marketing",
  kind: "monitor",
  title: { en: "Products worth promoting", ar: "منتجات تستحق الترويج" },
  description: {
    en: "Finds in-stock products whose sales rose sharply over the last 30 days and suggests featuring them. It adds a task and changes nothing.",
    ar: "يجد منتجات متوفرة ارتفعت مبيعاتها كثيرًا خلال آخر 30 يومًا ويقترح إبرازها. يضيف مهمة ولا يغيّر شيئًا.",
  },
  triggers_text: { en: "Once a day.", ar: "مرة كل يوم." },
  covers: ["marketing.sales_opportunities@1"],
  params: {
    min_units: { type: "integer", min: 3, max: 500, default: 8, label: { en: "At least this many units", ar: "وحدات لا تقل عن" }, help: { en: "Units sold in the last 30 days.", ar: "الوحدات المباعة في آخر 30 يومًا." } },
    rise_pct: { type: "percentage", min: 20, max: 500, default: 50, label: { en: "Rise of at least", ar: "ارتفاع لا يقل عن" }, help: { en: "Against the 30 days before.", ar: "مقارنة بالـ 30 يومًا السابقة." } },
  },
  capabilities: ["reports.product_performance", "catalog.products.get"],
  events: [],
  schedule: { every_minutes: 1440 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const to = ctx.now, mid = new Date(to.getTime() - 30 * dayMs), from = new Date(to.getTime() - 60 * dayMs)
    const [now30, prev30]: any[] = await Promise.all([
      ctx.tryCall("reports.product_performance", { from: mid.toISOString(), to: to.toISOString(), sort: "units", limit: 20 }),
      ctx.tryCall("reports.product_performance", { from: from.toISOString(), to: mid.toISOString(), sort: "units", limit: 100 }),
    ])
    if (!now30.ok || !prev30.ok || reportIncomplete(now30.data) || reportIncomplete(prev30.data)) return { breaches: [], decision: { available: false } }
    const prev = new Map<string, number>()
    for (const r of prev30.data?.products ?? []) if (r.product_id) prev.set(r.product_id, (prev.get(r.product_id) ?? 0) + Number(r.units ?? 0))
    const cur = new Map<string, { units: number; title: string }>()
    for (const r of now30.data?.products ?? []) if (r.product_id) cur.set(r.product_id, { units: (cur.get(r.product_id)?.units ?? 0) + Number(r.units ?? 0), title: String(r.title ?? r.product_id) })
    const rising = [...cur.entries()].map(([id, v]) => ({ id, ...v, before: prev.get(id) ?? 0 })).filter((x) => x.units >= Number(ctx.params.min_units) && x.before > 0 && (x.units - x.before) / x.before * 100 >= Number(ctx.params.rise_pct)).sort((a, b) => b.units - a.units || a.id.localeCompare(b.id)).slice(0, 3)
    const breaches: Breach[] = []
    for (const x of rising) {
      const g: any = await ctx.tryCall("catalog.products.get", { id: x.id })
      if (!g.ok || g.data?.status !== "published" || g.data?.stock_state === "out_of_stock") continue
      const rise = Math.round(((x.units - x.before) / x.before) * 100)
      const label = String(g.data?.title ?? x.title).slice(0, 120)
      const advice = mkadvice({
        what: { en: `${label} sold ${x.units} units in 30 days, ${rise}% more than before.`, ar: `${label} بيعت منه ${x.units} وحدة خلال 30 يومًا، بزيادة ${rise}% عن قبل.` },
        why: { en: "Rising demand is the cheapest time to put a product in front of more customers.", ar: "ارتفاع الطلب هو أرخص وقت لعرض المنتج على مزيد من العملاء." },
        recommend: { en: "Feature it in your next campaign or on the home page.", ar: "أبرزه في حملتك القادمة أو في الصفحة الرئيسية." },
        action: { en: "Open the product.", ar: "افتح المنتج." }, target: { screen: "catalog.products", id: x.id },
        supporting: [fact("Units, last 30 days", "الوحدات، آخر 30 يومًا", String(x.units), "commerce_estimate"), fact("Units, 30 days before", "الوحدات، الـ 30 يومًا قبلها", String(x.before), "commerce_estimate"), fact("Stock", "المخزون", String(g.data?.stock_state ?? "-"))],
        prepared: [mktask(ctx, { id: "feature_rising_product", label: { en: "Add a task to feature this product", ar: "أضف مهمة لإبراز هذا المنتج" }, title: `Feature ${label}`.slice(0, 160), detail: `${label} sold ${x.units} units in 30 days against ${x.before} before.`, target: { screen: "catalog.products", id: x.id } })],
      })
      breaches.push(mkbreach(`rising_product:${x.id}`, "product", x.id, "info", label, advice))
    }
    return { breaches, decision: { available: true, candidates: rising.length, flagged: breaches.length } }
  },
  notice: mknotice({ en: "A product is worth promoting", ar: "منتج يستحق الترويج" }, (n) => ({ en: `${n} products are worth promoting`, ar: `${n} منتجات تستحق الترويج` })),
})
