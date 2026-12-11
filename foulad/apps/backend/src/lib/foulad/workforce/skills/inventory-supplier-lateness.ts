import { defineSkill } from "../engine"
import { fill } from "../text"
import { followupTask } from "../sales-kit"
import { erpReport, daysBetween, num } from "../finance-kit"
import { aadvice, accounting, fact, moneyOf, obreach, onotice, ymd } from "../ops-kit"
import type { Breach } from "../types"

/**
 * Ali: supplier performance from the books' open purchase orders: an order past its required-by date with a balance still open. The
 * message to the supplier is a DRAFT inside a task the person edits and sends from their own phone or mail; nothing is sent. Needs a
 * ledger; silent without one. Late supplier BILLS to pay stay with Zain's supplier bills skill.
 */
export default defineSkill({
  key: "inventory.supplier_lateness",
  version: "1.0.0",
  specialist: "inventory",
  kind: "monitor",
  title: { en: "Late supplier orders", ar: "أوامر الموردين المتأخرة" },
  description: {
    en: "Tells you when a purchase order in your books is past its required date and still open, shows how often that supplier is late, and prepares a task with a draft message to the supplier that you edit and send yourself.",
    ar: "ينبّهك عندما يتجاوز أمر شراء في دفاترك تاريخه المطلوب ويبقى مفتوحًا، ويبيّن كم مرة يتأخر هذا المورد، ويجهّز مهمة بمسودة رسالة للمورد تعدّلها وترسلها بنفسك.",
  },
  triggers_text: { en: "Daily.", ar: "يوميًا." },
  covers: ["inventory.supplier_lateness@1"],
  params: {
    grace_days: { type: "integer", min: 0, max: 30, default: 3, label: { en: "Grace after the required date (days)", ar: "مهلة بعد التاريخ المطلوب (أيام)" }, help: { en: "An order is late only after this many days.", ar: "يُعدّ الأمر متأخرًا فقط بعد هذه الأيام." } },
  },
  capabilities: ["finance.erp_report", "memory.assignments.save"],
  events: [],
  schedule: { every_minutes: 1440 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const com = await erpReport(ctx, "commitments", { period: "today" })
    if (!com) return { breaches: [], decision: { ledger_available: false } }
    const today = ymd(ctx.now)
    const late = ((com.data.open_purchase_orders ?? []) as any[]).filter((o) => o.required_by && num(o.open_balance) > 0 && daysBetween(String(o.required_by), today) > Number(ctx.params.grace_days)).sort((a, b) => String(a.required_by).localeCompare(String(b.required_by)))
    const perSupplier = new Map<string, number>()
    for (const o of late) perSupplier.set(String(o.supplier), (perSupplier.get(String(o.supplier)) ?? 0) + 1)
    const breaches: Breach[] = late.slice(0, 10).map((o) => {
      const days = daysBetween(String(o.required_by), today), sup = String(o.supplier), n = perSupplier.get(sup) ?? 1
      const draft = { en: `Hello, our purchase order ${o.order} was due on ${String(o.required_by).slice(0, 10)} and we have not received it. Could you confirm when it will be delivered?`, ar: `مرحبًا، كان أمر الشراء ${o.order} مستحقًا بتاريخ ${String(o.required_by).slice(0, 10)} ولم نستلمه. هل يمكنكم تأكيد موعد التسليم؟` }
      const advice = aadvice({
        what: fill({ en: "Purchase order {o} from {s} is {d} days late.", ar: "أمر الشراء {o} من {s} متأخر {d} أيام." }, { o: String(o.order), s: sup, d: days }),
        why: { en: "Late deliveries cause stock-outs and lost sales; a supplier that is often late may need replacing.", ar: "التأخر في التسليم يسبب نفاد المخزون وضياع المبيعات؛ وقد يلزم استبدال مورد يتأخر كثيرًا." },
        recommend: { en: "Ask the supplier for a delivery date and plan stock for the gap.", ar: "اطلب من المورد موعد تسليم وخطّط للمخزون خلال الفجوة." },
        action: { en: "Contact the supplier yourself using the draft.", ar: "تواصل مع المورد بنفسك باستخدام المسودة." }, target: { screen: "finance.reports", id: "commitments" },
        supporting: [accounting("Open balance", "الرصيد المفتوح", moneyOf(num(o.open_balance), com.currency)), fact("Required by", "مطلوب بتاريخ", String(o.required_by).slice(0, 10)), fact("Late orders from this supplier now", "طلبات متأخرة من هذا المورد الآن", n)],
        prepared: [followupTask({ id: "chase_supplier", now: ctx.now, label: { en: "Add a task with a draft message to the supplier", ar: "أضف مهمة بمسودة رسالة للمورد" }, title: `Ask ${sup} about order ${o.order}`.slice(0, 160), detail: `Order ${o.order} was required by ${String(o.required_by).slice(0, 10)} and is ${days} days late. Send the draft yourself.`, draft, priority: days > 14 ? "high" : "normal", dueInDays: 1, target: { screen: "finance.reports", id: "commitments" } })],
      })
      return obreach(`po_late:${o.order}`, "purchase_order", String(o.order), days > 14 ? "critical" : "warning", `${o.order}`, advice, { supplier: sup, days_late: days })
    })
    return { breaches, decision: { ledger_available: true, late: late.length } }
  },
  notice: onotice({ en: "A supplier order is late", ar: "أمر شراء متأخر عند مورد" }, (n) => ({ en: `${n} supplier orders are late`, ar: `${n} أوامر شراء متأخرة عند الموردين` })),
})
