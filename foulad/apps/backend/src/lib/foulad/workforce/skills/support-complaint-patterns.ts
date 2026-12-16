import { defineSkill } from "../engine"
import { fact } from "../advice"
import { fill } from "../text"
import { COMPLAINT_TAGS, DAY, TAG_LABELS, loadConversations, ms, orderFacts, orderOf, sadvice, sbreach, snotice, stask, tagsOf } from "../support-kit"
import type { Breach } from "../types"

/**
 * Maryam (support): complaint patterns. The same kind of complaint (a tag from Core's fixed vocabulary: damaged, wrong item, late
 * delivery, payment issue, refund, return, complaint) repeated across conversations, and the same product appearing in several
 * complaint conversations. A pattern points at a cause (a supplier, a carrier, a page) that no single conversation shows. One episode per
 * tag and one per product; resolves when the count falls under the threshold. Counts and product names only; no customer data.
 */
const slug = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "").slice(0, 80)

export default defineSkill({
  key: "support.complaint_patterns",
  version: "1.0.0",
  specialist: "support",
  kind: "monitor",
  title: { en: "Complaint patterns", ar: "أنماط الشكاوى" },
  description: {
    en: "Notices when the same complaint (damaged items, late delivery, wrong item...) or the same product keeps coming up, so you fix the cause once.",
    ar: "ينتبه عندما تتكرر الشكوى نفسها (منتج تالف، تأخر توصيل، منتج خاطئ...) أو المنتج نفسه، لتعالج السبب مرة واحدة.",
  },
  triggers_text: { en: "Daily.", ar: "يوميًا." },
  covers: ["support.complaint_patterns@1"],
  params: {
    window_days: { type: "integer", min: 3, max: 60, default: 14, label: { en: "Look back (days)", ar: "الفترة المراجعة (أيام)" }, help: { en: "How far back conversations are counted.", ar: "المدة التي تُحتسب فيها المحادثات." } },
    min_cases: { type: "integer", min: 2, max: 20, default: 3, label: { en: "Cases to call it a pattern", ar: "عدد الحالات لاعتبارها نمطًا" }, help: { en: "At least this many conversations with the same complaint or product.", ar: "عدد المحادثات على الأقل بالشكوى أو المنتج نفسه." } },
  },
  capabilities: ["support.conversations.list", "orders.get"],
  events: [],
  schedule: { every_minutes: 1440 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const days = Number(ctx.params.window_days), min = Number(ctx.params.min_cases)
    const since = new Date(ctx.now.getTime() - days * DAY)
    const L = await loadConversations(ctx, { status: "all", since })
    if (!L) return { breaches: [], decision: { available: false } }
    const rows = L.rows.filter((c) => ms(c.created_at) >= since.getTime())
    const breaches: Breach[] = []
    for (const tag of COMPLAINT_TAGS) {
      const list = rows.filter((c) => tagsOf(c).includes(tag))
      if (list.length < min) continue
      const label = TAG_LABELS[tag]
      const advice = sadvice({
        what: fill({ en: "{n} conversations in {d} days are about the same thing: {t}.", ar: "{n} محادثات خلال {d} يومًا حول الأمر نفسه: {t}." }, { n: list.length, d: days, t: label }),
        why: { en: "When the same complaint repeats, the cause is usually in the shop (a supplier, a carrier, a product page), not in the customers.", ar: "عندما تتكرر الشكوى نفسها فالسبب غالبًا في المتجر (مورد أو شركة شحن أو صفحة منتج) وليس عند العملاء." },
        recommend: { en: "Find the common cause, fix it at the source and tell the affected customers once.", ar: "اعرف السبب المشترك وعالجه من المصدر وأبلغ العملاء المتأثرين مرة واحدة." },
        action: { en: "Open the conversations.", ar: "افتح المحادثات." }, target: { screen: "support.conversations" },
        supporting: [fact("Conversations", "المحادثات", String(list.length)), fact("Complaint", "الشكوى", label.en), fact("Still open", "ما زالت مفتوحة", String(list.filter((c) => c.status === "open" || c.status === "pending").length))],
        prepared: [stask(ctx, { id: "find_common_cause", label: { en: "Add a task to find the common cause", ar: "أضف مهمة لمعرفة السبب المشترك" }, title: `Find the cause: ${label.en.toLowerCase()} (${list.length} conversations)`, detail: `${list.length} customer conversations in ${days} days carry the tag "${label.en}". Look for a shared product, supplier, carrier or page.`, priority: "high", dueInDays: 3 })],
      })
      breaches.push(sbreach(`pattern:tag:${tag}`, "complaint_pattern", tag, list.length >= min * 2 ? "critical" : "warning", label.en, advice, { tag, conversations: list.length }))
    }
    // Products: only conversations that are complaints and carry an order, a bounded number of order reads.
    const complaintTags = new Set(["complaint", "damaged_item", "wrong_item", "return_request", "refund_request"])
    const withOrder = rows.filter((c) => orderOf(c) && tagsOf(c).some((t) => complaintTags.has(t))).slice(0, 30)
    const byProduct = new Map<string, { title: string; convs: Set<string> }>()
    const seen = new Map<string, string[]>()
    for (const c of withOrder) {
      const oid = orderOf(c) as string
      if (!seen.has(oid)) seen.set(oid, (await orderFacts(ctx, oid))?.items ?? [])
      for (const title of new Set(seen.get(oid))) {
        const k = slug(title)
        if (!k) continue
        const e = byProduct.get(k) ?? { title, convs: new Set<string>() }
        e.convs.add(c.id)
        byProduct.set(k, e)
      }
    }
    for (const [k, e] of byProduct) {
      if (e.convs.size < min) continue
      const advice = sadvice({
        what: fill({ en: "\"{p}\" appears in {n} complaint conversations in {d} days.", ar: "\"{p}\" يظهر في {n} محادثات شكاوى خلال {d} يومًا." }, { p: e.title, n: e.convs.size, d: days }),
        why: { en: "One product behind several complaints points to a quality, description or supplier problem.", ar: "منتج واحد خلف عدة شكاوى يشير إلى مشكلة في الجودة أو الوصف أو المورد." },
        recommend: { en: "Check the product and its supplier, correct the description if it misleads, and consider pausing it until it is fixed.", ar: "افحص المنتج ومورده، وصحّح الوصف إن كان مضللًا، وفكّر في إيقافه مؤقتًا حتى يُعالج." },
        action: { en: "Open the products.", ar: "افتح المنتجات." }, target: { screen: "products.list" },
        supporting: [fact("Product", "المنتج", e.title), fact("Complaint conversations", "محادثات الشكاوى", String(e.convs.size))],
        prepared: [stask(ctx, { id: "check_product", label: { en: "Add a task to check this product", ar: "أضف مهمة لفحص هذا المنتج" }, title: `Check product "${e.title}" (${e.convs.size} complaints)`, detail: `Customers complained about "${e.title}" in ${e.convs.size} conversations in ${days} days. Check quality, description and supplier.`, priority: "high", dueInDays: 3, target: { screen: "products.list" } })],
      })
      breaches.push(sbreach(`pattern:product:${k}`, "complaint_pattern", k, "warning", e.title, advice, { product: e.title, conversations: e.convs.size }))
    }
    return { breaches: breaches.slice(0, 25), decision: { conversations: rows.length, patterns: breaches.length, truncated: L.truncated } }
  },
  notice: snotice({ en: "A complaint pattern is forming", ar: "نمط شكاوى يتشكل" }, (n) => ({ en: `${n} complaint patterns`, ar: `${n} أنماط شكاوى` })),
})
