import { defineSkill } from "../engine"
import { adviceNotice, type Advice, taskAction, fact } from "../advice"
import { fill } from "../text"
import type { Breach } from "../types"
import type { SpecialistKey } from "../../specialist-identity"

/**
 * Khalid (manager): manager.setup_readiness plus accounting readiness. Guides the owner through the steps still open
 * before the business can trade (business.setup.status, derived from the real configuration) and tells them once if
 * the accounting books have been waiting for details or have failed to set up for days (accounting.setup_status).
 * New businesses are given time first (default 2 days); each open step is raised once, with a firmer reminder after a
 * week. The accounting "details needed" notice the merchant already receives is never repeated: this only follows up
 * when it has stayed unresolved. Reads only.
 */
const HELPER: Record<string, SpecialistKey> = { products_configured: "inventory", services_configured: "sales", delivery_locations: "sales", booking_locations: "sales", payment_methods: "finance", website_customized: "marketing", website_published: "marketing", business_verification: "manager" }

export default defineSkill({
  key: "manager.setup_readiness",
  version: "1.0.0",
  specialist: "manager",
  kind: "monitor",
  title: { en: "Setup and accounting readiness", ar: "جاهزية الإعداد والمحاسبة" },
  description: {
    en: "Reminds you once about the steps still needed before your business can take orders, and about accounting details that have been waiting for days. Gives new businesses time first.",
    ar: "يذكّرك مرة واحدة بالخطوات المتبقية قبل أن يتمكن نشاطك من استقبال الطلبات، وبتفاصيل المحاسبة المنتظرة منذ أيام. يمهل الأنشطة الجديدة وقتًا أولًا.",
  },
  triggers_text: { en: "Every 6 hours.", ar: "كل 6 ساعات." },
  covers: ["manager.setup_readiness@1"],
  params: {
    grace_days: { type: "integer", min: 1, max: 14, default: 2, label: { en: "Give a new business", ar: "إمهال النشاط الجديد (أيام)" }, help: { en: "Days before open steps are raised.", ar: "عدد الأيام قبل التنبيه بالخطوات المفتوحة." } },
  },
  capabilities: ["business.setup.status", "accounting.setup_status"],
  events: [],
  schedule: { every_minutes: 360 },
  notify: "owners",
  async evaluate(ctx) {
    const grace = Number(ctx.params.grace_days) * 864e5
    const age = ctx.tenant.created_at ? ctx.now.getTime() - new Date(ctx.tenant.created_at).getTime() : null
    if (age === null || age < grace) return { breaches: [], decision: { judged: false, reason: age === null ? "unknown_age" : "new_business_grace" } }
    const openedAt = await ctx.openedAt()
    const week = (k: string) => [{ level: 1, at: new Date((openedAt.get(k) ?? ctx.now).getTime() + 7 * 864e5), to: "owners" as const }]
    const breaches: Breach[] = []
    const r: any = await ctx.call("business.setup.status", {})
    for (const i of r?.items ?? []) {
      if (!i.required || i.state === "done" || i.state === "not_applicable" || i.key === "ready_to_transact" || i.state === "blocked") continue
      const advice: Advice = {
        what: fill({ en: "Setup step still open: {t}.", ar: "خطوة إعداد ما زالت مفتوحة: {t}." }, { t: i.title }),
        why: { en: "Your business cannot take orders confidently until the required steps are done.", ar: "لا يستطيع نشاطك استقبال الطلبات بثقة قبل إتمام الخطوات المطلوبة." },
        recommend: { en: "Finish this step next; it is the quickest way to your first sale.", ar: "أكمل هذه الخطوة تاليًا؛ إنها أسرع طريق إلى أول عملية بيع." },
        specialist: HELPER[i.key] ?? "manager", action: { en: "Open the setup checklist.", ar: "افتح قائمة الإعداد." }, target: i.target ?? { screen: "business.setup" },
      }
      advice.prepared = [taskAction({ id: "setup_task", now: ctx.now, label: { en: "A task to finish this step", ar: "مهمة لإنهاء هذه الخطوة" }, preview: { en: "A task is added to your work list, due in three days.", ar: "ستُضاف مهمة إلى قائمة عملك تستحق خلال ثلاثة أيام." }, title: `Finish setup: ${i.title?.en ?? i.key}`, detail: "A required setup step is still open. Finish it to be ready for your first sale.", priority: "normal", dueInDays: 3, target: i.target ?? { screen: "business.setup" } })]
      breaches.push({ subject_key: `setup:${i.key}`, subject_type: "setup_step", subject_id: i.key, severity: "info", data: { label: i.title?.en ?? i.key, advice }, escalations: week(`setup:${i.key}`) })
    }
    const a: any = await ctx.tryCall("accounting.setup_status", {})
    const st = a.ok ? a.data : null
    let accounting: string = "unavailable"
    if (st && st.eligible) {
      accounting = st.state
      const since = st.requested_at ? ctx.now.getTime() - new Date(st.requested_at).getTime() : 0
      if ((st.state === "waiting_for_details" || st.state === "failed") && since >= grace) {
        const failed = st.state === "failed"
        const advice: Advice = {
          what: failed ? { en: "Your accounting books could not be set up.", ar: "تعذّر إعداد دفاترك المحاسبية." } : fill({ en: "Your accounting books are waiting for details: {m}.", ar: "دفاترك المحاسبية بانتظار تفاصيل: {m}." }, { m: { en: (st.missing ?? []).map((x: any) => x.label?.en).filter(Boolean).join(", ") || "business details", ar: (st.missing ?? []).map((x: any) => x.label?.ar).filter(Boolean).join("، ") || "بيانات النشاط" } }),
          why: { en: "Until they are set up your sales are not recorded in the books and VAT reports stay empty.", ar: "إلى أن تُعدّ لا تُسجَّل مبيعاتك في الدفاتر وتبقى تقارير الضريبة فارغة." },
          recommend: failed ? { en: "Contact Sedra support; setup needs a check on our side.", ar: "تواصل مع دعم سيدرا؛ يحتاج الإعداد فحصًا من جانبنا." } : { en: "Add the missing business details.", ar: "أضف بيانات النشاط الناقصة." },
          specialist: "finance", action: failed ? { en: "Open accounting status.", ar: "افتح حالة المحاسبة." } : { en: "Open business details and complete them.", ar: "افتح بيانات النشاط وأكملها." }, target: { screen: failed ? "accounting.status" : "business.profile" },
        }
        advice.prepared = [taskAction({ id: "accounting_setup_task", now: ctx.now, label: { en: "A task to complete the accounting setup", ar: "مهمة لإكمال إعداد المحاسبة" }, preview: { en: "A task is added to your work list, due in three days.", ar: "ستُضاف مهمة إلى قائمة عملك تستحق خلال ثلاثة أيام." }, title: failed ? "Follow up the failed accounting setup" : "Provide your accounting details", detail: failed ? "The accounting books could not be set up. Contact Sedra support." : "Accounting needs details from you before the books can be set up.", priority: "normal", dueInDays: 3, target: { screen: "accounting.status" } })]
        breaches.push({ subject_key: "setup:accounting", subject_type: "accounting_setup", subject_id: st.state, severity: failed ? "warning" : "info", data: { label: "Accounting setup", advice, state: st.state }, escalations: week("setup:accounting") })
      }
    }
    return { breaches, decision: { judged: true, open_steps: breaches.length, accounting } }
  },
  notice(_ctx, kind, eps) {
    if (kind === "escalated") return { severity: "info", title: { en: "Setup steps are still open", ar: "ما زالت خطوات الإعداد مفتوحة" }, body: { en: `A week later these are still open: ${eps.map((e: any) => e.data?.label).join(", ")}. Finishing them is the fastest way to your first sale.`, ar: `بعد أسبوع ما زالت مفتوحة: ${eps.map((e: any) => e.data?.label).join("، ")}. إتمامها أسرع طريق إلى أول عملية بيع.` }, requires_action: true }
    if (kind !== "opened") return null
    return adviceNotice({ one: { en: "A setup step is waiting for you", ar: "خطوة إعداد بانتظارك" }, many: (n) => ({ en: `${n} setup steps are waiting for you`, ar: `${n} خطوات إعداد بانتظارك` }) }, eps, "info")
  },
})
