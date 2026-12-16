import { defineSkill } from "../engine"
import { reorderPlan, round1 } from "../ops-engines"
import { addDays, erpReport, num } from "../finance-kit"
import { aadvice, accounting, commerce, enoughHistory, isoWeekKey, label, loadStock, loadUnitCosts, loadVelocity, moneyOf, obreach, onotice, otask, projection, statsOf, ymd } from "../ops-kit"
import type { Breach } from "../types"

/**
 * Ali: the weekly buying list and a DRAFT purchase list. Core has no purchase order capability (the only purchasing writes are
 * supplier bills and payments recorded AFTER goods arrive), so Ali does not invent one: the draft is a preview a person reads and
 * edits, carried by a task whose title and details are editable. Costs are the ledger's unit cost per SKU (`accounting`) and are left
 * "not available" where the ledger has none; the quantities are projections from stated assumptions. The exact missing ERP/Core
 * capability is listed in the contract (section ERP asks).
 */
export default defineSkill({
  key: "inventory.replenishment_plan",
  version: "1.0.0",
  specialist: "inventory",
  kind: "monitor",
  title: { en: "Replenishment plan", ar: "خطة التزويد" },
  description: {
    en: "Prepares a weekly buying list from your stock and sales: what to reorder and how much, with cost where your books have it, as a draft purchase list you can edit. Nothing is ordered.",
    ar: "يجهّز قائمة شراء أسبوعية من مخزونك ومبيعاتك: ما يجب إعادة طلبه وبأي كمية، مع التكلفة حيث تتوفر في دفاترك، كمسودة قائمة مشتريات يمكنك تعديلها. لا يُطلب شيء.",
  },
  triggers_text: { en: "Daily check; one plan per week.", ar: "فحص يومي؛ خطة واحدة كل أسبوع." },
  covers: ["inventory.replenishment_report@1", "inventory.purchase_order_draft@1"],
  params: {
    lead_time_days: { type: "integer", min: 1, max: 90, default: 7, label: { en: "Supplier delivery time (days)", ar: "مدة توريد المورد (أيام)" }, help: { en: "How long a new order takes to arrive.", ar: "المدة التي يستغرقها وصول طلب جديد." } },
    order_cover_days: { type: "integer", min: 7, max: 180, default: 30, label: { en: "One order should cover (days)", ar: "يجب أن يغطي الطلب الواحد (أيام)" }, help: { en: "Quantities reach the reorder level plus this many days of sales.", ar: "تصل الكميات إلى حد إعادة الطلب مضافًا إليه مبيعات هذه الأيام." } },
    service_level_pct: { type: "percentage", min: 80, max: 99, default: 95, label: { en: "Service level (%)", ar: "مستوى الخدمة (%)" }, help: { en: "Higher means more safety stock.", ar: "الأعلى يعني مخزون أمان أكبر." } },
    order_multiple: { type: "integer", min: 1, max: 1000, default: 1, label: { en: "Order in multiples of", ar: "الطلب بمضاعفات" }, help: { en: "Quantities are rounded up to this pack size.", ar: "تُقرّب الكميات للأعلى إلى حجم العبوة هذا." } },
    history_days: { type: "integer", min: 14, max: 90, default: 30, label: { en: "Sales history used (days)", ar: "مدة سجل المبيعات المستخدمة (أيام)" }, help: { en: "Needs at least 14 days of history.", ar: "تلزم 14 يومًا على الأقل من السجل." } },
  },
  capabilities: ["inventory.levels.list", "orders.list", "finance.erp_report", "memory.assignments.save"],
  events: [],
  schedule: { every_minutes: 1440 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const stock = await loadStock(ctx)
    if (!stock) return { breaches: [], decision: { stock_available: false } }
    const vel = await loadVelocity(ctx, Number(ctx.params.history_days))
    if (!enoughHistory(vel)) return { breaches: [], decision: { enough_history: false } }
    const lines0 = stock.flatMap((s) => {
      const st = statsOf(vel, s.variant_id)
      const p = reorderPlan({ rate: st.mean, sd: st.sd, available: s.available, lead_days: Number(ctx.params.lead_time_days), order_cover_days: Number(ctx.params.order_cover_days), service_pct: Number(ctx.params.service_level_pct), multiple: Number(ctx.params.order_multiple) })
      return p.reorder_now && p.suggested_qty > 0 ? [{ s, rate: st.mean, p }] : []
    }).sort((a, b) => a.s.available / Math.max(a.rate, 1e-9) - b.s.available / Math.max(b.rate, 1e-9)).slice(0, 25)
    if (!lines0.length) return { breaches: [], decision: { window_days: vel.window_days, lines: 0 } }
    const today = ymd(ctx.now)
    const costs = await loadUnitCosts(ctx, addDays(today, -89), today)
    const open = await erpReport(ctx, "commitments", { period: "today" })
    const openPos: any[] = open?.data.open_purchase_orders ?? []
    const cur = costs?.currency ?? String(ctx.tenant.currency ?? "").toUpperCase()
    const lines = lines0.map(({ s, rate, p }) => {
      const c = s.sku ? costs?.costs.get(String(s.sku)) : undefined
      return { variant_id: s.variant_id, sku: s.sku, name: label(s), available: s.available, sold_per_day: round1(rate), days_of_cover: rate > 0 ? round1(Math.max(0, s.available) / rate) : null, reorder_point: p.reorder_point, suggested_qty: p.suggested_qty, unit_cost: c ? Math.round(c.unit_cost * 1000) / 1000 : null, line_cost: c ? Math.round(c.unit_cost * p.suggested_qty * 1000) / 1000 : null, cost_source: c ? "accounting" : null }
    })
    const costed = lines.filter((l) => l.line_cost !== null)
    const total = costed.reduce((a, l) => a + (l.line_cost as number), 0)
    const draft = {
      kind: "draft_purchase_list", status: "draft", po_supported: false, not_a_purchase_order: true, supplier: null as null, currency: cur, lines,
      totals: { cost: costed.length ? Math.round(total * 1000) / 1000 : null, cost_source: costed.length ? "accounting" : null, costed_lines: costed.length, uncosted_lines: lines.length - costed.length },
      assumptions: [
        { en: "Recent average sales continue; no seasonality or promotion is assumed.", ar: "تستمر المبيعات الأخيرة بمتوسطها؛ لا يُفترض موسم أو عرض." },
        { en: `A new order takes ${ctx.params.lead_time_days} days to arrive; safety stock covers a ${ctx.params.service_level_pct}% service level.`, ar: `يستغرق وصول الطلب ${ctx.params.lead_time_days} أيام؛ ويغطي مخزون الأمان مستوى خدمة ${ctx.params.service_level_pct}%.` },
        { en: "Stock already on order is not counted: Core does not hold item quantities of open orders. Check them before ordering.", ar: "لا تُحتسب الكميات المطلوبة مسبقًا: لا يحتفظ النظام بكميات أصناف الطلبات المفتوحة. تحقق منها قبل الطلب." },
        { en: "Unit cost is the cost your books recorded per SKU over the last 90 days; lines without it show no cost.", ar: "تكلفة الوحدة هي التي سجّلتها دفاترك لكل رمز صنف خلال آخر 90 يومًا؛ البنود بدونها لا تعرض تكلفة." },
      ],
      missing: [{ code: "purchase_order_capability", label: { en: "Creating a purchase order is not available yet", ar: "إنشاء أمر شراء غير متاح بعد" } }, { code: "supplier_per_item", label: { en: "Which supplier sells each item is not recorded", ar: "المورد الذي يبيع كل صنف غير مسجّل" } }, ...(costs ? [] : [{ code: "unit_cost", label: { en: "Unit costs need your accounting books", ar: "تكاليف الوحدات تحتاج إلى دفاترك المحاسبية" } }])],
    }
    const text = lines.map((l) => `- ${l.name}${l.sku ? ` (${l.sku})` : ""}: ${l.suggested_qty} units${l.line_cost !== null ? `, about ${moneyOf(l.line_cost, cur)}` : ""}`).join("\n")
    const textAr = lines.map((l) => `- ${l.name}${l.sku ? ` (${l.sku})` : ""}: ${l.suggested_qty} وحدة${l.line_cost !== null ? `، نحو ${moneyOf(l.line_cost, cur)}` : ""}`).join("\n")
    const shown = lines.slice(0, 6)
    const prev = { en: `Draft purchase list (not an order): ${shown.map((l) => `${l.name} x ${l.suggested_qty}`).join("; ")}${lines.length > 6 ? ` and ${lines.length - 6} more` : ""}. A task with the full list is added; you edit it and order from your supplier yourself.`, ar: `مسودة قائمة مشتريات (ليست طلبًا): ${shown.map((l) => `${l.name} × ${l.suggested_qty}`).join("؛ ")}${lines.length > 6 ? ` و${lines.length - 6} غيرها` : ""}. تُضاف مهمة بالقائمة الكاملة؛ تعدّلها وتطلب من المورد بنفسك.` }
    const advice = aadvice({
      what: { en: `${lines.length} items need reordering this week.`, ar: `${lines.length} منتجات تحتاج إلى إعادة طلب هذا الأسبوع.` },
      why: { en: "They are at or below their reorder level at the pace they sell, so they can run out before a new order arrives.", ar: "هي عند حد إعادة الطلب أو دونه بحسب سرعة بيعها، فقد تنفد قبل وصول طلب جديد." },
      recommend: { en: "Review the draft purchase list, adjust quantities, and order from your suppliers.", ar: "راجع مسودة قائمة المشتريات وعدّل الكميات واطلب من مورديك." },
      action: { en: "Open the draft and add the task.", ar: "افتح المسودة وأضف المهمة." }, target: { screen: "reports.inventory" },
      supporting: [projection("Items to reorder", "منتجات لإعادة الطلب", lines.length), ...(draft.totals.cost !== null ? [accounting(`Estimated cost (${costed.length} costed lines)`, `التكلفة التقديرية (${costed.length} بنود لها تكلفة)`, moneyOf(draft.totals.cost, cur))] : []), commerce("Sales history used (days)", "سجل المبيعات المستخدم (أيام)", vel.window_days), ...(open ? [accounting("Open purchase orders in your books", "أوامر شراء مفتوحة في دفاترك", openPos.length)] : [])],
      prepared: [otask(ctx, { id: "prepare_purchase_order", label: { en: "Add a task with the draft purchase list", ar: "أضف مهمة بمسودة قائمة المشتريات" }, title: `Prepare purchase order (${lines.length} items)`, detail: `Draft purchase list (projection from recent sales; stock already on order is not counted):\n${text}\n\nقائمة مشتريات مسودة:\n${textAr}`, priority: "high", dueInDays: 2, preview: prev })],
    })
    const wk = isoWeekKey(ctx.now)
    const b: Breach = obreach(`replenishment:${wk}`, "inventory", wk, "warning", "Replenishment plan", advice, { purchase_draft: draft, missing: draft.missing })
    return { breaches: [b], decision: { window_days: vel.window_days, lines: lines.length, costed: costed.length } }
  },
  notice: onotice({ en: "Your weekly buying list is ready", ar: "قائمة المشتريات الأسبوعية جاهزة" }, () => ({ en: "Your weekly buying list is ready", ar: "قائمة المشتريات الأسبوعية جاهزة" })),
})
