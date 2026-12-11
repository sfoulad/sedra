import { defineSkill } from "../engine"
import { fact } from "../advice"
import { fill } from "../text"
import { DAY, categoryLabel, convTarget, customerOf, isOpen, loadConversations, ms, orderOf, orderFacts, orderFactRows, sadvice, sbreach, snotice, stask, takeAction } from "../support-kit"
import type { Breach } from "../types"

/**
 * Maryam (support): repeat contact. A customer who has started several conversations in a short time, or an order that has
 * several conversations, usually means the first answer did not solve the problem. One episode per customer and one per order;
 * it resolves when the count falls under the threshold. The notice carries counts and ids only: never a name or a message.
 * Prepared: a task to review the history (and taking the latest open conversation). No message is prepared.
 */
export default defineSkill({
  key: "support.repeat_contact",
  version: "1.0.0",
  specialist: "support",
  kind: "monitor",
  title: { en: "Customers contacting you again and again", ar: "عملاء يتواصلون مرارًا" },
  description: {
    en: "Spots a customer or an order with several conversations in a short time, a sign the problem was not solved the first time.",
    ar: "يرصد عميلًا أو طلبًا لديه عدة محادثات في وقت قصير، وهي علامة على أن المشكلة لم تُحل من أول مرة.",
  },
  triggers_text: { en: "Daily.", ar: "يوميًا." },
  covers: ["support.repeat_contact@1"],
  params: {
    window_days: { type: "integer", min: 7, max: 90, default: 30, label: { en: "Look back (days)", ar: "الفترة المراجعة (أيام)" }, help: { en: "How far back conversations are counted.", ar: "المدة التي تُحتسب فيها المحادثات." } },
    min_customer_conversations: { type: "integer", min: 2, max: 10, default: 3, label: { en: "Conversations per customer", ar: "محادثات لكل عميل" }, help: { en: "Flag a customer with at least this many conversations.", ar: "تنبيه عند وصول عدد محادثات العميل إلى هذا الحد." } },
    min_order_conversations: { type: "integer", min: 2, max: 10, default: 2, label: { en: "Conversations per order", ar: "محادثات لكل طلب" }, help: { en: "Flag an order with at least this many conversations.", ar: "تنبيه عند وصول عدد محادثات الطلب إلى هذا الحد." } },
  },
  capabilities: ["support.conversations.list", "orders.get"],
  events: [],
  schedule: { every_minutes: 1440 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const since = new Date(ctx.now.getTime() - Number(ctx.params.window_days) * DAY)
    const L = await loadConversations(ctx, { status: "all", since })
    if (!L) return { breaches: [], decision: { available: false } }
    const rows = L.rows.filter((c) => ms(c.created_at) >= since.getTime())
    const breaches: Breach[] = []
    const byCustomer = new Map<string, any[]>(), byOrder = new Map<string, any[]>()
    for (const c of rows) {
      const cu = customerOf(c), o = orderOf(c)
      if (cu) byCustomer.set(cu, [...(byCustomer.get(cu) ?? []), c])
      if (o) byOrder.set(o, [...(byOrder.get(o) ?? []), c])
    }
    const days = Number(ctx.params.window_days)
    for (const [id, list] of byCustomer) {
      if (list.length < Number(ctx.params.min_customer_conversations)) continue
      const open = list.filter(isOpen).sort((a, b) => ms(b.last_message_at) - ms(a.last_message_at))[0]
      const cats = [...new Set(list.map((c) => categoryLabel(c).en))].slice(0, 3).join(", ")
      const advice = sadvice({
        what: fill({ en: "A customer has started {n} conversations in {d} days.", ar: "عميل بدأ {n} محادثات خلال {d} يومًا." }, { n: list.length, d: days }),
        why: { en: "Repeated contact usually means the problem was not solved the first time, and these customers are the most likely to leave.", ar: "التواصل المتكرر يعني عادة أن المشكلة لم تُحل من أول مرة، وهؤلاء العملاء هم الأكثر احتمالًا للمغادرة." },
        recommend: { en: "Read the history together, find the root cause and have one person own the customer until it is solved.", ar: "اقرأ السجل كاملًا، واعرف السبب الجذري، وليتولَّ شخص واحد العميل حتى الحل." },
        action: { en: "Open the customer.", ar: "افتح العميل." }, target: { screen: "customers.detail", id },
        supporting: [fact("Conversations", "المحادثات", String(list.length)), fact("Still open", "ما زالت مفتوحة", String(list.filter(isOpen).length)), fact("Topics", "المواضيع", cats)],
        prepared: [stask(ctx, { id: "review_customer_history", label: { en: "Add a task to review this customer's history", ar: "أضف مهمة لمراجعة سجل هذا العميل" }, title: "Review a customer who keeps contacting support", detail: `${list.length} conversations in ${days} days (${cats}). Read them together, find the cause and agree one owner.`, priority: "high", dueInDays: 2, target: { screen: "customers.detail", id } }), ...(open && !open.assignee ? [takeAction(open.id)] : [])].slice(0, 2),
      })
      breaches.push(sbreach(`repeat_contact:customer:${id}`, "customer", id, "warning", "Repeat contact", advice, { customer_id: id, conversations: list.length }))
    }
    let looked = 0
    for (const [id, list] of byOrder) {
      if (list.length < Number(ctx.params.min_order_conversations)) continue
      const o = looked++ < 10 ? await orderFacts(ctx, id) : null
      const advice = sadvice({
        what: fill({ en: "{ord} has {n} separate conversations in {d} days.", ar: "{ord} لديه {n} محادثات منفصلة خلال {d} يومًا." }, { ord: o ? { en: `Order ${o.label}`, ar: `الطلب ${o.label}` } : { en: "An order", ar: "طلب" }, n: list.length, d: days }),
        why: { en: "Several conversations about one order mean it is not moving, or the customer was not told what is happening.", ar: "تعدد المحادثات حول طلب واحد يعني أنه متعثر، أو أن العميل لم يُبلَّغ بما يجري." },
        recommend: { en: "Check the order, fix what is stuck and give the customer one clear update.", ar: "افحص الطلب، وأصلح ما تعطل، وأعطِ العميل تحديثًا واحدًا واضحًا." },
        action: { en: "Open the order.", ar: "افتح الطلب." }, target: { screen: "orders.detail", id },
        supporting: [fact("Conversations", "المحادثات", String(list.length)), ...orderFactRows(o ?? undefined)],
        prepared: [stask(ctx, { id: "review_order_conversations", label: { en: "Add a task to sort out this order", ar: "أضف مهمة لحل مشكلة هذا الطلب" }, title: `Sort out ${o?.label ?? "an order"} with repeated contact`, detail: `${list.length} conversations about the same order in ${days} days. Check the order, fix what is stuck and update the customer once.`, priority: "high", dueInDays: 1, target: { screen: "orders.detail", id } })],
      })
      breaches.push(sbreach(`repeat_contact:order:${id}`, "order", id, "warning", "Repeat contact on an order", advice, { order_id: id, conversations: list.length }))
    }
    return { breaches: breaches.slice(0, 25), decision: { conversations: rows.length, flagged: breaches.length, truncated: L.truncated } }
  },
  notice: snotice({ en: "Repeated contact needs attention", ar: "تواصل متكرر يحتاج انتباهًا" }, (n) => ({ en: `${n} cases of repeated contact`, ar: `${n} حالات تواصل متكرر` })),
})
