import { adviceNotice, fact, taskAction, type Advice, type Fact, type PreparedAction } from "./advice"
import type { Breach, L10n, Severity } from "./types"

/**
 * Shared helpers for Zain (finance): the proactive financial controller. Zain owns the detailed analysis and the controls
 * (VAT, payables, bank, integrity, forecast, ratios); Khalid receives management-level insight and Sara the commercial side.
 * Every figure comes from the ledger through finance.erp_report or from Core's own finance records, never from an estimate
 * of Zain's. A figure is labelled `accounting` (an authoritative ledger figure), `projection` (computed forward from
 * stated assumptions) or `commerce_estimate`. A report that cannot be read is "not available", never zero.
 * Docs: foulad/docs/contracts/workforce-finance-controller.md.
 */
export const num = (v: unknown) => (v === null || v === undefined || v === "" ? NaN : Number(v))
export const r3 = (n: number) => Math.round(n * 1000) / 1000
export const money = (v: unknown, cur: string) => (Number.isFinite(num(v)) ? `${num(v).toFixed(3)} ${cur}`.trim() : "-")
export const ymd = (d: Date) => d.toISOString().slice(0, 10)
export const addDays = (d: Date | string, n: number) => ymd(new Date(new Date(typeof d === "string" ? `${d.slice(0, 10)}T00:00:00Z` : d).getTime() + n * 864e5))
export const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b.slice(0, 10)}T00:00:00Z`) - Date.parse(`${a.slice(0, 10)}T00:00:00Z`)) / 864e5)
export const monthOf = (d: Date) => d.toISOString().slice(0, 7)

/** A ledger report as the ledger answered it, or null when it is not available (no ledger, plan, not yet supported by ERP, error). */
export type Rep = { data: any; currency: string }
export async function erpReport(ctx: any, report: string, extra: Record<string, unknown> = {}): Promise<Rep | null> {
  const r: any = await ctx.tryCall("finance.erp_report", { report, ...extra })
  if (!(r.ok && r.data?.available === true)) return null
  return { data: r.data?.data ?? {}, currency: String(r.data?.currency ?? ctx.tenant.currency ?? "").toUpperCase() }
}

export const acct = (en: string, ar: string, v: string | number) => fact(en, ar, v, "accounting")
export const proj = (en: string, ar: string, v: string | number) => fact(en, ar, v, "projection")
export type { Fact }

/** A task for the owner's or manager's own list. Always safe: no money, no external action. */
export function ztask(ctx: any, o: { id: string; label: L10n; title: string; detail: string; priority?: "low" | "normal" | "high" | "urgent"; dueInDays?: number; target?: { screen: string; id?: string }; preview?: L10n }): PreparedAction {
  return taskAction({
    id: o.id, now: ctx.now, label: o.label, title: o.title, detail: o.detail, priority: o.priority ?? "normal", dueInDays: o.dueInDays ?? 3, target: o.target ?? { screen: "finance.reports" },
    preview: o.preview ?? { en: `A task is added to your work list, due in ${o.dueInDays ?? 3} days.`, ar: `ستُضاف مهمة إلى قائمة عملك تستحق خلال ${o.dueInDays ?? 3} أيام.` },
  })
}

/** An action that needs the person's approval (a sensitive or human-approval capability): the usual approval request follows. */
export function approvalAction(o: { id: string; label: L10n; preview: L10n; capability: string; input: Record<string, unknown>; target?: { screen: string; id?: string } }): PreparedAction {
  return { id: o.id, label: o.label, preview: o.preview, capability: o.capability, input: o.input, requires_approval: true, target: o.target }
}

/** Plain two-language "not available" fact text for a report the ledger cannot give yet. */
export const notAvailable: L10n = { en: "Not available from your books yet", ar: "غير متاح من دفاترك بعد" }

/** Advice from Zain (finance). */
export const zadvice = (a: Omit<Advice, "specialist">): Advice => ({ ...a, specialist: "finance" })

/** One finding of a Zain monitor. The subject key is prefixed `finance.` so it never collides with Khalid's or Sara's keys. */
export function zbreach(key: string, type: string, id: string, severity: Severity, label: string, advice: Advice, extra: Record<string, unknown> = {}): Breach {
  return { subject_key: `finance.${key}`.slice(0, 200), subject_type: type, subject_id: id.slice(0, 120), severity, data: { label, advice, ...extra } }
}

/** The usual notice: tell people when episodes open; resolving is silent. */
export const znotice = (one: L10n, many: (n: number) => L10n, severity: Severity = "warning") =>
  (_ctx: any, kind: "opened" | "escalated" | "resolved", eps: any[]) => (kind === "opened" ? adviceNotice({ one, many }, eps, severity) : null)

/** Reads the amount of a ledger row as a number (NaN when absent). */
export const amt = (v: unknown) => num(v)
