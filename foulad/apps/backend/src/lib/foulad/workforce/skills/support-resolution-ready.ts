import { defineSkill } from "../engine"
import { fact } from "../advice"
import { fill } from "../text"
import { ago, awaitingReply, categoryLabel, categoryOf, convTarget, hoursSince, loadConversations, ms, orderFacts, orderOf, replyAction, resolveAction, sadvice, sbreach, snotice } from "../support-kit"
import type { Breach } from "../types"

/**
 * Maryam (support): resolutions that look ready. An open conversation the business has answered, where the facts now say the issue
 * is done: a delivery or order question whose order was delivered (and the customer wrote nothing since), or a return conversation
 * whose customer request is resolved. Prepared: a confirmation the person edits and sends, and marking the conversation resolved
 * (no message to the customer). Info only. One episode per conversation.
 */
export default defineSkill({
  key: "support.resolution_ready",
  version: "1.0.0",
  specialist: "support",
  kind: "monitor",
  title: { en: "Conversations ready to close", ar: "محادثات جاهزة للإغلاق" },
  description: {
    en: "Finds open conversations whose problem is now solved (the order was delivered, the return was handled) and prepares a confirmation message and the closing step.",
    ar: "يجد المحادثات المفتوحة التي حُلت مشكلتها (وصل الطلب أو عولج الإرجاع) ويجهّز رسالة تأكيد وخطوة الإغلاق.",
  },
  triggers_text: { en: "Every 6 hours.", ar: "كل 6 ساعات." },
  covers: ["support.resolution_ready@1"],
  params: { delivered_after_hours: { type: "hours", min: 1, max: 168, default: 24, label: { en: "After delivery wait", ar: "الانتظار بعد التسليم" }, help: { en: "How long after delivery a delivery or order conversation is suggested for closing.", ar: "المدة بعد التسليم قبل اقتراح إغلاق محادثة التوصيل أو الطلب." } } },
  capabilities: ["support.conversations.list", "orders.get", "orders.customer_requests.list"],
  events: [],
  schedule: { every_minutes: 360 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const L = await loadConversations(ctx, { status: "open" })
    if (!L) return { breaches: [], decision: { available: false } }
    const wait = Number(ctx.params.delivered_after_hours)
    const biz = String(ctx.tenant.name ?? "")
    const cands = L.rows.filter((c) => !c.escalated && orderOf(c) && Number.isFinite(ms(c.last_business_reply_at)) && !awaitingReply(c) && ["order", "delivery", "return"].includes(categoryOf(c))).slice(0, 20)
    const breaches: Breach[] = []
    for (const c of cands) {
      const oid = orderOf(c) as string
      let ready: { en: string; ar: string } | null = null, ref = ""
      if (categoryOf(c) === "return") {
        const r: any = await ctx.tryCall("orders.customer_requests.list", { status: "resolved", kind: "return", order_id: oid, limit: 1 })
        const open: any = r?.ok ? await ctx.tryCall("orders.customer_requests.list", { status: "open", order_id: oid, limit: 1 }) : null
        if (r?.ok && (r.data?.count ?? 0) > 0 && open?.ok && (open.data?.count ?? 0) === 0) { ready = { en: "its return request is resolved", ar: "طلب الإرجاع الخاص بها عولج" }; ref = `#${r.data.requests?.[0]?.order_display_id ?? ""}` }
      } else {
        const o = await orderFacts(ctx, oid)
        if (o?.delivered_at && hoursSince(o.delivered_at, ctx.now) >= wait && ms(o.delivered_at) > ms(c.last_customer_message_at || 0)) { ready = { en: "the order was delivered", ar: "وصل الطلب" }; ref = o.label }
      }
      if (!ready) continue
      const advice = sadvice({
        what: fill({ en: "A conversation can probably be closed: {r} ({cat}).", ar: "يمكن غالبًا إغلاق محادثة: {r} ({cat})." }, { r: ready, cat: categoryLabel(c) }),
        why: { en: "Closing finished conversations keeps your open list honest and shows customers the matter was settled.", ar: "إغلاق المحادثات المنتهية يُبقي قائمتك المفتوحة صادقة ويُظهر للعميل أن الأمر انتهى." },
        recommend: { en: "Confirm with the customer, then mark it resolved. It reopens if they write again.", ar: "أكّد مع العميل ثم ضع علامة تم الحل. تُعاد فتحها إن كتب مجددًا." },
        action: { en: "Open the conversation.", ar: "افتح المحادثة." }, target: convTarget(c.id),
        supporting: [fact("Order", "الطلب", ref), fact("Last reply", "آخر رد", `${ago(hoursSince(c.last_business_reply_at, ctx.now)).en} ago`), fact("Category", "الفئة", categoryLabel(c).en)],
        prepared: [replyAction({ id: "confirm_resolution", conversation_id: c.id, kind: "resolution_check", biz, ref, label: { en: "Confirm with the customer (edit first)", ar: "التأكيد مع العميل (عدّل أولًا)" } }), resolveAction(c.id, "The issue was settled.")],
      })
      breaches.push(sbreach(`resolution_ready:${c.id}`, "conversation", c.id, "info", "Ready to close", advice, { conversation_id: c.id, order_id: oid }))
    }
    return { breaches, decision: { open_conversations: L.rows.length, checked: cands.length, ready: breaches.length, truncated: L.truncated } }
  },
  notice: snotice({ en: "A conversation is ready to close", ar: "محادثة جاهزة للإغلاق" }, (n) => ({ en: `${n} conversations are ready to close`, ar: `${n} محادثات جاهزة للإغلاق` }), "info"),
})
