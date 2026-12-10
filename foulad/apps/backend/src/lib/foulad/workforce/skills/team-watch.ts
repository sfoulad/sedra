import { defineSkill } from "../engine"
import { SPECIALIST_DEFAULTS, type SpecialistKey } from "../../specialist-identity"
import { adviceNotice, roleOf, type Advice, fact } from "../advice"
import { fill } from "../text"
import type { Breach, L10n } from "../types"

/**
 * Khalid (manager): the team's work. Consolidates manager.workforce_health (specialist checks that keep failing) and
 * manager.handoff_coordinator (work that is blocked or overdue and needs someone to pick it up), and adds the
 * performance targets a manager set: a specialist falling short of its target is raised once, with the figures in plain
 * words. Reads only: workforce.performance.get (the engine's real records, never invented) and memory.assignments.list.
 * It never retries, cancels or reassigns anything: a person decides, in the existing Tasks and Performance screens.
 */
const MEASURE: Record<string, { en: string; ar: string }> = {
  success_rate: { en: "completing its checks without errors", ar: "إكمال فحوصه دون أخطاء" },
  resolution_rate: { en: "closing the alerts it raises", ar: "إغلاق التنبيهات التي يرفعها" },
  tasks_completed: { en: "tasks completed", ar: "المهام المنجزة" },
  ai_cost_usd: { en: "Sedra AI spend", ar: "إنفاق ذكاء سيدرا" },
}
const shown = (m: string, v: number | string | null): string => (v === null ? "-" : m === "success_rate" || m === "resolution_rate" ? `${Math.round(Number(v) * 100)}%` : m === "ai_cost_usd" ? `$${v}` : String(v))
const nameOf = (k: string): L10n => roleOf(k as SpecialistKey) ?? { en: k, ar: k }

export default defineSkill({
  key: "manager.team_watch",
  version: "1.0.0",
  specialist: "manager",
  kind: "monitor",
  title: { en: "Team performance and hand-offs", ar: "أداء الفريق والتسليم بين المختصين" },
  description: {
    en: "Tells you once when a specialist keeps failing, misses a target you set, or when a task is blocked or overdue, with what to do next. Never changes anything itself.",
    ar: "يبلّغك مرة واحدة عندما يتعثر أحد المختصين أو لا يبلغ هدفًا حددته، أو عندما تتعطل مهمة أو تتأخر، مع الخطوة التالية. لا يغيّر شيئًا بنفسه.",
  },
  triggers_text: { en: "Every hour.", ar: "كل ساعة." },
  covers: ["manager.workforce_health@1", "manager.handoff_coordinator@1"],
  params: {
    window_days: { type: "integer", min: 3, max: 30, default: 7, label: { en: "Look back", ar: "الفترة المراجعة (أيام)" }, help: { en: "Days of the team's work to judge.", ar: "عدد أيام عمل الفريق التي تُراجع." } },
    overdue_after_days: { type: "integer", min: 1, max: 14, default: 1, label: { en: "Overdue task grace (days)", ar: "مهلة المهمة المتأخرة (أيام)" }, help: { en: "A task is raised this many days after its due date.", ar: "تُرفع المهمة بعد هذا العدد من الأيام من موعدها." } },
  },
  capabilities: ["workforce.performance.get", "memory.assignments.list"],
  events: [],
  schedule: { every_minutes: 60 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const breaches: Breach[] = []
    const days = Number(ctx.params.window_days)
    const perf: any = await ctx.call("workforce.performance.get", { period_days: days })
    const checked = { specialists: 0, targets: 0 }
    for (const s of perf?.specialists ?? []) {
      checked.specialists++
      const who = nameOf(s.key)
      const cur = s.current
      for (const [m, v] of Object.entries<any>(s.vs_target ?? {})) {
        checked.targets++
        // Not judged until there is enough genuine data behind the figure.
        if (v.met !== false) continue
        if (m === "success_rate" && (cur?.runs?.total ?? 0) < 5) continue
        if (m === "resolution_rate" && (cur?.alerts?.raised ?? 0) < 3) continue
        const advice: Advice = {
          what: fill({ en: "{who} is below the target you set for {m}: {a} against {t}.", ar: "{who} دون الهدف الذي حددته في {m}: {a} مقابل {t}." }, { who, m: MEASURE[m] ?? { en: m, ar: m }, a: shown(m, v.actual), t: shown(m, v.target) }),
          why: { en: "The work this specialist does for you is not reaching the level you expect.", ar: "عمل هذا المختص لا يبلغ المستوى الذي تتوقعه." },
          recommend: { en: "Review its recent runs and adjust its settings or your target.", ar: "راجع آخر أعماله وعدّل إعداداته أو هدفك." },
          specialist: s.key, action: { en: "Open the specialist's performance and recent runs.", ar: "افتح أداء المختص وآخر أعماله." }, target: { screen: "workforce.performance", id: s.key },
        }
        breaches.push({ subject_key: `team_target:${s.key}:${m}`, subject_type: "performance_target", subject_id: `${s.key}:${m}`, severity: "warning", data: { label: `${s.key} ${m}`, advice, specialist: s.key, measure: m, actual: v.actual, target: v.target } })
      }
      const failed = cur?.runs?.failed ?? 0, rate = cur?.runs?.success_rate
      if (failed >= 3 && typeof rate === "number" && rate < 0.6) {
        const advice: Advice = {
          what: fill({ en: "{who} could not finish {n} of its checks in the last {d} days.", ar: "تعذّر على {who} إكمال {n} من فحوصه خلال آخر {d} أيام." }, { who, n: failed, d: days }),
          why: { en: "While its checks fail, you may miss alerts you rely on it for.", ar: "طالما تفشل فحوصه قد تفوتك تنبيهات تعتمد عليه فيها." },
          recommend: { en: "Look at the failed runs and retry or turn the check off.", ar: "راجع الأعمال الفاشلة وأعد المحاولة أو أوقف الفحص." },
          specialist: s.key, action: { en: "Open the specialist's recent runs and retry them.", ar: "افتح آخر أعمال المختص وأعد المحاولة." }, target: { screen: "workforce.runs", id: s.key },
        }
        breaches.push({ subject_key: `team_failing:${s.key}`, subject_type: "specialist_runs", subject_id: s.key, severity: "warning", data: { label: `${s.key} failing`, advice, specialist: s.key, failed, success_rate: rate } })
      }
    }
    const list: any = await ctx.call("memory.assignments.list", { status: ["todo", "in_progress", "blocked"], limit: 100 })
    const grace = Number(ctx.params.overdue_after_days) * 864e5
    let blocked = 0, overdue = 0
    for (const a of list?.assignments ?? []) {
      const spec: SpecialistKey = SPECIALIST_DEFAULTS.some((d) => d.key === a.specialist) ? a.specialist : "manager"
      if (a.status === "blocked") {
        blocked++
        const advice: Advice = {
          what: fill({ en: "The task \"{t}\" is blocked{b}.", ar: "المهمة \"{t}\" متعطلة{b}." }, { t: String(a.title).slice(0, 80), b: a.blocker ? { en: `: ${String(a.blocker).slice(0, 80)}`, ar: `: ${String(a.blocker).slice(0, 80)}` } : "" }),
          why: { en: "Work waiting on a blocker holds up whatever depends on it.", ar: "العمل المعلّق بسبب عائق يؤخر كل ما يعتمد عليه." },
          recommend: { en: "Clear the blocker or hand the task to someone who can.", ar: "أزل العائق أو سلّم المهمة لمن يستطيع." },
          specialist: spec, action: { en: "Open the task and update it.", ar: "افتح المهمة وحدّثها." }, target: { screen: "assignments.detail", id: a.id },
        }
        if (a.version) advice.prepared = [{ id: "raise_priority", label: { en: "Mark the task urgent", ar: "تعليم المهمة كعاجلة" }, preview: { en: "The task moves to the top of its owner's list.", ar: "ستنتقل المهمة إلى أعلى قائمة صاحبها." }, capability: "memory.assignments.save", input: { id: a.id, if_version: a.version, priority: "urgent" }, requires_approval: false, target: { screen: "assignments.detail", id: a.id } }]
        if (a.blocker) advice.supporting = [fact("Blocked by", "سبب التعطل", String(a.blocker).slice(0, 120))]
        breaches.push({ subject_key: `team_blocked:${a.id}`, subject_type: "assignment", subject_id: a.id, severity: "warning", data: { label: String(a.title).slice(0, 80), advice, specialist: spec } })
      } else if (a.due_at && new Date(a.due_at).getTime() + grace < ctx.now.getTime()) {
        overdue++
        const advice: Advice = {
          what: fill({ en: "The task \"{t}\" is overdue.", ar: "المهمة \"{t}\" متأخرة." }, { t: String(a.title).slice(0, 80) }),
          why: { en: "Late tasks pile up and the original reason for them may no longer be handled.", ar: "المهام المتأخرة تتراكم وقد يبقى سببها دون معالجة." },
          recommend: { en: "Finish it, move its due date, or cancel it if it is no longer needed.", ar: "أنجزها أو أجّل موعدها أو ألغها إن لم تعد مطلوبة." },
          specialist: spec, action: { en: "Open the task and update it.", ar: "افتح المهمة وحدّثها." }, target: { screen: "assignments.detail", id: a.id },
          prepared: a.version ? [{
            id: "extend_due", label: { en: "Move the due date three days from now", ar: "تأجيل الموعد ثلاثة أيام من الآن" },
            preview: fill({ en: "The task \"{t}\" will be due on {d}.", ar: "ستصبح المهمة \"{t}\" مستحقة في {d}." }, { t: String(a.title).slice(0, 80), d: new Date(ctx.now.getTime() + 3 * 864e5).toISOString().slice(0, 10) }),
            capability: "memory.assignments.save", input: { id: a.id, if_version: a.version, due_at: new Date(ctx.now.getTime() + 3 * 864e5).toISOString() }, requires_approval: false, target: { screen: "assignments.detail", id: a.id },
          }] : undefined,
        }
        breaches.push({ subject_key: `team_overdue:${a.id}`, subject_type: "assignment", subject_id: a.id, severity: "info", data: { label: String(a.title).slice(0, 80), advice, specialist: spec } })
      }
    }
    return { breaches: breaches.slice(0, 25), decision: { ...checked, open_tasks: list?.count ?? 0, blocked, overdue, window_days: days } }
  },
  notice(_ctx, kind, eps) {
    if (kind !== "opened") return null
    return adviceNotice({ one: { en: "Your team needs a look", ar: "فريقك يحتاج مراجعة" }, many: (n) => ({ en: `${n} things in your team's work need a look`, ar: `${n} أمور في عمل فريقك تحتاج مراجعة` }) }, eps)
  },
})
