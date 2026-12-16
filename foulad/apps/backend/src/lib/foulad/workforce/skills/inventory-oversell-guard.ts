import { defineSkill } from "../engine"
import { fill } from "../text"
import { pagedOrders, orderLabel } from "../sales-kit"
import { aadvice, fact, label, loadStock, obreach, onotice, otask } from "../ops-kit"
import type { Breach } from "../types"

/**
 * Ali: negative available stock at a location (more reserved than in stock: oversold). stock_watch treats this as "out"; this names the
 * shortfall and the open orders holding the item, and prepares one task. Contacting those customers stays with Sara and the merchant:
 * nothing is sent. Per-order checks at placement stay with Sara's new order check.
 */
export default defineSkill({
  key: "inventory.oversell_guard",
  version: "1.0.0",
  specialist: "inventory",
  kind: "monitor",
  title: { en: "Oversold items", ar: "منتجات مباعة بأكثر من المتاح" },
  description: {
    en: "Tells you when more of an item is reserved than you have in stock, how many units are short and which open orders hold it, and prepares a task to resolve it.",
    ar: "ينبّهك عندما يكون المحجوز من منتج أكثر من المتوفر في المخزون، وكم وحدة ناقصة وأي الطلبات المفتوحة تحجزه، ويجهّز مهمة لمعالجته.",
  },
  triggers_text: { en: "When orders are placed or stock changes, and every hour.", ar: "عند تسجيل الطلبات أو تغيّر المخزون، وكل ساعة." },
  covers: ["inventory.oversell_guard@1"],
  params: {},
  capabilities: ["inventory.levels.list", "orders.list", "memory.assignments.save"],
  events: ["order.placed", "inventory.inventory-level.updated"],
  schedule: { every_minutes: 60 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const stock = await loadStock(ctx)
    if (!stock) return { breaches: [], decision: { stock_available: false } }
    const over = stock.flatMap((s) => s.locations.filter((l) => l.available < 0).map((l) => ({ s, l }))).slice(0, 10)
    if (!over.length) return { breaches: [], decision: { oversold: 0 } }
    const open = await pagedOrders(ctx, { fulfillment_status: "not_fulfilled", since: new Date(ctx.now.getTime() - 60 * 864e5).toISOString() }, { pages: 2 }).catch(() => [] as any[])
    const breaches: Breach[] = over.map(({ s, l }) => {
      const name = label(s), short = -l.available
      const holders = open.filter((o) => o.status !== "canceled" && (o.items ?? []).some((i: any) => i.variant_id === s.variant_id)).map(orderLabel)
      const advice = aadvice({
        what: fill({ en: "{n} is oversold by {k} units: more is reserved than you have.", ar: "{n} مباع بأكثر من المتاح بـ {k} وحدات: المحجوز أكثر مما لديك." }, { n: name, k: short }),
        why: { en: "Some of those orders cannot be fulfilled from stock; customers are waiting for goods you do not have.", ar: "بعض هذه الطلبات لا يمكن تلبيتها من المخزون؛ عملاء ينتظرون بضاعة غير متوفرة." },
        recommend: { en: "Count the stock, restock quickly if you can, and tell the affected customers early.", ar: "عُدّ المخزون وزوّده سريعًا إن أمكن، وأبلغ العملاء المتأثرين مبكرًا." },
        specialist: "sales", action: { en: "Resolve the shortage; your sales assistant can help word the message.", ar: "عالج النقص؛ يمكن لمساعد المبيعات المساعدة في صياغة الرسالة." }, target: { screen: "reports.inventory" },
        supporting: [fact("Short by (units)", "الناقص (وحدات)", short), fact("In stock", "في المخزون", l.stocked), fact("Reserved", "المحجوز", l.reserved), ...(holders.length ? [fact("Open orders with it", "طلبات مفتوحة تحتوي عليه", holders.slice(0, 5).join(", "))] : [])],
        prepared: [otask(ctx, { id: "resolve_oversold", label: { en: "Add a task to resolve the shortage", ar: "أضف مهمة لمعالجة النقص" }, title: `Resolve oversold ${name}`.slice(0, 160), detail: `${name} is oversold by ${short} units (in stock ${l.stocked}, reserved ${l.reserved}).${holders.length ? ` Open orders holding it: ${holders.slice(0, 8).join(", ")}.` : ""} Recount, restock, or contact the affected customers yourself.`, priority: "high", dueInDays: 1 })],
      })
      return obreach(`oversold:${s.variant_id}:${l.location_id}`, "variant", s.variant_id, "warning", name, advice, { short })
    })
    return { breaches, decision: { oversold: breaches.length } }
  },
  notice: onotice({ en: "An item is oversold", ar: "منتج مباع بأكثر من المتاح" }, (n) => ({ en: `${n} items are oversold`, ar: `${n} منتجات مباعة بأكثر من المتاح` })),
})
