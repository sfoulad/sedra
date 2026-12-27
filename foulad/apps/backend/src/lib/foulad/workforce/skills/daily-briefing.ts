import { reportIncomplete } from "../../currency-totals"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { defineSkill } from "../engine"
import { SPECIALIST_DEFAULTS } from "../../specialist-identity"
import { fill, join, money } from "../text"
import type { L10n } from "../types"

/**
 * Khalid (manager): the daily briefing, delivered at the merchant's chosen time (business time zone), server-side,
 * whether or not anyone opens the app. Consolidates manager.daily_briefing with sales_anomaly_watch (a flag when
 * yesterday's sales fell sharply against the same day last week), fulfilment_backlog (orders waiting), the approvals
 * digest (pending approvals), workforce_health (specialist checks that failed) and the open alerts of every
 * specialist (linked, not repeated). Numbers come only from reports.daily_briefing and the engine's own records.
 * Optional AI step (off by default): a one-line focus suggestion through native AI, with a deterministic fallback.
 */
export default defineSkill({
  key: "manager.daily_briefing",
  version: "1.0.0",
  specialist: "manager",
  kind: "scheduled",
  title: { en: "Daily briefing", ar: "الملخص اليومي" },
  description: {
    en: "Every morning: yesterday's sales against last week, orders waiting, low stock, approvals waiting and the specialists' open alerts, with a flag when sales dropped sharply.",
    ar: "كل صباح: مبيعات الأمس مقارنة بالأسبوع الماضي، والطلبات المنتظرة، والمخزون المنخفض، والموافقات المنتظرة، وتنبيهات المختصين المفتوحة، مع إشارة عند انخفاض المبيعات بشدة.",
  },
  triggers_text: { en: "Every day at the chosen time (business time).", ar: "كل يوم في الوقت المختار (بتوقيت النشاط)." },
  covers: ["manager.daily_briefing@1", "manager.sales_anomaly_watch@1", "sales.fulfilment_backlog@1", "manager.approval_backlog@1", "manager.workforce_health@1"],
  params: {
    time_of_day: { type: "time_of_day", default: "08:00", label: { en: "Delivery time", ar: "وقت الإرسال" }, help: { en: "In the business's time zone.", ar: "بتوقيت النشاط." } },
    anomaly_drop_pct: { type: "percentage", min: 10, max: 90, default: 40, label: { en: "Flag a sales drop of", ar: "الإشارة إلى انخفاض المبيعات بنسبة" }, help: { en: "Yesterday's sales against the same day last week.", ar: "مبيعات الأمس مقارنة بنفس اليوم من الأسبوع الماضي." } },
    ai_assist: { type: "boolean", default: false, label: { en: "Add a focus suggestion from Sedra AI", ar: "إضافة اقتراح أولوية من ذكاء سيدرا" }, help: { en: "Uses the business's AI budget where Sedra AI is enabled; otherwise a standard suggestion is used.", ar: "يستخدم ميزانية الذكاء الاصطناعي للنشاط حيث يكون ذكاء سيدرا مفعّلًا؛ وإلا يُستخدم اقتراح قياسي." } },
  },
  capabilities: ["reports.daily_briefing"],
  events: [],
  schedule: { daily_at_param: "time_of_day" },
  async run(ctx) {
    const b: any = await ctx.call("reports.daily_briefing", {})
    const c = ctx.container
    const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
    const open = (await pg.raw(`select specialist, count(*)::int as n from foulad_workforce_episode where tenant_id = ? and state = 'open' and deleted_at is null group by specialist`, [ctx.tenant.id])).rows as any[]
    const failed = Number((await pg.raw(`select count(*)::int as n from foulad_workforce_run where tenant_id = ? and status = 'failed' and dry_run = false and finished_at > now() - interval '24 hours' and deleted_at is null`, [ctx.tenant.id])).rows[0]?.n ?? 0)
    const cur = b.currency_code ?? ctx.tenant.currency
    const y = b.yesterday ?? { orders: 0, revenue: 0, vs_last_week_pct: null }
    const drop = Number(ctx.params.anomaly_drop_pct)
    const anomaly = !reportIncomplete(b) && typeof y.vs_last_week_pct === "number" && y.vs_last_week_pct <= -drop
    const pct = (p: number | null): L10n => (p === null || p === undefined ? { en: "no sales the same day last week", ar: "لا مبيعات في نفس اليوم من الأسبوع الماضي" } : { en: `${p > 0 ? "+" : ""}${p}% vs last week`, ar: `${p > 0 ? "+" : ""}${p}% مقارنة بالأسبوع الماضي` })
    const roles = new Map(SPECIALIST_DEFAULTS.map((d) => [d.key as string, d.role]))
    const alerts: L10n = open.length ? { en: open.map((o) => `${roles.get(o.specialist)?.en ?? o.specialist} ${o.n}`).join(", "), ar: open.map((o) => `${roles.get(o.specialist)?.ar ?? o.specialist} ${o.n}`).join("، ") } : { en: "none", ar: "لا يوجد" }
    const lines: L10n[] = [
      fill({ en: "Yesterday: {o} orders, {r} ({p}).", ar: "أمس: {o} طلبات، {r} ({p})." }, { o: y.orders, r: reportIncomplete(b) ? { en: "sales figures incomplete, not shown", ar: "أرقام المبيعات غير مكتملة ولا تُعرض" } : b.mixed_currency === true ? (y.by_currency ?? []).map((c: any) => money(c.revenue, c.currency_code)).join(", ") : money(y.revenue, cur), p: reportIncomplete(b) ? { en: "no comparison", ar: "لا مقارنة" } : b.mixed_currency === true ? { en: "per currency, not combined", ar: "لكل عملة دون جمع" } : pct(y.vs_last_week_pct) }),
      fill({ en: "Orders to prepare: {f}. Low-stock items: {l}. Approvals waiting: {a}.", ar: "طلبات للتجهيز: {f}. منتجات منخفضة المخزون: {l}. موافقات منتظرة: {a}." }, { f: b.to_fulfill?.count ?? 0, l: (b.low_stock ?? []).length, a: b.pending_approvals ?? 0 }),
      fill({ en: "Open specialist alerts: {x}.", ar: "تنبيهات المختصين المفتوحة: {x}." }, { x: alerts }),
    ]
    if (anomaly) lines.unshift(fill({ en: "Sales dropped {d}% against the same day last week.", ar: "انخفضت المبيعات {d}% مقارنة بنفس اليوم من الأسبوع الماضي." }, { d: Math.abs(y.vs_last_week_pct) }))
    if (failed) lines.push(fill({ en: "{n} specialist checks could not finish in the last 24 hours.", ar: "تعذّر إكمال {n} من فحوص المختصين خلال آخر 24 ساعة." }, { n: failed }))
    // Deterministic focus first; Sedra AI only when enabled for this business and admitted by its budget.
    const focus: L10n = (b.to_fulfill?.count ?? 0) > 0 ? { en: "Focus: prepare the waiting orders first.", ar: "الأولوية: جهّز الطلبات المنتظرة أولًا." }
      : (b.pending_approvals ?? 0) > 0 ? { en: "Focus: decide the waiting approvals.", ar: "الأولوية: قرّر الموافقات المنتظرة." }
      : (b.low_stock ?? []).length > 0 ? { en: "Focus: restock the low items.", ar: "الأولوية: أعد تخزين المنتجات المنخفضة." }
      : { en: "Nothing urgent today.", ar: "لا شيء عاجل اليوم." }
    const facts = { yesterday: y, to_fulfill: b.to_fulfill?.count ?? 0, low_stock: (b.low_stock ?? []).length, pending_approvals: b.pending_approvals ?? 0, open_alerts: open, failed_checks: failed, anomaly }
    // max_output_tokens 800: thinking tokens count inside max_tokens, so the ~100-token answer needs headroom.
    const ai = await ctx.ai({ purpose: "scheduled_review", system: "You write one short, factual focus suggestion for a shop's morning briefing, in English and Arabic. Use only the numbers given. Return JSON {\"en\": string, \"ar\": string}.", input: JSON.stringify(facts), max_output_tokens: 800, output_schema: { type: "object", properties: { en: { type: "string" }, ar: { type: "string" } }, required: ["en", "ar"] } }, focus)
    lines.push(ai.text)
    await ctx.notify({ severity: anomaly ? "warning" : "info", title: { en: "Daily briefing", ar: "الملخص اليومي" }, body: join(lines) }, "managers_and_owners", { kind: "briefing", ai_assisted: ai.ai })
    return { decision: { ...facts, delivered: !ctx.run.dry_run, ai_assisted: ai.ai } }
  },
})
