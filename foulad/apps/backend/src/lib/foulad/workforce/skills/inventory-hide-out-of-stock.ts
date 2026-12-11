import { defineSkill } from "../engine"
import { aadvice, fact, loadProductSales, loadStock, obreach, onotice, otask } from "../ops-kit"
import type { Breach } from "../types"

/**
 * Ali: a published product with no stock at all (every variant, every location) that sold in the last 30 days. Prepares hiding it from
 * the storefront (status draft) as an action the person runs (reversible; the preview says so), plus a task to publish it again once
 * restocked. Ali does not run it: Ali's skills declare reads only, and hide_product is the one non-task prepared action. The person runs it as themselves, so no second approval applies (only AI assistants and integrations need approval, and only to publish). Not offered when sales cannot be read in full.
 */
export default defineSkill({
  key: "inventory.hide_out_of_stock",
  version: "1.0.0",
  specialist: "inventory",
  kind: "monitor",
  title: { en: "Hide sold-out products", ar: "إخفاء المنتجات النافدة" },
  description: {
    en: "When a product that sells is completely out of stock, prepares hiding it from your store until it is back, and a task to publish it again. You run it yourself.",
    ar: "عندما ينفد تمامًا منتج يُباع، يجهّز إخفاءه من متجرك حتى يعود، ومهمة لنشره مجددًا. تنفّذه بنفسك.",
  },
  triggers_text: { en: "When stock changes, and every 3 hours.", ar: "عند تغيّر المخزون، وكل 3 ساعات." },
  covers: ["inventory.hide_out_of_stock@1"],
  params: {
    sold_within_days: { type: "integer", min: 7, max: 180, default: 30, label: { en: "Only products sold within (days)", ar: "فقط المنتجات المباعة خلال (أيام)" }, help: { en: "Products that never sell are not worth hiding.", ar: "المنتجات التي لا تُباع لا تستحق الإخفاء." } },
  },
  capabilities: ["inventory.levels.list", "reports.product_performance", "catalog.products.get", "memory.assignments.save"],
  events: ["inventory.inventory-level.updated"],
  schedule: { every_minutes: 180 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const stock = await loadStock(ctx)
    const sales = await loadProductSales(ctx, Number(ctx.params.sold_within_days))
    if (!stock || !sales) return { breaches: [], decision: { judged: false } }
    const by = new Map<string, { name: string; total: number; variants: number }>()
    for (const s of stock) { if (!s.product_id) continue; const c = by.get(s.product_id) ?? { name: s.product ?? "product", total: 0, variants: 0 }; c.total += s.available; c.variants++; by.set(s.product_id, c) }
    const out = [...by.entries()].filter(([id, p]) => p.total <= 0 && (sales.units.get(id) ?? 0) > 0).slice(0, 5)
    const breaches: Breach[] = []
    for (const [id, p] of out) {
      const g: any = await ctx.tryCall("catalog.products.get", { id })
      if (!g.ok || g.data?.status !== "published") continue
      const advice = aadvice({
        what: { en: `${p.name} is completely out of stock but still on sale in your store.`, ar: `${p.name} نافد تمامًا لكنه ما زال معروضًا للبيع في متجرك.` },
        why: { en: "Customers can still find it and may order what you cannot ship.", ar: "ما زال العملاء يجدونه وقد يطلبون ما لا يمكنك شحنه." },
        recommend: { en: "Hide it until it is back, then publish it again.", ar: "أخفِه حتى يعود ثم انشره مجددًا." },
        action: { en: "Review and hide the product.", ar: "راجع المنتج وأخفِه." }, target: { screen: "catalog.products", id },
        supporting: [fact("Units in stock", "الوحدات في المخزون", 0), fact("Sold in the period", "المباع في المدة", sales.units.get(id) ?? 0)],
        prepared: [
          { id: "hide_product", label: { en: "Hide this product from the store", ar: "أخفِ هذا المنتج من المتجر" }, preview: { en: `${p.name} is set to draft: it disappears from the store until you publish it again. Nothing else changes.`, ar: `يُعيَّن ${p.name} كمسودة: يختفي من المتجر حتى تنشره مجددًا. لا يتغير شيء آخر.` }, capability: "catalog.products.update", input: { id, status: "draft" }, requires_approval: false, target: { screen: "catalog.products", id } },
          otask(ctx, { id: "republish_when_back", label: { en: "Add a task to publish it again", ar: "أضف مهمة لنشره مجددًا" }, title: `Publish ${p.name} again when restocked`.slice(0, 160), detail: `${p.name} was out of stock. Once it is restocked, set the product back to published so customers can order it.`, priority: "normal", dueInDays: 7, target: { screen: "catalog.products", id } }),
        ],
      })
      breaches.push(obreach(`hide_oos:${id}`, "product", id, "info", p.name, advice))
    }
    return { breaches, decision: { sold_out: out.length, offered: breaches.length } }
  },
  notice: onotice({ en: "A sold-out product is still on sale", ar: "منتج نافد ما زال معروضًا" }, (n) => ({ en: `${n} sold-out products are still on sale`, ar: `${n} منتجات نافدة ما زالت معروضة` })),
})
