import { defineSkill } from "../engine"
import { adviceNotice, adviceRecommendation, fact, type Advice } from "../advice"
import { followupTask } from "../sales-kit"
import { fill } from "../text"
import type { Breach } from "../types"

/**
 * Sara (sales): marketplace operators only. A vendor's share of an order still open after the service time opens one
 * episode per vendor; three or more late shares also record a recommendation to the operator. Businesses that are not
 * a marketplace operator have no vendor orders and the skill says nothing. Reads only.
 */
export default defineSkill({
  key: "sales.vendor_fulfilment_sla",
  version: "1.0.0",
  specialist: "sales",
  kind: "monitor",
  title: { en: "Vendor fulfilment time", ar: "مدة تنفيذ البائعين" },
  description: {
    en: "For marketplaces: tells you once when a vendor has orders waiting longer than the agreed time, with a task to contact the vendor and, after repeated delays, a recommendation. Silent for other businesses.",
    ar: "للأسواق: يبلّغك مرة عندما تنتظر طلبات بائع أكثر من الوقت المتفق عليه، مع مهمة للتواصل مع البائع وتوصية بعد التكرار. صامت لغيرها.",
  },
  triggers_text: { en: "Every 2 hours.", ar: "كل ساعتين." },
  covers: ["sales.vendor_fulfilment_sla@1"],
  params: { vendor_sla_hours: { type: "hours", min: 4, max: 336, default: 48, label: { en: "Vendor service time", ar: "مدة خدمة البائع" }, help: { en: "A vendor's order still open after this time is late.", ar: "طلب بائع ما زال مفتوحًا بعد هذه المدة يُعد متأخرًا." } } },
  capabilities: ["marketplace.vendor_orders.list", "memory.assignments.save", "memory.recommendations.propose"],
  events: [],
  schedule: { every_minutes: 120 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const r: any = await ctx.tryCall("marketplace.vendor_orders.list", { status: "open", limit: 100 })
    if (!r.ok || !Array.isArray(r.data)) return { breaches: [], decision: { available: false } }
    const sla = Number(ctx.params.vendor_sla_hours) * 36e5
    const late = new Map<string, any[]>()
    for (const v of r.data) if (new Date(v.created_at).getTime() + sla < ctx.now.getTime()) late.set(v.vendor_id, [...(late.get(v.vendor_id) ?? []), v])
    const breaches: Breach[] = []
    for (const [vendor, rows] of late) {
      const advice: Advice = {
        what: fill({ en: "A vendor has {n} orders waiting longer than {h} hours.", ar: "لدى بائع {n} طلبات تنتظر أكثر من {h} ساعة." }, { n: rows.length, h: ctx.params.vendor_sla_hours }),
        why: { en: "Customers of your marketplace judge it by its slowest vendor.", ar: "يحكم عملاء سوقك عليه بأبطأ بائع فيه." },
        recommend: { en: "Contact the vendor today and agree a date, or reassign the order.", ar: "تواصل مع البائع اليوم واتفق على موعد أو أعد إسناد الطلب." },
        specialist: "sales", action: { en: "Open the vendor's orders.", ar: "افتح طلبات البائع." }, target: { screen: "marketplace.vendor_orders", id: vendor },
        supporting: [fact("Late orders", "طلبات متأخرة", rows.length), fact("Oldest", "الأقدم", String(rows.map((x) => x.created_at).sort()[0]).slice(0, 10))],
        prepared: [followupTask({ id: "contact_vendor", now: ctx.now, label: { en: "A task to contact this vendor", ar: "مهمة للتواصل مع هذا البائع" }, title: "Contact a vendor about late orders", detail: `Vendor ${vendor} has ${rows.length} orders open past ${ctx.params.vendor_sla_hours} hours. Agree a date or reassign.`, priority: "high", dueInDays: 1, target: { screen: "marketplace.vendor_orders", id: vendor } })],
      }
      breaches.push({ subject_key: `vendor_sla:${vendor}`, subject_type: "vendor", subject_id: vendor, severity: "warning", data: { label: "Vendor orders late", advice, late: rows.length } })
    }
    return { breaches: breaches.slice(0, 20), decision: { open_vendor_orders: r.data.length, late_vendors: late.size } }
  },
  notice(_ctx, kind, eps) {
    if (kind !== "opened") return null
    return adviceNotice({ one: { en: "A vendor is late with orders", ar: "بائع متأخر في الطلبات" }, many: (n) => ({ en: `${n} vendors are late with orders`, ar: `${n} بائعين متأخرون في الطلبات` }) }, eps)
  },
  recommend: (_ctx, e) => (Number(e.data?.late) >= 3 && e.data?.advice ? adviceRecommendation("operations", e.data.advice, [{ source: "marketplace.vendor_orders.list", summary: `${e.data.late} open vendor orders past the service time` }]) : null),
})
