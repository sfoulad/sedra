import { defineSkill } from "../engine"
import { fact } from "../advice"
import { isApproximate, momentOf } from "../marketing-moments"
import { mkadvice, mkbreach, mknotice } from "../marketing-kit"
import type { Breach } from "../types"

/**
 * Noor: a draft discount code for a seasonal moment, ONLY where the merchant set a maximum discount in the calendar preferences (the
 * campaign proposal carries the offer; none set means no offer is ever proposed). The code is created as a DRAFT: it lowers no price until
 * the merchant activates it. The value is NOT the merchant's maximum: it is the smaller of that maximum and the `suggested_pct` parameter
 * (default 10), always at most 90, so the draft starts conservative and the maximum stays a ceiling. Sedra has no cost prices, so the margin is unknown and said so. Sara's discount impact reports the effect of
 * discounts already given; this prepares a new one.
 */
export default defineSkill({
  key: "marketing.seasonal_offer_draft",
  version: "1.0.0",
  specialist: "marketing",
  kind: "monitor",
  title: { en: "Seasonal offer draft", ar: "مسودة عرض موسمي" },
  description: {
    en: "Where you set a maximum discount, prepares a draft discount code for the coming seasonal moment. The code stays a draft until you activate it.",
    ar: "عندما تحدد حدًا أقصى للخصم، يجهّز رمز خصم مسودة للمناسبة الموسمية القادمة. يبقى الرمز مسودة حتى تفعّله.",
  },
  triggers_text: { en: "Once a day.", ar: "مرة كل يوم." },
  covers: ["marketing.seasonal_offer_draft@1"],
  params: {
    suggested_pct: { type: "integer", min: 1, max: 90, default: 10, label: { en: "Suggested discount (%)", ar: "الخصم المقترح (%)" }, help: { en: "The draft uses this value, or your maximum discount if that is lower.", ar: "تستخدم المسودة هذه النسبة، أو حدك الأقصى للخصم إن كان أقل." } },
    notice_days_before: { type: "integer", min: 3, max: 60, default: 14, label: { en: "Prepare this many days before", ar: "التجهيز قبل (أيام)" }, help: { en: "How early the offer draft is prepared.", ar: "كم يومًا قبل الموعد يُجهَّز العرض." } },
  },
  capabilities: ["campaigns.opportunities.list", "promotions.list"],
  events: [],
  schedule: { every_minutes: 1440 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const o: any = await ctx.tryCall("campaigns.opportunities.list", { status: ["open", "converted"] })
    if (!o.ok) return { breaches: [], decision: { available: false } }
    const pl: any = await ctx.tryCall("promotions.list", {})
    const codes: string[] = pl.ok && Array.isArray(pl.data) ? pl.data.map((p: any) => String(p.code ?? "")) : []
    const breaches: Breach[] = []
    for (const op of o.data?.opportunities ?? []) {
      const maxPct = Number(op.offer?.up_to_pct)
      const pct = Math.min(maxPct, Number(ctx.params.suggested_pct), 90)
      const days = Number(op.days_until)
      const m = momentOf(op.event?.key)
      if (!m || !(maxPct > 0 && maxPct <= 90 && pct > 0) || !Number.isFinite(days) || days < 0 || days > Number(ctx.params.notice_days_before)) continue
      const year = String(op.event?.starts_on ?? "").slice(0, 4)
      const code = `${String(op.event.key).toUpperCase().replace(/_/g, "-")}-${year}`.slice(0, 32)
      if (codes.some((c) => c.endsWith(`-${code}`) || c === code)) continue
      const name = { en: String(op.event?.name?.en ?? m.key), ar: String(op.event?.name?.ar ?? m.key) }
      const advice = mkadvice({
        what: { en: `A draft discount code of ${pct}% is ready to prepare for ${name.en}.`, ar: `رمز خصم مسودة بنسبة ${pct}% جاهز للتجهيز لمناسبة ${name.ar}.` },
        why: { en: `You allowed offers up to ${maxPct}%; the draft starts at ${pct}%. The margin is unknown because Sedra has no cost prices; check it before you activate the code.`, ar: `سمحت بعروض حتى ${maxPct}%؛ وتبدأ المسودة من ${pct}%. الهامش غير معروف لأن سيدرا لا تملك أسعار التكلفة؛ تحقق منه قبل تفعيل الرمز.` },
        recommend: { en: "Create the draft, then decide whether to activate it.", ar: "أنشئ المسودة ثم قرر هل تفعّلها." },
        action: { en: "Open promotions.", ar: "افتح العروض." }, target: { screen: "promotions.list" },
        supporting: [fact("Suggested discount", "الخصم المقترح", `${pct}%`), fact("Your maximum", "حدك الأقصى", `${maxPct}%`), fact("Code", "الرمز", code), fact("Margin", "الهامش", "unknown / غير معروف"), ...(isApproximate({ status: op.event?.status }) ? [fact("Date", "التاريخ", "approximate / تقريبي")] : [])],
        prepared: [{ id: "create_draft_promotion", label: { en: "Create the draft discount code", ar: "أنشئ رمز الخصم كمسودة" }, preview: { en: `Creates the code ${code} (${pct}% off the order) as a DRAFT. It lowers no price until you activate it.`, ar: `ينشئ الرمز ${code} (خصم ${pct}% على الطلب) كمسودة. لا يخفض أي سعر حتى تفعّله.` }, capability: "promotions.create", input: { code, type: "percentage", value: pct, activate: false }, requires_approval: false, target: { screen: "promotions.list" } }],
      })
      breaches.push(mkbreach(`seasonal_offer:${op.event.key}:${op.event.starts_on}`, "campaign_opportunity", String(op.id), "info", name.en, advice))
    }
    return { breaches, decision: { available: true, offers: breaches.length } }
  },
  notice: mknotice({ en: "A seasonal offer can be prepared", ar: "يمكن تجهيز عرض موسمي" }, (n) => ({ en: `${n} seasonal offers can be prepared`, ar: `يمكن تجهيز ${n} عروض موسمية` })),
})
