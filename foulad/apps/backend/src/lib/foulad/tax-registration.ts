import { registrationIdOf } from "./tax-history"
import { businessDateOf, decideVat } from "./tax-decision"
import { DEFAULT_JURISDICTION, TAX_JURISDICTIONS, jurisdictionInfo, rateOn, type JurisdictionInfo, type RateOn, type TaxJurisdictionT } from "./tax-jurisdictions"
import { vatRegistrationOf, vatStatusOn, vatWindowOf, type VatStatusOn } from "./vat"
import { FouladError } from "./errors"

/**
 * Business tax registration view and history (roadmap-tax.md TXR-11, TXR-12; gap assessment 5.1, 5.3).
 *
 * Source of truth is unchanged: `settings.vat` (lib/foulad/vat.ts). Checkout follows its `registered` flag only;
 * expenses follow `vatStatusOn` by the expense date. This file adds, without changing either:
 *  - an append-only history in `settings.vat_history` (one entry per recorded change: who, when, number, dates);
 *  - a derived `status`, the jurisdiction, and the rate and registration status on a requested date.
 * Nothing here changes a posting input. The history is written by setVatRegistration (vat.ts) in the same statement as
 * settings.vat, only when SEDRA_TAX_REGISTRATION_HISTORY is on (default off) and the record actually changed. The VAT
 * rate in the catalog (tax-jurisdictions.ts) is descriptive: pooled posting must never read it.
 *
 * ERP: the deployed ERP accepts `profile.updated` with `vat {registered, number, rate}` only and refuses unknown
 * fields (sedra-erp endpoint/sedra_erp/profile.py), so dated registrations are NOT sent. The read says so
 * (`erp_sync.state = "pending_erp_support"`) until ERP ships dated registration records; flip
 * ERP_ACCEPTS_DATED_REGISTRATION only together with the Core event change that sends them.
 */
export const ERP_ACCEPTS_DATED_REGISTRATION = false

export type RegistrationStatus = "not_registered" | "scheduled" | "registered" | "deregistered"

export type HistoryEntry = {
  /** `sedra_event_id` of a recorded entry; "current" for the synthesized one. */
  id: string
  registration_id: string
  /** 1, 2, ... per registration; null for the entry synthesized from the current record. */
  version: number | null
  /** `<registration_id>:v<version>`, deterministic; the key to use if the entry is ever sent to ERP. null when synthesized. */
  sedra_event_id: string | null
  jurisdiction: string
  registered: boolean
  number: string | null
  effective_from: string | null
  effective_to: string | null
  recorded_at: string
  recorded_by: string
  /** "history" for a recorded change; "current_record" for the entry synthesized from settings.vat when no history exists yet. */
  source: "history" | "current_record"
}

const settingsOf = (t: any) => {
  let s = t?.settings
  if (typeof s === "string") {
    try {
      s = JSON.parse(s)
    } catch {
      s = null
    }
  }
  return s && typeof s === "object" ? s : {}
}

/** The business-calendar date today (YYYY-MM-DD) in its accounting timezone; Bahrain when none is recorded or it is unknown. */
export const businessToday = (t: any, now: Date = new Date()): string => businessDateOf(t, now)

/** not_registered, scheduled, registered or deregistered on `today`: the decision checkout uses (tax-decision.ts), never the bare flag. */
export function registrationStatus(t: any, today: string): RegistrationStatus {
  const s = decideVat(t, today, { basis: "supply" }).status
  return s === "unknown" ? "not_registered" : s
}

export type TaxRegistrationView = {
  jurisdiction: string
  jurisdiction_info: JurisdictionInfo | null
  status: RegistrationStatus
  /** Today's standard rate from the jurisdiction catalog (null when the catalog has none for today). */
  standard_rate: RateOn | null
  /** Present when a date was requested: the registration status and the rate on that date. */
  as_of?: { date: string; /** The basis of `registered`/`status`/`reason` here: "expense" (a missing start date is unknown). `supply` is the same date on the sales basis (a missing start date is registered from the beginning, as checkout treats it). */ basis: "expense"; supply: { registered: boolean | null; status: string; reason: VatStatusOn["reason"] }; /** null = unknown (effective_from_unknown): never reported as unregistered. */ registered: boolean | null; status: "registered" | "not_registered" | "unknown"; reason: VatStatusOn["reason"]; standard_rate: RateOn | null }
  erp_sync: { state: "not_applicable" | "pending_erp_support" | "synced"; detail: string }
}

export function erpSyncOf(t: any): TaxRegistrationView["erp_sync"] {
  const w = vatWindowOf(t)
  const hasDates = !!(w.effective_from || w.effective_to)
  if (!hasDates) return { state: "not_applicable", detail: "No effective dates are recorded; the ERP profile carries the registration flag and number only." }
  if (ERP_ACCEPTS_DATED_REGISTRATION) return { state: "synced", detail: "Dated registration is sent with the ERP profile." }
  return { state: "pending_erp_support", detail: "Effective dates are stored in Core; the deployed ledger does not accept dated registrations yet. Nothing is sent." }
}

/** Additive fields for GET vat (and the tax.registration.get capability). `date` is a validated YYYY-MM-DD or undefined. */
export function taxRegistrationView(t: any, opts: { date?: string; now?: Date; catalog?: readonly TaxJurisdictionT[] } = {}): TaxRegistrationView {
  const catalog = opts.catalog ?? TAX_JURISDICTIONS
  const today = businessToday(t, opts.now)
  const view: TaxRegistrationView = {
    jurisdiction: DEFAULT_JURISDICTION,
    jurisdiction_info: jurisdictionInfo(DEFAULT_JURISDICTION, catalog),
    status: registrationStatus(t, today),
    standard_rate: rateOn(DEFAULT_JURISDICTION, today, "standard", catalog),
    erp_sync: erpSyncOf(t),
  }
  if (opts.date) {
    const s = vatStatusOn(t, opts.date)
    // Owner tax decision: an unknown registration start is never silently "not registered" (matches ERP's tri-state).
    const unknown = s.reason === "effective_from_unknown"
    const sup = decideVat(t, opts.date, { basis: "supply" })
    view.as_of = { date: opts.date, basis: "expense", supply: { registered: sup.registered, status: sup.status, reason: sup.reason }, registered: unknown ? null : s.registered, status: unknown ? "unknown" : s.registered ? "registered" : "not_registered", reason: s.reason, standard_rate: rateOn(DEFAULT_JURISDICTION, opts.date, "standard", catalog) }
  }
  return view
}

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/
/** Validates an optional `date` query value; throws invalid_input (reason invalid_date). */
export function parseDateParam(v: unknown): string | undefined {
  if (v === undefined || v === null || v === "") return undefined
  const s = String(v)
  const ok = DATE_ONLY.test(s) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s
  if (!ok) throw new FouladError("invalid_input", "date must be a calendar date (YYYY-MM-DD)", { field: "date", reason: "invalid_date" })
  return s
}

/** The recorded history, oldest first; when none was recorded yet, today's record as one entry (never invented dates). */
export function registrationHistoryOf(t: any): HistoryEntry[] {
  const h = settingsOf(t).vat_history
  if (Array.isArray(h) && h.length) return h.filter((e) => e && typeof e === "object").map((e) => ({ ...e, source: "history" as const }))
  const v = settingsOf(t).vat
  const reg = vatRegistrationOf(t)
  const w = vatWindowOf(t)
  if (!v || typeof v !== "object" || (!reg.registered && !reg.number && !w.effective_from && !w.effective_to)) return []
  return [{
    id: "current", registration_id: registrationIdOf(String(t?.id ?? ""), DEFAULT_JURISDICTION), version: null, sedra_event_id: null, jurisdiction: DEFAULT_JURISDICTION, registered: reg.registered, number: reg.number, effective_from: w.effective_from, effective_to: w.effective_to,
    recorded_at: typeof v.updated_at === "string" ? v.updated_at : "", recorded_by: typeof v.updated_by === "string" ? v.updated_by : "", source: "current_record",
  }]
}
