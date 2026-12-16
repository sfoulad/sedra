import { defineSkill } from "../engine"
import { fill } from "../text"
import { daysOfCover, reorderPlan, round1 } from "../ops-engines"
import { aadvice, commerce, enoughHistory, fact, label, loadStock, loadVelocity, obreach, onotice, otask, projection, statsOf } from "../ops-kit"
import type { Breach } from "../types"

/**
 * Ali: items that will run out soon at the pace they sell (days of cover), before they are out. stock_watch handles fixed thresholds
 * and items already out; this reads demand from real orders. Days of cover and the suggested quantity are projections: the recent
 * average continues, nothing on order is counted. A task to reorder is prepared; nothing is ordered.
 */
export default defineSkill({
  key: "inventory.stockout_risk",
  version: "1.0.0",
  specialist: "inventory",
  kind: "monitor",
  title: { en: "Stock-out risk", ar: "خطر نفاد المخزون" },
  description: {
    en: "Warns you when an item will run out within a few days at the pace it sells, with the quantity to reorder, and prepares a reorder task.",
    ar: "ينبّهك عندما سينفد منتج خلال أيام قليلة بحسب سرعة بيعه، مع الكمية المقترحة لإعادة الطلب، ويجهّز مهمة لإعادة الطلب.",
  },
  triggers_text: { en: "Every 6 hours.", ar: "كل 6 ساعات." },
  covers: ["inventory.low_stock_watch@1"],
  params: {
    cover_warn_days: { type: "integer", min: 1, max: 60, default: 7, label: { en: "Warn when stock lasts less than (days)", ar: "التنبيه عندما يكفي المخزون أقل من (أيام)" }, help: { en: "Days of cover at the recent selling pace.", ar: "أيام التغطية بحسب سرعة البيع الأخيرة." } },
    lead_time_days: { type: "integer", min: 1, max: 90, default: 7, label: { en: "Supplier delivery time (days)", ar: "مدة توريد المورد (أيام)" }, help: { en: "How long a new order takes to arrive. Items that run out sooner are marked urgent.", ar: "المدة التي يستغرقها وصول طلب جديد. المنتجات التي تنفد قبلها تُعدّ عاجلة." } },
    history_days: { type: "integer", min: 14, max: 90, default: 30, label: { en: "Sales history used (days)", ar: "مدة سجل المبيعات المستخدمة (أيام)" }, help: { en: "Selling pace is the average over this many days.", ar: "سرعة البيع هي المتوسط خلال هذه المدة." } },
    order_cover_days: { type: "integer", min: 7, max: 180, default: 30, label: { en: "One order should cover (days)", ar: "يجب أن يغطي الطلب الواحد (أيام)" }, help: { en: "Used for the suggested quantity.", ar: "تُستخدم للكمية المقترحة." } },
    service_level_pct: { type: "percentage", min: 80, max: 99, default: 95, label: { en: "Service level (%)", ar: "مستوى الخدمة (%)" }, help: { en: "Higher means more safety stock.", ar: "الأعلى يعني مخزون أمان أكبر." } },
  },
  capabilities: ["inventory.levels.list", "orders.list", "memory.assignments.save"],
  events: [],
  schedule: { every_minutes: 360 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const stock = await loadStock(ctx)
    if (!stock) return { breaches: [], decision: { stock_available: false } }
    const vel = await loadVelocity(ctx, Number(ctx.params.history_days))
    if (!enoughHistory(vel)) return { breaches: [], decision: { enough_history: false } }
    const warn = Number(ctx.params.cover_warn_days), lead = Number(ctx.params.lead_time_days)
    const risks: { row: any; rate: number; cover: number; qty: number }[] = []
    for (const s of stock) {
      if (s.available <= 0) continue
      const st = statsOf(vel, s.variant_id)
      const cover = daysOfCover(s.available, st.mean)
      if (cover === null || cover > warn) continue
      const plan = reorderPlan({ rate: st.mean, sd: st.sd, available: s.available, lead_days: lead, order_cover_days: Number(ctx.params.order_cover_days), service_pct: Number(ctx.params.service_level_pct), multiple: 1 })
      risks.push({ row: s, rate: st.mean, cover, qty: plan.suggested_qty })
    }
    risks.sort((a, b) => a.cover - b.cover)
    const breaches: Breach[] = risks.slice(0, 10).map(({ row, rate, cover, qty }) => {
      const name = label(row), days = Math.max(1, Math.floor(cover)), urgent = cover <= lead
      const advice = aadvice({
        what: fill({ en: "{n} will run out in about {d} days at the pace it sells ({a} left).", ar: "سينفد {n} خلال نحو {d} أيام بحسب سرعة بيعه (المتبقي {a})." }, { n: name, d: days, a: row.available }),
        why: urgent ? { en: `A new order takes about ${lead} days to arrive, so it can run out before then and sales are lost.`, ar: `يستغرق وصول طلب جديد نحو ${lead} أيام، لذا قد ينفد قبل ذلك وتضيع المبيعات.` } : { en: "Ordering now keeps it on sale without a gap.", ar: "الطلب الآن يُبقيه متوفرًا دون انقطاع." },
        recommend: { en: `Reorder about ${qty} units (a projection from recent sales; nothing already on order is counted).`, ar: `أعد طلب نحو ${qty} وحدة (توقع من المبيعات الأخيرة؛ لا تُحتسب الكميات المطلوبة مسبقًا).` },
        action: { en: "Check what is already on order, then order from your supplier.", ar: "تحقق مما هو مطلوب مسبقًا ثم اطلب من المورد." }, target: { screen: "reports.inventory" },
        supporting: [fact("Available now", "المتاح الآن", row.available), commerce("Sold per day (recent average)", "المباع يوميًا (المتوسط الأخير)", round1(rate)), projection("Days of cover", "أيام التغطية", round1(cover)), projection("Suggested reorder", "الكمية المقترحة", qty)],
        prepared: [otask(ctx, { id: "reorder_item", label: { en: "Add a task to reorder this item", ar: "أضف مهمة لإعادة طلب هذا المنتج" }, title: `Reorder ${name}`.slice(0, 160), detail: `${name}: ${row.available} left, about ${round1(rate)} sold per day, roughly ${days} days of cover. Suggested reorder: ${qty} units (projection; stock already on order is not counted). Check with your supplier and place the order.`, priority: urgent ? "high" : "normal", dueInDays: urgent ? 1 : 3 })],
      })
      return obreach(`cover:${row.variant_id}`, "variant", row.variant_id, urgent ? "warning" : "info", name, advice, { days_of_cover: round1(cover), suggested_qty: qty })
    })
    return { breaches, decision: { window_days: vel.window_days, at_risk: risks.length } }
  },
  notice: onotice({ en: "An item is about to run out", ar: "منتج على وشك النفاد" }, (n) => ({ en: `${n} items are about to run out`, ar: `${n} منتجات على وشك النفاد` })),
})
