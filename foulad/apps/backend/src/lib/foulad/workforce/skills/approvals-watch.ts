import { defineSkill } from "../engine"
import { approvalPresentation } from "../../approval-kinds"
import { specialistForCapability } from "../../office"
import { HOURS, fill, listOf } from "../text"
import type { Breach } from "../types"

/**
 * Khalid (manager): pending approvals follow-up. Consolidates manager.approval_backlog and
 * manager.approval_expiry_watch into one approvals skill on approvals.list. The "approval needed" notification is
 * already sent when an approval is created (routed to the specialist that owns the capability); this skill never
 * repeats it. It tells the owners once when an approval has waited longer than the escalation delay, and once more
 * when it is about to expire. Deciding stays a person's act in the Sedra app. The digest lives in the daily briefing.
 */
export default defineSkill({
  key: "manager.approvals_watch",
  version: "1.0.0",
  specialist: "manager",
  kind: "monitor",
  title: { en: "Approvals follow-up", ar: "متابعة الموافقات" },
  description: {
    en: "Tells the owners once when a request has waited too long for approval, and once more shortly before it expires. Approvals are always decided by a person.",
    ar: "يبلّغ المالكين مرة واحدة عندما ينتظر طلب الموافقة مدة طويلة، ومرة أخرى قبل انتهاء صلاحيته بقليل. يقرّر الموافقات دائمًا شخص من الفريق.",
  },
  triggers_text: { en: "When a request needs approval, at its deadlines, and every 15 minutes.", ar: "عند وصول طلب يحتاج موافقة، وعند مواعيده، وكل 15 دقيقة." },
  covers: ["manager.approval_backlog@1", "manager.approval_expiry_watch@1"],
  params: {
    escalate_after_hours: { type: "hours", min: 1, max: 23, default: 4, label: { en: "Remind owners after", ar: "تذكير المالكين بعد" }, help: { en: "Time a request has waited for a decision.", ar: "المدة التي انتظرها الطلب دون قرار." } },
    expiry_warning_hours: { type: "hours", min: 1, max: 12, default: 2, label: { en: "Warn before expiry", ar: "التنبيه قبل انتهاء الصلاحية" }, help: { en: "Approvals expire after 24 hours; the owners are warned this long before.", ar: "تنتهي صلاحية الموافقات بعد 24 ساعة؛ ويُنبَّه المالكون قبل ذلك بهذه المدة." } },
  },
  capabilities: ["approvals.list"],
  events: ["foulad.approval.created"],
  schedule: { every_minutes: 15 },
  notify: "owners",
  async evaluate(ctx) {
    const esc = Number(ctx.params.escalate_after_hours) * 3600e3
    const warn = Number(ctx.params.expiry_warning_hours) * 3600e3
    const list: any[] = await ctx.call("approvals.list", { status: "pending", limit: 100 })
    const opened = await ctx.openEpisodes()
    const breaches: Breach[] = []
    let next: Date | null = null
    for (const a of list) {
      const created = new Date(a.created_at), expires = new Date(a.expires_at)
      if (expires <= ctx.now) continue
      const at1 = new Date(created.getTime() + esc), at2 = new Date(Math.max(created.getTime(), expires.getTime() - warn))
      for (const t of [at1, at2]) if (t > ctx.now && (!next || t < next)) next = t
      if (at1 > ctx.now && at2 > ctx.now) continue
      const p: any = approvalPresentation({ capability: a.capability, tenant_id: ctx.tenant.id, input: {} })
      breaches.push({
        subject_key: `approval:${a.id}`, subject_type: "approval", subject_id: a.id, severity: "warning",
        data: { expiring: at2 <= ctx.now, label: p?.summary?.en ?? a.capability, label_ar: p?.summary?.ar ?? a.capability, kind: p?.kind ?? null, capability: a.capability, related_specialist: specialistForCapability(a.capability), created_at: a.created_at, expires_at: a.expires_at },
        // Opened for waiting too long: one more notice when it is about to expire. Opened already expiring: none.
        escalations: (opened.get(`approval:${a.id}`)?.data?.expiring ?? at2 <= ctx.now) ? [] : [{ level: 1, at: at2, to: "owners" }],
      })
    }
    return { breaches, next_check_at: next, decision: { pending: list.length, waiting_long: breaches.length } }
  },
  notice(ctx, kind, eps) {
    const names = { en: listOf(eps.map((e: any) => String(e.data?.label ?? e.subject_id)), 3).en, ar: listOf(eps.map((e: any) => String(e.data?.label_ar ?? e.data?.label ?? e.subject_id)), 3).ar }
    if (kind === "opened" && !eps.every((e: any) => e.data?.expiring)) return {
      severity: "warning",
      title: { en: eps.length === 1 ? "A request is waiting for your approval" : `${eps.length} requests are waiting for approval`, ar: eps.length === 1 ? "طلب ينتظر موافقتك" : `${eps.length} طلبات تنتظر الموافقة` },
      body: fill({ en: "Waiting more than {h}: {names}. Review them in Approvals.", ar: "تنتظر أكثر من {h}: {names}. راجعها في الموافقات." }, { h: HOURS(Number(ctx.params.escalate_after_hours)), names }),
    }
    if (kind === "opened" || kind === "escalated") return {
      severity: "warning",
      title: { en: "Approvals expiring soon", ar: "موافقات توشك على الانتهاء" },
      body: fill({ en: "These expire within {h} and will then be cancelled: {names}.", ar: "تنتهي صلاحيتها خلال {h} ثم تُلغى: {names}." }, { h: HOURS(Number(ctx.params.expiry_warning_hours)), names }),
    }
    return null
  },
})
