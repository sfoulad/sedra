import { defineSkill } from "../engine"
import { adviceNotice, adviceRecommendation, type Advice, fact } from "../advice"
import { fill } from "../text"
import type { Breach } from "../types"

/**
 * Khalid (manager): manager.objective_pace_watch. Tells the owners once when an active objective with a measured
 * target is falling behind the pace needed to reach it, early enough to still recover, and records a recommendation
 * people can accept or decline. Numbers come only from memory.objectives.progress (Sedra's own analytics over the
 * objective's period). Nothing is said without a target and a measured value, or before the period is far enough along
 * (default 25%) for the pace to mean anything. Manual objectives are never judged.
 */
const KPI_HELPER: Record<string, "sales" | "marketing" | "manager"> = { net_sales: "sales", total_sales: "sales", orders_count: "sales", reservations_count: "sales", average_order_value: "marketing", discounts: "marketing" }

export default defineSkill({
  key: "manager.objective_pace_watch",
  version: "1.0.0",
  specialist: "manager",
  kind: "monitor",
  title: { en: "Objective progress", ar: "تقدم الأهداف" },
  description: {
    en: "Tells you once when one of your active objectives is falling behind the pace needed to reach it, with a recommendation. Skips objectives without a target or enough data.",
    ar: "يبلّغك مرة واحدة عندما يتأخر أحد أهدافك النشطة عن الوتيرة المطلوبة لبلوغه، مع توصية. يتجاوز الأهداف التي لا هدف رقمي لها أو لا تتوفر لها بيانات كافية.",
  },
  triggers_text: { en: "When orders and payments arrive, and every 2 hours.", ar: "عند وصول الطلبات والمدفوعات، وكل ساعتين." },
  covers: ["manager.objective_pace_watch@1"],
  params: {
    tolerance: { type: "percentage", min: 5, max: 50, default: 10, label: { en: "Allow a shortfall of", ar: "السماح بتأخر بنسبة" }, help: { en: "How far behind the expected pace before you are told.", ar: "مقدار التأخر عن الوتيرة المتوقعة قبل التبليغ." } },
    min_elapsed: { type: "percentage", min: 10, max: 60, default: 25, label: { en: "Wait until the period is", ar: "الانتظار حتى يبلغ الوقت" }, help: { en: "Share of the objective's period that must pass first.", ar: "نسبة من مدة الهدف يجب أن تمضي أولًا." } },
  },
  capabilities: ["memory.objectives.list", "memory.objectives.progress", "memory.recommendations.propose"],
  events: ["order.placed", "payment.captured"],
  schedule: { every_minutes: 120 },
  notify: "owners",
  async evaluate(ctx) {
    const list: any = await ctx.call("memory.objectives.list", { status: ["active"], limit: 20 })
    const tol = Number(ctx.params.tolerance) / 100, minElapsed = Number(ctx.params.min_elapsed)
    const breaches: Breach[] = []
    let judged = 0, skipped = 0
    for (const o of (list?.objectives ?? []).slice(0, 10)) {
      if (!o.kpi || o.kpi === "manual" || o.target_value === null || !o.period_start || !o.period_end) { skipped++; continue }
      const r: any = await ctx.call("memory.objectives.progress", { id: o.id })
      const p = r?.progress
      if (!p || typeof p.current !== "number" || typeof p.target !== "number" || typeof p.period_elapsed_percent !== "number" || p.period_elapsed_percent < minElapsed || p.status === "achieved") { skipped++; continue }
      judged++
      const expected = p.target * (p.period_elapsed_percent / 100)
      if (!(p.current < expected * (1 - tol))) continue
      const helper = KPI_HELPER[String(o.kpi)] ?? "manager"
      const gap = Math.round((expected - p.current) * 100) / 100
      const advice: Advice = {
        what: fill({ en: "\"{t}\" is behind: {c} so far, where about {e} was expected by now (target {g}).", ar: "\"{t}\" متأخر: {c} حتى الآن بينما كان المتوقع نحو {e} (الهدف {g})." }, { t: String(o.title).slice(0, 80), c: p.current, e: Math.round(expected * 100) / 100, g: p.target }),
        why: { en: "The longer it stays behind, the harder it is to recover before the period ends.", ar: "كلما طال التأخر صعب التعويض قبل نهاية المدة." },
        recommend: { en: "Decide whether to push this week (promotions, follow-ups) or move the target.", ar: "قرّر هل تدفع هذا الأسبوع (عروض ومتابعات) أم تعدّل الهدف." },
        specialist: helper, action: { en: "Open the objective and review its plan.", ar: "افتح الهدف وراجع خطته." }, target: { screen: "objectives.detail", id: o.id },
        prepared: [{
          id: "recovery_task", label: { en: "Create a recovery task for this objective", ar: "إنشاء مهمة تعافٍ لهذا الهدف" },
          preview: fill({ en: "A task \"Recover: {t}\" will be added to your team's work for you to plan this week's push.", ar: "ستُضاف مهمة \"تعافٍ: {t}\" إلى عمل فريقك لتخطيط دفعة هذا الأسبوع." }, { t: String(o.title).slice(0, 60) }),
          capability: "memory.assignments.save", input: { title: `Recover: ${String(o.title).slice(0, 60)}`, detail: "Plan this week's push to get back on pace.", objective_id: o.id, executor: "person", priority: "high", due_at: new Date(ctx.now.getTime() + 3 * 864e5).toISOString() }, requires_approval: false, target: { screen: "objectives.detail", id: o.id },
        }],
      }
      advice.supporting = [fact("So far", "حتى الآن", p.current), fact("Expected by now", "المتوقع حتى الآن", Math.round(expected * 100) / 100), fact("Target", "الهدف", p.target)]
      breaches.push({
        subject_key: `objective_behind:${o.id}`, subject_type: "objective", subject_id: o.id, severity: "warning",
        data: { label: String(o.title).slice(0, 80), advice, specialist: helper, kpi: o.kpi, current: p.current, expected: Math.round(expected * 100) / 100, target: p.target, gap, elapsed_percent: p.period_elapsed_percent },
        // A second, firmer notice once most of the period has passed and it is still behind (never at the moment it opens).
        escalations: p.period_elapsed_percent >= 75 ? [] : [{ level: 1, at: new Date(new Date(o.period_start).getTime() + (new Date(o.period_end).getTime() - new Date(o.period_start).getTime()) * 0.75), to: "owners" }],
      })
    }
    return { breaches, decision: { objectives: list?.count ?? 0, judged, skipped_insufficient_data: skipped, behind: breaches.length } }
  },
  notice(_ctx, kind, eps) {
    if (kind === "escalated") return { severity: "warning", title: { en: "An objective is still behind", ar: "هدف ما زال متأخرًا" }, body: fill({ en: "Most of the period has passed and these are still behind: {n}. Decide now whether to push or move the target.", ar: "مضى معظم المدة وما زالت هذه الأهداف متأخرة: {n}. قرّر الآن هل تدفع أم تعدّل الهدف." }, { n: { en: eps.map((e: any) => e.data?.label).join(", "), ar: eps.map((e: any) => e.data?.label).join("، ") } }), requires_action: true }
    if (kind !== "opened") return null
    return adviceNotice({ one: { en: "An objective is falling behind", ar: "هدف يتأخر عن وتيرته" }, many: (n) => ({ en: `${n} objectives are falling behind`, ar: `${n} أهداف تتأخر عن وتيرتها` }) }, eps)
  },
  recommend(_ctx, ep) {
    const a = ep.data?.advice as Advice | undefined
    if (!a) return null
    return adviceRecommendation("operations", a, [{ source: "memory.objectives.progress", summary: `Measured ${ep.data.current} of target ${ep.data.target}; about ${ep.data.expected} expected at ${ep.data.elapsed_percent}% of the period.` }])
  },
})
