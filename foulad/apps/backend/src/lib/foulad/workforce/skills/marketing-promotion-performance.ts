import { defineSkill } from "../engine"
import { reportIncomplete } from "../../currency-totals"
import { fact } from "../advice"
import { mkadvice, mkbreach, mknotice } from "../marketing-kit"
import type { Breach } from "../types"

const dayMs = 864e5

/**
 * Noor: an ACTIVE discount code that no order used in the last 30 days (per code, from real orders). Sara reports how large the discounts
 * given are; this finds codes that give nothing and only clutter checkout. Codes younger than the window are left alone. Prepares
 * deactivating it (a person runs it); nothing is deactivated by Noor. Promotion end dates are not exposed by promotions.list, so
 * "expiring" is a Core request listed in the contract.
 */
export default defineSkill({
  key: "marketing.promotion_performance",
  version: "1.0.0",
  specialist: "marketing",
  kind: "monitor",
  title: { en: "Promotion performance", ar: "أداء العروض" },
  description: {
    en: "Finds active discount codes that no order used in the last 30 days and prepares turning them off for you to approve. It never changes a code by itself.",
    ar: "يجد رموز الخصم الفعّالة التي لم يستخدمها أي طلب خلال آخر 30 يومًا ويجهّز إيقافها لتوافق عليه. لا يغيّر أي رمز من تلقاء نفسه.",
  },
  triggers_text: { en: "Once a day.", ar: "مرة كل يوم." },
  covers: ["marketing.promotion_performance@1"],
  params: {
    window_days: { type: "integer", min: 14, max: 90, default: 30, label: { en: "Unused for (days)", ar: "دون استخدام منذ (أيام)" }, help: { en: "An active code older than this with no orders is flagged.", ar: "يُنبَّه إلى الرمز الفعّال الأقدم من هذه المدة دون أي طلب." } },
  },
  capabilities: ["promotions.list", "promotions.performance"],
  events: [],
  schedule: { every_minutes: 1440 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const days = Number(ctx.params.window_days)
    const [pl, pf]: any[] = await Promise.all([ctx.tryCall("promotions.list", {}), ctx.tryCall("promotions.performance", { from: new Date(ctx.now.getTime() - days * dayMs).toISOString(), to: ctx.now.toISOString() })])
    if (!pl.ok || !pf.ok || !Array.isArray(pl.data) || reportIncomplete(pf.data)) return { breaches: [], decision: { available: false } }
    const used = new Set<string>((pf.data?.promotions ?? []).filter((x: any) => x.code && Number(x.orders) > 0).map((x: any) => String(x.code)))
    const breaches: Breach[] = []
    for (const p of pl.data) {
      if (p.status !== "active" || !p.code || used.has(String(p.code))) continue
      // Age is required: a code with no known creation date is never called unused.
      if (!p.created_at || ctx.now.getTime() - +new Date(p.created_at) < days * dayMs) continue
      const advice = mkadvice({
        what: { en: `The discount code ${p.code} was not used in ${days} days.`, ar: `رمز الخصم ${p.code} لم يُستخدم خلال ${days} يومًا.` },
        why: { en: "An active code nobody uses adds nothing; if it leaks it can still lower prices.", ar: "الرمز الفعّال الذي لا يستخدمه أحد لا يضيف شيئًا؛ وإن تسرّب فقد يخفض الأسعار." },
        recommend: { en: "Turn it off, or relaunch it with a campaign.", ar: "أوقفه أو أعد إطلاقه ضمن حملة." },
        action: { en: "Open promotions.", ar: "افتح العروض." }, target: { screen: "promotions.list" },
        supporting: [fact("Code", "الرمز", String(p.code)), fact("Orders in the period", "الطلبات في الفترة", "0"), fact("Created", "أُنشئ", String(p.created_at).slice(0, 10))],
        prepared: [{ id: "deactivate_promotion", label: { en: "Turn this code off", ar: "أوقف هذا الرمز" }, preview: { en: `Sets ${p.code} to inactive. Customers can no longer use it; you can turn it on again.`, ar: `يجعل ${p.code} غير فعّال. لا يستطيع العملاء استخدامه، ويمكنك تفعيله من جديد.` }, capability: "promotions.set_status", input: { id: p.id, status: "inactive" }, requires_approval: false, target: { screen: "promotions.list" } }],
      })
      breaches.push(mkbreach(`promotion_unused:${p.id}`, "promotion", String(p.id), "info", String(p.code), advice))
    }
    return { breaches: breaches.slice(0, 10), decision: { available: true, active_codes: pl.data.filter((x: any) => x.status === "active").length, unused: breaches.length } }
  },
  notice: mknotice({ en: "A discount code is not being used", ar: "رمز خصم غير مستخدم" }, (n) => ({ en: `${n} discount codes are not being used`, ar: `${n} رموز خصم غير مستخدمة` })),
})
