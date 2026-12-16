import { defineSkill } from "../engine"
import { round1 } from "../ops-engines"
import { aadvice, commerce, enoughHistory, label, loadStock, loadVelocity, monthOf, obreach, onotice, otask, projection, rateOf } from "../ops-kit"
import type { Breach } from "../types"

/**
 * Ali: overstock. Items that sell, but whose stock would last much longer than the cover limit at the recent pace (a projection).
 * Items that do not sell at all belong to the slow and dead stock skill. Monthly, one finding; a review task is prepared.
 */
export default defineSkill({
  key: "inventory.overstock_watch",
  version: "1.0.0",
  specialist: "inventory",
  kind: "monitor",
  title: { en: "Overstock", ar: "فائض المخزون" },
  description: {
    en: "Monthly: lists items that sell but whose stock would last far longer than you need, so you can pause reordering, and prepares a review task.",
    ar: "شهريًا: يعرض المنتجات التي تُباع لكن مخزونها يكفي مدة أطول بكثير مما تحتاج، لتوقف إعادة الطلب، ويجهّز مهمة مراجعة.",
  },
  triggers_text: { en: "Daily check; one finding per month.", ar: "فحص يومي؛ نتيجة واحدة كل شهر." },
  covers: ["inventory.overstock_watch@1"],
  params: {
    max_cover_days: { type: "integer", min: 30, max: 730, default: 120, label: { en: "Too much when stock lasts more than (days)", ar: "زائد عندما يكفي المخزون أكثر من (أيام)" }, help: { en: "At the recent selling pace.", ar: "بحسب سرعة البيع الأخيرة." } },
    min_units: { type: "integer", min: 1, max: 10000, default: 20, label: { en: "Smallest stock to report (units)", ar: "أصغر مخزون للإبلاغ (وحدات)" }, help: { en: "Ignore items with fewer units.", ar: "تجاهل المنتجات الأقل من هذه الوحدات." } },
    history_days: { type: "integer", min: 14, max: 90, default: 30, label: { en: "Sales history used (days)", ar: "مدة سجل المبيعات المستخدمة (أيام)" }, help: { en: "Needs at least 14 days of history.", ar: "تلزم 14 يومًا على الأقل من السجل." } },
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
    const rows = stock.flatMap((s) => {
      const rate = rateOf(vel, s.variant_id)
      if (!(rate > 0) || s.available < Number(ctx.params.min_units)) return []
      const cover = s.available / rate
      return cover > Number(ctx.params.max_cover_days) ? [{ name: label(s), units: s.available, rate: round1(rate), cover: Math.round(cover) }] : []
    }).sort((a, b) => b.cover - a.cover).slice(0, 8)
    if (!rows.length) return { breaches: [], decision: { window_days: vel.window_days, flagged: 0 } }
    const advice = aadvice({
      what: { en: `${rows.length} items have far more stock than you need: ${rows.slice(0, 3).map((r) => `${r.name} (about ${r.cover} days)`).join(", ")}.`, ar: `${rows.length} منتجات لديها مخزون أكبر بكثير من حاجتك: ${rows.slice(0, 3).map((r) => `${r.name} (نحو ${r.cover} يومًا)`).join("، ")}.` },
      why: { en: "Extra stock ties up money and storage without selling faster.", ar: "المخزون الزائد يجمّد المال والتخزين دون أن يُباع أسرع." },
      recommend: { en: "Pause reordering these items and sell the excess before buying more.", ar: "أوقف إعادة طلب هذه المنتجات وبِع الفائض قبل شراء المزيد." },
      action: { en: "Review the list.", ar: "راجع القائمة." }, target: { screen: "reports.inventory" },
      supporting: rows.slice(0, 3).flatMap((r) => [projection(`${r.name}: days of cover`, `${r.name}: أيام التغطية`, r.cover), commerce(`${r.name}: sold per day`, `${r.name}: المباع يوميًا`, r.rate)]),
      prepared: [otask(ctx, { id: "review_overstock", label: { en: "Add a task to review overstock", ar: "أضف مهمة لمراجعة الفائض" }, title: "Review overstocked items", detail: rows.map((r) => `${r.name}: ${r.units} units, sells ${r.rate} per day, about ${r.cover} days of stock (projection)`).join("\n"), priority: "low", dueInDays: 7 })],
    })
    const b: Breach = obreach(`overstock:${monthOf(ctx.now)}`, "inventory", monthOf(ctx.now), "info", "Overstock", advice, { items: rows })
    return { breaches: [b], decision: { window_days: vel.window_days, flagged: rows.length } }
  },
  notice: onotice({ en: "Some items are overstocked", ar: "بعض المنتجات مخزونها زائد" }, () => ({ en: "Some items are overstocked", ar: "بعض المنتجات مخزونها زائد" }), "info"),
})
