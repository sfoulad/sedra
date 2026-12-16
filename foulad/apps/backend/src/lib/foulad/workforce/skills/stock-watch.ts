import { defineSkill } from "../engine"
import { HOURS, fill, listOf } from "../text"
import type { Breach } from "../types"

/**
 * Ali (inventory): low-stock and stock-out watch. Consolidates catalogue skills inventory.low_stock_watch and
 * inventory.stockout_alert as triggers on the existing reports.inventory (no new report). Threshold-crossing per
 * variant and stock location: an item alerts once when it falls to the threshold (low) or to zero (out), is re-armed
 * when it is restocked, and an out-of-stock item still out after the escalation delay is escalated once to the owners.
 */
export default defineSkill({
  key: "inventory.stock_watch",
  version: "1.0.0",
  specialist: "inventory",
  kind: "monitor",
  title: { en: "Stock watch", ar: "مراقبة المخزون" },
  description: {
    en: "Alerts the team once when an item falls to its low-stock threshold or runs out, creates a restock task for items that run out, and escalates to the owners if an item stays out of stock.",
    ar: "ينبّه الفريق مرة واحدة عندما يصل منتج إلى حد المخزون المنخفض أو ينفد، وينشئ مهمة لإعادة التخزين للمنتجات النافدة، ويصعّد الأمر إلى المالكين إذا بقي المنتج نافدًا.",
  },
  triggers_text: { en: "When orders are placed or stock changes, and every 30 minutes.", ar: "عند تسجيل الطلبات أو تغيّر المخزون، وكل 30 دقيقة." },
  covers: ["inventory.low_stock_watch@1", "inventory.stockout_alert@1"],
  params: {
    low_stock_threshold: { type: "integer", min: 0, max: 1000, default: 5, label: { en: "Low-stock threshold (units)", ar: "حد المخزون المنخفض (وحدات)" }, help: { en: "An item alerts when its available quantity falls to this number.", ar: "يصدر التنبيه عندما تصل الكمية المتاحة إلى هذا العدد." } },
    alert_low_stock: { type: "boolean", default: true, label: { en: "Alert on low stock", ar: "التنبيه عند انخفاض المخزون" }, help: { en: "Off: only items that run out are reported.", ar: "عند الإيقاف: يُبلَّغ فقط عن المنتجات النافدة." } },
    escalate_after_hours: { type: "hours", min: 1, max: 168, default: 24, label: { en: "Escalate out-of-stock after", ar: "تصعيد النفاد بعد" }, help: { en: "Owners are told once if an item is still out of stock after this time.", ar: "يُبلَّغ المالكون مرة واحدة إذا بقي المنتج نافدًا بعد هذه المدة." } },
  },
  capabilities: ["reports.inventory", "memory.assignments.save"],
  events: ["order.placed", "order.canceled", "inventory.inventory-level.updated"],
  schedule: { every_minutes: 30 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const threshold = Number(ctx.params.low_stock_threshold)
    const r: any = await ctx.call("reports.inventory", { low_stock_threshold: threshold })
    const breaches: Breach[] = []
    for (const x of r.low_stock ?? []) {
      const out = Number(x.available_quantity) <= 0
      if (!out && !ctx.params.alert_low_stock) continue
      const label = [x.product, x.variant && !/^default( variant)?$/i.test(String(x.variant).trim()) ? x.variant : null].filter(Boolean).join(" / ") || x.sku || x.variant_id
      breaches.push({
        subject_key: `${out ? "stock_out" : "stock_low"}:${x.variant_id}:${x.location_id}`, subject_type: "variant", subject_id: x.variant_id,
        severity: out ? "warning" : "info",
        data: { label: String(label).slice(0, 120), sku: x.sku ?? null, location_id: x.location_id, available: Number(x.available_quantity), threshold, condition: out ? "out_of_stock" : "low_stock" },
      })
    }
    // Out-of-stock escalation counts from the episode's opening (a new crossing opens now).
    const openedAt = await ctx.openedAt()
    const ms = Number(ctx.params.escalate_after_hours) * 3600e3
    let next: Date | null = null
    for (const b of breaches) {
      if (!b.subject_key.startsWith("stock_out:")) continue
      const since = openedAt.get(b.subject_key)
      const at = new Date((since ?? ctx.now).getTime() + ms)
      b.escalations = [{ level: 1, at, to: "owners" }]
      if (at > ctx.now && (!next || at < next)) next = at
    }
    return { breaches, next_check_at: next, decision: { threshold, items_at_or_below: (r.low_stock ?? []).length, out_of_stock: breaches.filter((b) => b.subject_key.startsWith("stock_out")).length, low_stock: breaches.filter((b) => b.subject_key.startsWith("stock_low")).length } }
  },
  notice(ctx, kind, eps, level) {
    const names = listOf(eps.map((e: any) => String(e.data?.label ?? e.subject_id)))
    const outs = eps.filter((e: any) => e.data?.condition === "out_of_stock")
    if (kind === "opened") {
      if (outs.length) {
        const outNames = listOf(outs.map((e: any) => String(e.data?.label ?? e.subject_id)))
        return { severity: "warning", title: { en: outs.length === 1 ? "An item ran out of stock" : `${outs.length} items ran out of stock`, ar: outs.length === 1 ? "نفد مخزون منتج" : `نفد مخزون ${outs.length} منتجات` }, body: fill({ en: "Out of stock: {names}. A restock task was added.", ar: "نفد المخزون: {names}. أُضيفت مهمة لإعادة التخزين." }, { names: outNames }) }
      }
      return { severity: "info", title: { en: eps.length === 1 ? "An item is running low" : `${eps.length} items are running low`, ar: eps.length === 1 ? "منتج قارب على النفاد" : `${eps.length} منتجات قاربت على النفاد` }, body: fill({ en: "At or below {n} units: {names}.", ar: "عند {n} وحدات أو أقل: {names}." }, { n: Number(ctx.params.low_stock_threshold), names }) }
    }
    if (kind === "escalated") {
      const h = HOURS(Number(ctx.params.escalate_after_hours))
      return { severity: "warning", title: { en: "Still out of stock", ar: "ما زال المنتج نافدًا" }, body: { en: `Out of stock for more than ${h.en}: ${names.en}.`, ar: `نافد منذ أكثر من ${h.ar}: ${names.ar}.` } }
    }
    return null
  },
  task(ctx, e) {
    if (e.data?.condition !== "out_of_stock") return null
    const label = String(e.data?.label ?? e.subject_id)
    return { priority: "high", title: { en: `Restock ${label}`, ar: `أعد تخزين ${label}` }, detail: { en: `${label} is out of stock. Update the stock level once it is replenished; this task closes by itself when stock is back.`, ar: `${label} نافد. حدّث مستوى المخزون عند توفّره؛ تُغلق هذه المهمة تلقائيًا عند عودة المخزون.` } }
  },
})
