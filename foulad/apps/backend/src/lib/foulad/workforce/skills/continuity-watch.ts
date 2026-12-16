import { defineSkill } from "../engine"
import { adviceNotice, type Advice, taskAction, fact } from "../advice"
import { fill } from "../text"
import type { Breach } from "../types"

/**
 * Khalid (manager): business continuity. Warns the owners, once each, about what could interrupt the business: a Sedra
 * subscription that is past due (or whose trial or paid period is about to end without a way to renew), an open
 * subscription invoice, and a business verification that is expiring or has expired (which would stop new sales).
 * Reads only (subscription.get, business.verification.status). It never changes a plan, charges anything or touches
 * verification: those stay owner-only actions in the Sedra app. Subscription charging is not live; this reports the
 * state Sedra holds and never claims a charge happened.
 */
const DAY = 864e5

export default defineSkill({
  key: "manager.continuity_watch",
  version: "1.0.0",
  specialist: "manager",
  kind: "monitor",
  title: { en: "Subscription and business continuity", ar: "الاشتراك واستمرارية النشاط" },
  description: {
    en: "Warns you once when your subscription is overdue or about to end, or your business verification is expiring, so selling is not interrupted.",
    ar: "يحذّرك مرة واحدة عند تأخر اشتراكك أو قرب انتهائه أو قرب انتهاء توثيق نشاطك، حتى لا ينقطع البيع.",
  },
  triggers_text: { en: "Every 6 hours.", ar: "كل 6 ساعات." },
  covers: ["manager.continuity_watch@1"],
  params: {
    warn_days: { type: "integer", min: 2, max: 30, default: 7, label: { en: "Warn this many days ahead", ar: "التحذير قبل (أيام)" }, help: { en: "Before a trial, period or verification ends.", ar: "قبل انتهاء التجربة أو الفترة أو التوثيق." } },
  },
  capabilities: ["subscription.get", "business.verification.status"],
  events: [],
  schedule: { every_minutes: 360 },
  notify: "owners",
  async evaluate(ctx) {
    const warn = Number(ctx.params.warn_days) * DAY, breaches: Breach[] = []
    const decision: Record<string, unknown> = {}
    const days = (iso: string) => Math.max(0, Math.ceil((new Date(iso).getTime() - ctx.now.getTime()) / DAY))
    const sub: any = await ctx.tryCall("subscription.get", {})
    if (sub.ok && sub.data) {
      const s = sub.data
      decision.subscription = { status: s.status, plan: s.plan?.code ?? null }
      if (s.status === "past_due") {
        const advice: Advice = {
          what: { en: s.grace_ends_at ? `Your Sedra subscription payment is overdue; access continues until ${String(s.grace_ends_at).slice(0, 10)}.` : "Your Sedra subscription payment is overdue.", ar: s.grace_ends_at ? `دفعة اشتراكك في سيدرا متأخرة؛ يستمر الوصول حتى ${String(s.grace_ends_at).slice(0, 10)}.` : "دفعة اشتراكك في سيدرا متأخرة." },
          why: { en: "When the grace period ends your business moves to the free package and paid features stop.", ar: "عند انتهاء المهلة ينتقل نشاطك إلى الباقة المجانية وتتوقف الميزات المدفوعة." },
          recommend: { en: "Pay the open invoice or update the payment method.", ar: "ادفع الفاتورة المفتوحة أو حدّث طريقة الدفع." },
          specialist: "finance", action: { en: "Open your subscription.", ar: "افتح اشتراكك." }, target: { screen: "subscription" },
        }
        advice.supporting = [fact("Status", "الحالة", "past due"), ...(s.grace_ends_at ? [fact("Access continues until", "يستمر الوصول حتى", String(s.grace_ends_at).slice(0, 10))] : [])]
        advice.prepared = [taskAction({ id: "pay_subscription", now: ctx.now, label: { en: "A task for the owner to settle the subscription", ar: "مهمة للمالك لتسوية الاشتراك" }, preview: { en: "An urgent task is added to your work list. Payment itself happens in your subscription screen.", ar: "ستُضاف مهمة عاجلة إلى قائمة عملك. يتم الدفع نفسه من شاشة اشتراكك." }, title: "Settle the overdue Sedra subscription", detail: "The subscription payment is overdue. Pay the open invoice or update the payment method before the grace period ends.", priority: "urgent", dueInDays: 1, target: { screen: "subscription" } })]
        breaches.push({ subject_key: "continuity:past_due", subject_type: "subscription", subject_id: "past_due", severity: "critical", data: { label: "Subscription overdue", advice } })
      }
      const end = s.status === "trialing" ? s.trial?.ends_at : s.cancel_at_period_end || !s.auto_renews ? s.current_period_end : null
      if (end && new Date(end).getTime() > ctx.now.getTime() && new Date(end).getTime() - ctx.now.getTime() <= warn && ["trialing", "active"].includes(s.status) && !(s.status === "active" && s.auto_renews)) {
        const trial = s.status === "trialing", cancel = !!s.cancel_at_period_end
        const advice: Advice = {
          what: fill({ en: trial ? "Your trial ends in {d} days." : cancel ? "Your subscription ends in {d} days and will not renew." : "Your subscription renews in {d} days but has no saved payment method to renew automatically.", ar: trial ? "تنتهي تجربتك خلال {d} أيام." : cancel ? "ينتهي اشتراكك خلال {d} أيام ولن يتجدد." : "يتجدد اشتراكك خلال {d} أيام لكن لا توجد طريقة دفع محفوظة للتجديد التلقائي." }, { d: days(end) }),
          why: { en: "After it ends the business moves to the free package and paid features stop.", ar: "بعد انتهائه ينتقل النشاط إلى الباقة المجانية وتتوقف الميزات المدفوعة." },
          recommend: cancel ? { en: "Keep the subscription if you still need the paid features.", ar: "أبقِ الاشتراك إن كنت ما زلت تحتاج الميزات المدفوعة." } : { en: "Choose a package and save a payment method before it ends.", ar: "اختر باقة واحفظ طريقة دفع قبل انتهائه." },
          specialist: "finance", action: { en: "Open your subscription.", ar: "افتح اشتراكك." }, target: { screen: "subscription" },
        }
        advice.supporting = [fact("Ends on", "ينتهي في", String(end).slice(0, 10)), fact("Days left", "الأيام المتبقية", days(end))]
        advice.prepared = [taskAction({ id: "decide_plan", now: ctx.now, label: { en: "A task to decide on the plan before it ends", ar: "مهمة للقرار بشأن الباقة قبل انتهائها" }, preview: { en: "A task is added to your work list, due before the end date.", ar: "ستُضاف مهمة إلى قائمة عملك قبل تاريخ الانتهاء." }, title: trial ? "Choose a plan before the trial ends" : "Decide whether to keep the subscription", detail: `The subscription period ends on ${String(end).slice(0, 10)}. Choose a plan in the subscription screen.`, priority: "high", dueInDays: Math.max(1, days(end) - 1), target: { screen: "subscription" } })]
        breaches.push({ subject_key: "continuity:period_end", subject_type: "subscription", subject_id: trial ? "trial" : "period", severity: "warning", data: { label: trial ? "Trial ending" : "Subscription ending", advice, ends_at: end } })
      }
    } else decision.subscription = { available: false }
    const v: any = await ctx.tryCall("business.verification.status", {})
    if (v.ok && v.data) {
      const x = v.data, exp = x.licence_expires_at
      decision.verification = { status: x.status }
      const expired = x.status === "expired" || (exp && new Date(exp).getTime() <= ctx.now.getTime())
      const soon = !expired && exp && new Date(exp).getTime() - ctx.now.getTime() <= warn * 4
      if (expired || soon) {
        const advice: Advice = {
          what: expired ? { en: "Your business verification has expired.", ar: "انتهى توثيق نشاطك التجاري." } : fill({ en: "Your commercial licence expires in {d} days.", ar: "تنتهي رخصتك التجارية خلال {d} يومًا." }, { d: days(exp) }),
          why: { en: "An unverified business cannot take new sales.", ar: "لا يستطيع النشاط غير الموثّق استقبال مبيعات جديدة." },
          recommend: { en: "Renew the licence and upload the new document.", ar: "جدّد الرخصة وارفع المستند الجديد." },
          specialist: "manager", action: { en: "Open business verification.", ar: "افتح توثيق النشاط." }, target: { screen: "business.verification" },
        }
        advice.supporting = exp ? [fact("Licence expires", "تنتهي الرخصة", String(exp).slice(0, 10))] : []
        advice.prepared = [taskAction({ id: "renew_licence", now: ctx.now, label: { en: "A task to renew the licence and upload it", ar: "مهمة لتجديد الرخصة ورفعها" }, preview: { en: "A task is added to your work list, due in a week.", ar: "ستُضاف مهمة إلى قائمة عملك تستحق خلال أسبوع." }, title: "Renew the business licence and upload it", detail: "Business verification is expired or about to expire. Renew the licence and upload the new document.", priority: expired ? "urgent" : "high", dueInDays: expired ? 1 : 7, target: { screen: "business.verification" } })]
        breaches.push({ subject_key: "continuity:verification", subject_type: "verification", subject_id: expired ? "expired" : "expiring", severity: expired ? "critical" : "warning", data: { label: "Verification", advice, licence_expires_at: exp ?? null } })
      }
    } else decision.verification = { available: false }
    return { breaches, decision }
  },
  notice(_ctx, kind, eps) {
    if (kind !== "opened") return null
    const critical = eps.some((e: any) => e.severity === "critical")
    return adviceNotice({ one: { en: "Keep your business running", ar: "حافظ على استمرار نشاطك" }, many: (n) => ({ en: `${n} things could interrupt your business`, ar: `${n} أمور قد تعطّل نشاطك` }) }, eps, critical ? "critical" : "warning")
  },
})
