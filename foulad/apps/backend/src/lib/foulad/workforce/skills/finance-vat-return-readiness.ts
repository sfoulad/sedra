import { defineSkill } from "../engine"
import { fact } from "../advice"
import { buildVatPreview, previousQuarter } from "../finance-vat"
import { acct, addDays, approvalAction, erpReport, money, zadvice, zbreach, znotice, ztask } from "../finance-kit"
import type { Breach } from "../types"

/**
 * Zain: VAT return readiness. Prepares a preview of the VAT return for the last complete quarter from the ledger, says what is
 * missing and what disagrees, and lays out three SEPARATE steps: preparing (this skill), filing on the NBR portal (a person; Sedra
 * does not file) and closing the ledger period (a separate approval that needs the person's own filing reference). Closing a period
 * is never presented as filing. Silent without a ledger. Contract: foulad/docs/contracts/workforce-finance-controller.md.
 */
export default defineSkill({
  key: "finance.vat_return_readiness",
  version: "1.0.0",
  specialist: "finance",
  kind: "monitor",
  title: { en: "VAT return preview", ar: "معاينة إقرار ضريبة القيمة المضافة" },
  description: {
    en: "Prepares a preview of your VAT return for the last quarter from your accounting books, tells you what is missing or does not agree, and lists the steps: you file on the NBR portal, then record the filing reference to close the period in your books. Sedra never files for you.",
    ar: "يجهّز معاينة لإقرار ضريبة القيمة المضافة للربع الأخير من دفاترك المحاسبية، ويبيّن ما ينقص أو لا يتطابق، ويعرض الخطوات: تقدّم الإقرار عبر بوابة الهيئة ثم تسجّل مرجع التقديم لإغلاق الفترة في دفاترك. سيدرا لا تقدّم الإقرار نيابةً عنك.",
  },
  triggers_text: { en: "Twice a day, once a quarter has ended.", ar: "مرتين يوميًا بعد انتهاء الربع." },
  covers: ["finance.vat_return_readiness@1"],
  params: {
    remind_after_days: { type: "integer", min: 0, max: 30, default: 0, label: { en: "Start preparing after quarter end (days)", ar: "ابدأ التجهيز بعد نهاية الربع (أيام)" }, help: { en: "How many days after the quarter ends before the preview is prepared.", ar: "عدد الأيام بعد نهاية الربع قبل تجهيز المعاينة." } },
  },
  capabilities: ["finance.erp_report", "accounting.sync_status", "checkout.settings.get", "memory.assignments.save"],
  events: [],
  schedule: { every_minutes: 720 },
  notify: "managers_and_owners",
  async evaluate(ctx) {
    const today = ctx.now.toISOString().slice(0, 10)
    const q = previousQuarter(today)
    if (today < addDays(q.end, 1 + Number(ctx.params.remind_after_days))) return { breaches: [], decision: { waiting_for_period_end: true } }
    const vat = await erpReport(ctx, "vat", { from: q.start, to: q.end })
    if (!vat) return { breaches: [], decision: { ledger_available: false } }
    const ret = await erpReport(ctx, "vat_return", { from: q.start, to: q.end })
    const st: any = await ctx.tryCall("checkout.settings.get", {})
    const sync: any = await ctx.tryCall("accounting.sync_status", {})
    const reg = st.ok ? st.data?.vat ?? {} : {}
    const preview = buildVatPreview({
      period_start: q.start, period_end: q.end, vat: vat.data, currency: vat.currency, vat_return: ret ? ret.data : null,
      registered: reg.registered === true, vat_number: typeof reg.number === "string" && reg.number ? reg.number : null,
      sync: sync.ok ? sync.data?.outbox ?? null : null, closed_period: null,
    })
    const t = preview.totals
    if (!t || (t.output_vat === 0 && t.input_vat === 0 && !(reg.registered === true))) return { breaches: [], decision: { nothing_to_file: true, period: q } }
    const cur = vat.currency
    const attention = preview.status === "needs_attention"
    const issues = [...preview.missing, ...preview.discrepancies]
    const advice = zadvice({
      what: { en: `Your VAT return for ${q.start} to ${q.end} is ${attention ? "not ready yet" : "ready to review"}: ${t.position === "payable" ? `${money(t.net_payable, cur)} payable` : t.position === "refundable" ? `${money(-t.net_payable, cur)} refundable` : "nil"}.`, ar: `إقرار ضريبة القيمة المضافة من ${q.start} إلى ${q.end} ${attention ? "ليس جاهزًا بعد" : "جاهز للمراجعة"}: ${t.position === "payable" ? `${money(t.net_payable, cur)} مستحق الدفع` : t.position === "refundable" ? `${money(-t.net_payable, cur)} مستحق الاسترداد` : "صفر"}.` },
      why: attention
        ? { en: `Open points: ${issues.map((x) => x.label.en).join("; ")}.`, ar: `نقاط مفتوحة: ${issues.map((x) => x.label.ar).join("؛ ")}.` }
        : { en: "The figures come from your accounting books and nothing disagrees. This is a preview, not a filed return.", ar: "الأرقام من دفاترك المحاسبية ولا يوجد ما يتعارض. هذه معاينة وليست إقرارًا مقدَّمًا." },
      recommend: { en: "Review the preview, file the return yourself on the NBR portal, then record the filing reference to close the period in your books. Closing the period does not file the return.", ar: "راجع المعاينة وقدّم الإقرار بنفسك عبر بوابة الهيئة، ثم سجّل مرجع التقديم لإغلاق الفترة في دفاترك. إغلاق الفترة لا يقدّم الإقرار." },
      action: { en: "Open the VAT report.", ar: "افتح تقرير الضريبة." }, target: { screen: "finance.reports" },
      supporting: [acct("Output VAT", "ضريبة المخرجات", money(t.output_vat, cur)), acct("Input VAT", "ضريبة المدخلات", money(t.input_vat, cur)), acct("Net VAT", "صافي الضريبة", money(t.net_payable, cur)), fact("Period", "الفترة", `${q.start} - ${q.end}`)],
      prepared: [
        ztask(ctx, { id: "file_vat_return", label: { en: "Add a task to file the return on the NBR portal", ar: "أضف مهمة لتقديم الإقرار عبر بوابة الهيئة" }, title: `File the VAT return for ${q.start} to ${q.end}`, detail: `Review the preview, then file on the NBR portal yourself. Net VAT ${money(t.net_payable, cur)}. Afterwards record the filing reference in Sedra to close the period.`, priority: attention ? "high" : "normal", dueInDays: 7, target: { screen: "finance.reports" } }),
        approvalAction({ id: "close_vat_period", label: { en: "Record the filing and close the period (after you have filed)", ar: "سجّل التقديم وأغلق الفترة (بعد أن تقدّم الإقرار)" }, preview: { en: `Only after you have filed on the NBR portal: type the filing reference, then approve. This closes ${q.start} to ${q.end} in your books so no new entries post into it. It does not file or change the return.`, ar: `فقط بعد أن تقدّم الإقرار عبر بوابة الهيئة: اكتب مرجع التقديم ثم وافق. هذا يغلق الفترة ${q.start} إلى ${q.end} في دفاترك فلا تُرحَّل قيود جديدة إليها. لا يقدّم الإقرار ولا يغيّره.` }, capability: "finance.vat.close_period", input: { period_start: q.start, period_end: q.end, return_reference: "" }, target: { screen: "finance.reports" } }),
      ],
    })
    const b: Breach = zbreach(`vat_return:${q.start}:${q.end}`, "vat_period", `${q.start}:${q.end}`, attention ? "warning" : "info", `VAT ${q.start}`, advice, { vat_return_preview: preview })
    return { breaches: [b], decision: { period: q, status: preview.status, issues: issues.map((x) => x.code) } }
  },
  notice: znotice({ en: "Your VAT return preview is ready", ar: "معاينة إقرار الضريبة جاهزة" }, (n) => ({ en: `${n} VAT returns need your review`, ar: `${n} إقرارات ضريبة تحتاج مراجعتك` })),
})
