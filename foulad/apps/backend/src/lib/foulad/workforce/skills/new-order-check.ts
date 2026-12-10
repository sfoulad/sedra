import { defineSkill } from "../engine"
import { adviceNotice, fact, type Advice } from "../advice"
import { dayMs, draftOf, followupTask, orderLabel, pagedOrders } from "../sales-kit"
import { fill } from "../text"
import type { Breach } from "../types"

/**
 * Sara (sales): checks each new order for what could block it, once, soon after it is placed. Reads only (orders.list,
 * orders.get, inventory.levels.list): a delivery order without an address or a phone number, and items that were sold
 * beyond the stock. The specialist's view of an order is redacted like an assistant's, so it can tell that a phone or a
 * city is missing but never reads the customer's details. A passing order says nothing. Nothing is sent to anyone.
 */
export default defineSkill({
  key: "sales.new_order_check",
  version: "1.0.0",
  specialist: "sales",
  kind: "monitor",
  title: { en: "New order check", ar: "فحص الطلبات الجديدة" },
  description: {
    en: "Checks every new order for a missing delivery address or phone number and for items sold beyond the stock, and prepares a follow-up task with a message draft. Silent when the order is fine.",
    ar: "يفحص كل طلب جديد بحثًا عن عنوان توصيل أو رقم هاتف ناقص وعن أصناف بيعت بأكثر من المخزون، ويجهّز مهمة متابعة مع مسودة رسالة. صامت عندما يكون الطلب سليمًا.",
  },
  triggers_text: { en: "When an order is placed, and every 30 minutes.", ar: "عند تسجيل طلب، وكل 30 دقيقة." },
  covers: ["sales.new_order_check@1"],
  params: {
    check_contact: { type: "boolean", default: true, label: { en: "Check delivery address and phone", ar: "فحص عنوان التوصيل والهاتف" }, help: { en: "Looks for a missing delivery city or phone number on orders that ship.", ar: "يبحث عن مدينة توصيل أو رقم هاتف ناقص في الطلبات التي تُشحن." } },
    check_stock: { type: "boolean", default: true, label: { en: "Check stock", ar: "فحص المخزون" }, help: { en: "Looks for items sold beyond the quantity in stock.", ar: "يبحث عن أصناف بيعت بأكثر من الكمية المتوفرة." } },
  },
  capabilities: ["orders.list", "orders.get", "inventory.levels.list", "memory.assignments.save"],
  events: ["order.placed", "order.canceled"],
  schedule: { every_minutes: 30 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const since = new Date(ctx.now.getTime() - 2 * dayMs).toISOString()
    const orders = (await pagedOrders(ctx, { fulfillment_status: "not_fulfilled", since }, { pages: 1 })).filter((o) => o.status !== "canceled")
    let oversold = new Map<string, number>()
    if (ctx.params.check_stock) {
      const lv: any = await ctx.tryCall("inventory.levels.list", { low_stock_threshold: 0 })
      if (lv.ok) for (const r of lv.data ?? []) if (Number(r.available_quantity) < 0) oversold.set(r.variant_id, Number(r.available_quantity))
    }
    const breaches: Breach[] = []
    let inspected = 0
    for (const o of orders.slice(0, 30)) {
      const issues: { key: string; en: string; ar: string }[] = []
      if (ctx.params.check_contact) {
        inspected++
        const full: any = await ctx.tryCall("orders.get", { id: o.id })
        const d = full.ok ? full.data : null
        if (d && (d.shipping_methods?.length ?? 0) > 0) {
          if (!d.ship_to?.city) issues.push({ key: "address", en: "the delivery address has no city", ar: "عنوان التوصيل بلا مدينة" })
          if (d.ship_to && d.ship_to.has_phone === false) issues.push({ key: "phone", en: "there is no phone number to reach the customer", ar: "لا يوجد رقم هاتف للتواصل مع العميل" })
        }
      }
      const short = (o.items ?? []).filter((i: any) => oversold.has(i.variant_id))
      if (short.length) issues.push({ key: "stock", en: `${short.map((i: any) => i.title).slice(0, 2).join(", ")} sold beyond the stock`, ar: `${short.map((i: any) => i.title).slice(0, 2).join("، ")} بيع بأكثر من المخزون` })
      if (!issues.length) continue
      const label = orderLabel(o)
      const en = issues.map((i) => i.en).join("; "), ar = issues.map((i) => i.ar).join("؛ ")
      const advice: Advice = {
        what: fill({ en: "Order {n} needs attention: {i}.", ar: "الطلب {n} يحتاج انتباهًا: {i}." }, { n: label, i: { en, ar } }),
        why: { en: "A problem found now is cheap to fix; found at packing time it delays the customer.", ar: "المشكلة التي تُكتشف الآن سهلة الحل، أما عند التجهيز فتؤخر العميل." },
        recommend: { en: "Contact the customer or restock before preparing the order.", ar: "تواصل مع العميل أو أعد التزويد بالمخزون قبل تجهيز الطلب." },
        specialist: "sales", action: { en: "Open the order and resolve the issue.", ar: "افتح الطلب وعالج المشكلة." }, target: { screen: "orders.detail", id: o.id },
        supporting: [fact("Order", "الطلب", label), fact("Issue", "المشكلة", en.slice(0, 120))],
        prepared: [followupTask({
          id: "resolve_order_issue", now: ctx.now, label: { en: "A task to resolve this order, with a message draft", ar: "مهمة لمعالجة هذا الطلب مع مسودة رسالة" },
          title: `Resolve order ${label}`, detail: `Order ${label}: ${en}. Contact the customer or fix the stock, then prepare the order.`,
          draft: draftOf("order_issue", { ref: label, issue: { en: `: ${en}`, ar: `: ${ar}` } }), priority: "high", dueInDays: 1, target: { screen: "orders.detail", id: o.id },
        })],
      }
      breaches.push({ subject_key: `order_check:${o.id}`, subject_type: "order", subject_id: o.id, severity: "warning", data: { label, advice, issues: issues.map((i) => i.key) } })
    }
    return { breaches, decision: { orders_checked: Math.min(orders.length, 30), inspected, oversold_variants: oversold.size, flagged: breaches.length } }
  },
  notice(_ctx, kind, eps) {
    if (kind !== "opened") return null
    return adviceNotice({ one: { en: "A new order needs attention", ar: "طلب جديد يحتاج انتباهًا" }, many: (n) => ({ en: `${n} new orders need attention`, ar: `${n} طلبات جديدة تحتاج انتباهًا` }) }, eps)
  },
})
