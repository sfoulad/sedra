import { defineSkill } from "../engine"
import { reorderPlan, round1 } from "../ops-engines"
import { aadvice, commerce, enoughHistory, fact, isoWeekKey, label, loadStock, loadVelocity, obreach, onotice, otask, projection, statsOf } from "../ops-kit"
import type { Breach } from "../types"

/**
 * Ali: reorder levels from real demand: demand over the supplier delivery time plus safety stock. Compared with the single low-stock
 * alert level, it names items where that level would warn too late. Statistics only (no AI). Weekly; one finding per week.
 */
export default defineSkill({
  key: "inventory.reorder_points",
  version: "1.0.0",
  specialist: "inventory",
  kind: "monitor",
  title: { en: "Reorder levels", ar: "مستويات إعادة الطلب" },
  description: {
    en: "Calculates when each item should be reordered from how fast it sells and how long your supplier takes, and tells you where your low-stock alert level is too low.",
    ar: "يحسب متى يجب إعادة طلب كل منتج بحسب سرعة بيعه ومدة توريد المورد، ويخبرك أين يكون حد التنبيه للمخزون المنخفض منخفضًا جدًا.",
  },
  triggers_text: { en: "Weekly.", ar: "أسبوعيًا." },
  covers: ["inventory.reorder_points@1"],
  params: {
    lead_time_days: { type: "integer", min: 1, max: 90, default: 7, label: { en: "Supplier delivery time (days)", ar: "مدة توريد المورد (أيام)" }, help: { en: "How long a new order takes to arrive.", ar: "المدة التي يستغرقها وصول طلب جديد." } },
    service_level_pct: { type: "percentage", min: 80, max: 99, default: 95, label: { en: "Service level (%)", ar: "مستوى الخدمة (%)" }, help: { en: "Higher means more safety stock.", ar: "الأعلى يعني مخزون أمان أكبر." } },
    history_days: { type: "integer", min: 14, max: 90, default: 30, label: { en: "Sales history used (days)", ar: "مدة سجل المبيعات المستخدمة (أيام)" }, help: { en: "Needs at least 14 days of history.", ar: "تلزم 14 يومًا على الأقل من السجل." } },
    alert_threshold: { type: "integer", min: 0, max: 1000, default: 5, label: { en: "Your low-stock alert level (units)", ar: "حد تنبيه المخزون المنخفض لديك (وحدات)" }, help: { en: "The level set in the stock watch. Items whose reorder level is well above it are listed.", ar: "الحد المضبوط في مراقبة المخزون. تُعرض المنتجات التي يزيد حد إعادة طلبها كثيرًا عنه." } },
  },
  capabilities: ["inventory.levels.list", "orders.list", "memory.assignments.save"],
  events: [],
  schedule: { every_minutes: 1440 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const stock = await loadStock(ctx)
    if (!stock) return { breaches: [], decision: { stock_available: false } }
    const vel = await loadVelocity(ctx, Number(ctx.params.history_days))
    if (!enoughHistory(vel)) return { breaches: [], decision: { enough_history: false } }
    const thr = Number(ctx.params.alert_threshold)
    const rows = stock.flatMap((s) => {
      const st = statsOf(vel, s.variant_id)
      if (!(st.mean > 0)) return []
      const p = reorderPlan({ rate: st.mean, sd: st.sd, available: s.available, lead_days: Number(ctx.params.lead_time_days), order_cover_days: 0, service_pct: Number(ctx.params.service_level_pct), multiple: 1 })
      return p.reorder_point > Math.max(thr * 2, thr + 3) ? [{ variant_id: s.variant_id, name: label(s), rate: round1(st.mean), reorder_point: p.reorder_point, safety_stock: p.safety_stock, alert_threshold: thr }] : []
    }).sort((a, b) => b.reorder_point - a.reorder_point).slice(0, 8)
    if (!rows.length) return { breaches: [], decision: { window_days: vel.window_days, flagged: 0 } }
    const names = rows.slice(0, 3).map((r) => r.name).join(", ")
    const advice = aadvice({
      what: { en: `For ${rows.length} items, your low-stock alert level (${thr} units) would warn too late: ${names}.`, ar: `لـ ${rows.length} منتجات، حد التنبيه لديك (${thr} وحدات) سيحذّر متأخرًا: ${names}.` },
      why: { en: "These sell fast enough that stock reaches zero before a new order can arrive.", ar: "تُباع بسرعة تجعل المخزون ينفد قبل وصول طلب جديد." },
      recommend: { en: "Reorder when stock reaches the level below (a projection from recent sales).", ar: "أعد الطلب عندما يصل المخزون إلى الحد أدناه (توقع من المبيعات الأخيرة)." },
      action: { en: "Review the levels and note them in your purchasing routine.", ar: "راجع المستويات وأدرجها في روتين المشتريات." }, target: { screen: "reports.inventory" },
      supporting: rows.slice(0, 4).flatMap((r) => [projection(`${r.name}: reorder level`, `${r.name}: حد إعادة الطلب`, r.reorder_point), commerce(`${r.name}: sold per day`, `${r.name}: المباع يوميًا`, r.rate)]).slice(0, 6),
      prepared: [otask(ctx, { id: "review_reorder_levels", label: { en: "Add a task to review reorder levels", ar: "أضف مهمة لمراجعة مستويات إعادة الطلب" }, title: "Review reorder levels", detail: rows.map((r) => `${r.name}: reorder at ${r.reorder_point} units (safety stock ${r.safety_stock}, sells ${r.rate} per day)`).join("\n"), priority: "normal", dueInDays: 5 })],
    })
    const wk = isoWeekKey(ctx.now)
    const b: Breach = obreach(`reorder_points:${wk}`, "inventory", wk, "info", "Reorder levels", advice, { reorder_levels: rows })
    return { breaches: [b], decision: { window_days: vel.window_days, flagged: rows.length } }
  },
  notice: onotice({ en: "Some reorder levels are too low", ar: "بعض مستويات إعادة الطلب منخفضة جدًا" }, () => ({ en: "Some reorder levels are too low", ar: "بعض مستويات إعادة الطلب منخفضة جدًا" }), "info"),
})
