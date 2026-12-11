import { r3, num } from "./finance-kit"
import type { L10n } from "./types"

/**
 * The VAT return preview (Zain). Preparing the return, filing it with the authority and closing the ledger period are three
 * separate processes and this module only does the first one:
 *
 *   1. prepare   a preview built from the ledger's VAT report, with what is missing and what disagrees (this module);
 *   2. file      done by a person on the National Bureau for Revenue (NBR) portal. Core has no filing integration
 *                (`filing_supported: false`); a preview is never a filing and nothing here submits anything;
 *   3. close     recording that the return was filed and closing the ledger period (finance.vat.close_period, approval, with
 *                the filing reference typed by the person). Closing only stops new postings dated inside the period; it does not
 *                submit the return.
 *
 * Line numbers and box layout of the NBR form are never invented here: they come from ERP's `vat_return` report once ERP provides
 * it, passed through untouched. Until then the preview carries the ledger totals and lists the line breakdown under `missing`.
 */
export type VatPreviewInput = {
  period_start: string
  period_end: string
  /** The ledger's vat report data, or null when the ledger cannot give it. */
  vat: { output?: any[]; input?: any[]; total_output?: unknown; total_input?: unknown; net_payable?: unknown } | null
  currency: string
  /** ERP's NBR line breakdown when ERP provides it (report `vat_return`); passed through as is. */
  vat_return: { lines?: any[]; unclassified?: any[]; reconciliation?: any } | null
  registered: boolean
  vat_number: string | null
  /** Outbox state: facts that have not reached the books yet. */
  sync: { pending?: number; dead_letter?: number; held_closed_period?: number; reconciliation_required?: number } | null
  /** A period of the ledger that overlaps this one is already closed. */
  closed_period: { period_start: string; period_end: string; return_reference?: string | null } | null
}

export type VatIssue = { code: string; label: L10n; detail?: string }
export type VatPreview = {
  kind: "vat_return_preview"
  form: "Bahrain NBR VAT return"
  period: { start: string; end: string }
  status: "not_available" | "needs_attention" | "ready" | "already_closed"
  currency: string
  /** Authoritative ledger figures. */
  totals: { output_vat: number; input_vat: number; net_payable: number; position: "payable" | "refundable" | "nil" } | null
  /** ERP's own NBR lines when it provides them: never numbered or computed by Core. */
  lines: any[] | null
  missing: VatIssue[]
  discrepancies: VatIssue[]
  steps: { key: "prepare" | "file" | "close_period"; state: "done" | "ready" | "blocked" | "manual" | "closed"; note: L10n }[]
  filing_supported: false
  not_a_filing: true
  disclaimer: L10n
}

const issue = (code: string, en: string, ar: string, detail?: string): VatIssue => ({ code, label: { en, ar }, ...(detail ? { detail } : {}) })

export function buildVatPreview(i: VatPreviewInput): VatPreview {
  const base = { kind: "vat_return_preview" as const, form: "Bahrain NBR VAT return" as const, period: { start: i.period_start, end: i.period_end }, currency: i.currency, filing_supported: false as const, not_a_filing: true as const }
  const disclaimer: L10n = {
    en: "This is a preview from your accounting books. It is not a filed return: Sedra does not submit to the NBR. Closing the period in your books only stops new postings in that period; it does not file the return.",
    ar: "هذه معاينة من دفاترك المحاسبية وليست إقرارًا مُقدَّمًا: سيدرا لا تقدّم إلى الهيئة الوطنية للإيرادات. إغلاق الفترة في دفاترك يمنع القيود الجديدة فيها فقط ولا يقدّم الإقرار.",
  }
  if (i.closed_period) {
    return {
      ...base, status: "already_closed", totals: totalsOf(i.vat), lines: i.vat_return?.lines ?? null, missing: [], discrepancies: [], disclaimer,
      steps: [
        { key: "prepare", state: "done", note: { en: "The preview was prepared.", ar: "جُهّزت المعاينة." } },
        { key: "file", state: "done", note: { en: "The filing reference was recorded in your books.", ar: "سُجّل مرجع التقديم في دفاترك." } },
        { key: "close_period", state: "closed", note: { en: `The period is closed in your books${i.closed_period.return_reference ? ` (reference ${i.closed_period.return_reference})` : ""}.`, ar: `الفترة مغلقة في دفاترك${i.closed_period.return_reference ? ` (المرجع ${i.closed_period.return_reference})` : ""}.` } },
      ],
    }
  }
  if (!i.vat) {
    return {
      ...base, status: "not_available", totals: null, lines: null, disclaimer, discrepancies: [],
      missing: [issue("vat_report", "The VAT report is not available from your books yet", "تقرير ضريبة القيمة المضافة غير متاح من دفاترك بعد")],
      steps: [
        { key: "prepare", state: "blocked", note: { en: "Needs the accounting books.", ar: "يحتاج إلى الدفاتر المحاسبية." } },
        { key: "file", state: "manual", note: { en: "A person files on the NBR portal.", ar: "يقدّم شخص الإقرار عبر بوابة الهيئة." } },
        { key: "close_period", state: "blocked", note: { en: "After filing.", ar: "بعد التقديم." } },
      ],
    }
  }
  const totals = totalsOf(i.vat)!
  const missing: VatIssue[] = [], discrepancies: VatIssue[] = []
  if (i.registered && !i.vat_number) missing.push(issue("vat_number", "Your VAT registration number is not recorded", "رقم تسجيل ضريبة القيمة المضافة غير مسجّل"))
  if (!i.vat_return) missing.push(issue("nbr_line_breakdown", "The line-by-line breakdown of the NBR form is not available from your books yet", "التفصيل سطرًا سطرًا لنموذج الهيئة غير متاح من دفاترك بعد"))
  else {
    if ((i.vat_return.unclassified ?? []).length) discrepancies.push(issue("unclassified_vat", "Some VAT entries are not classified to a line of the return", "بعض قيود الضريبة غير مصنّفة على سطر من الإقرار", String((i.vat_return.unclassified ?? []).length)))
    if (i.vat_return.reconciliation && i.vat_return.reconciliation.ok === false) discrepancies.push(issue("lines_do_not_reconcile", "The return lines do not reconcile to the VAT report", "أسطر الإقرار لا تتطابق مع تقرير الضريبة"))
  }
  const net = r3(totals.output_vat - totals.input_vat)
  const reported = num(i.vat.net_payable)
  if (Number.isFinite(reported) && Math.abs(r3(reported) - net) > 0.001) discrepancies.push(issue("net_mismatch", "Net VAT does not equal output VAT minus input VAT", "صافي الضريبة لا يساوي ضريبة المخرجات ناقص المدخلات", `${r3(reported)} vs ${net}`))
  if (!i.registered && totals.output_vat > 0) discrepancies.push(issue("not_registered_with_output_vat", "VAT is recorded in your books but the business is not marked as VAT registered", "ضريبة مسجّلة في دفاترك بينما النشاط غير مسجّل كخاضع للضريبة"))
  const s = i.sync
  if (s && (s.pending ?? 0) > 0) discrepancies.push(issue("unsynced_pending", "Some sales or purchases have not reached your books yet", "بعض المبيعات أو المشتريات لم تصل إلى دفاترك بعد", String(s.pending)))
  if (s && (s.dead_letter ?? 0) > 0) discrepancies.push(issue("unsynced_failed", "Some sales or purchases failed to reach your books", "فشل وصول بعض المبيعات أو المشتريات إلى دفاترك", String(s.dead_letter)))
  if (s && (s.held_closed_period ?? 0) > 0) discrepancies.push(issue("held_in_closed_period", "Some entries are held because they fall in an already closed period", "بعض القيود معلّقة لأنها تقع في فترة مغلقة", String(s.held_closed_period)))
  if (s && (s.reconciliation_required ?? 0) > 0) discrepancies.push(issue("reconciliation_required", "Some documents disagree between Sedra and your books", "بعض المستندات غير متطابقة بين سيدرا ودفاترك", String(s.reconciliation_required)))
  const blocking = discrepancies.some((d) => ["unsynced_pending", "unsynced_failed", "reconciliation_required", "net_mismatch", "unclassified_vat", "lines_do_not_reconcile"].includes(d.code)) || missing.some((m) => m.code === "vat_number")
  const status: VatPreview["status"] = blocking || missing.length ? "needs_attention" : "ready"
  return {
    ...base, status, totals, lines: i.vat_return?.lines ?? null, missing, discrepancies, disclaimer,
    steps: [
      { key: "prepare", state: status === "ready" ? "done" : "ready", note: { en: status === "ready" ? "The preview is complete." : "Resolve what is missing or different first.", ar: status === "ready" ? "المعاينة مكتملة." : "عالج النواقص أو الفروقات أولًا." } },
      { key: "file", state: "manual", note: { en: "A person files on the NBR portal. Sedra does not file.", ar: "يقدّم شخص الإقرار عبر بوابة الهيئة. سيدرا لا تقدّم." } },
      { key: "close_period", state: "blocked", note: { en: "Only after the return is filed, with its filing reference, as a separate approved step.", ar: "فقط بعد تقديم الإقرار ومع مرجع التقديم، كخطوة منفصلة معتمدة." } },
    ],
  }
}

function totalsOf(v: VatPreviewInput["vat"]): VatPreview["totals"] {
  if (!v) return null
  const out = num(v.total_output), inn = num(v.total_input)
  if (!Number.isFinite(out) || !Number.isFinite(inn)) return null
  const net = r3(out - inn)
  return { output_vat: r3(out), input_vat: r3(inn), net_payable: net, position: net > 0 ? "payable" : net < 0 ? "refundable" : "nil" }
}

/** The previous complete calendar quarter (Bahrain VAT returns are quarterly for most businesses; a monthly filer reads the month instead). */
export function previousQuarter(today: string): { start: string; end: string } {
  const y = Number(today.slice(0, 4)), m = Number(today.slice(5, 7))
  const q = Math.floor((m - 1) / 3)
  const py = q === 0 ? y - 1 : y, pq = q === 0 ? 3 : q - 1
  const start = `${py}-${String(pq * 3 + 1).padStart(2, "0")}-01`
  const endM = pq * 3 + 3, endD = new Date(Date.UTC(py, endM, 0)).getUTCDate()
  return { start, end: `${py}-${String(endM).padStart(2, "0")}-${String(endD).padStart(2, "0")}` }
}
