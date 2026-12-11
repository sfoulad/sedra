import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { randomBytes } from "crypto"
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
 * Nothing here changes a posting input.
 *
 * ERP: the deployed ERP accepts `profile.updated` with `vat {registered, number, rate}` only and refuses unknown
 * fields (sedra-erp endpoint/sedra_erp/profile.py), so dated registrations are NOT sent. The read says so
 * (`erp_sync.state = "pending_erp_support"`) until ERP ships dated registration records; flip
 * ERP_ACCEPTS_DATED_REGISTRATION only together with the Core event change that sends them.
 */
export const ERP_ACCEPTS_DATED_REGISTRATION = false

export type RegistrationStatus = "not_registered" | "scheduled" | "registered" | "deregistered"

export type HistoryEntry = {
  id: string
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

/** The business-calendar date today (YYYY-MM-DD) in its timezone; UTC when the zone is unknown. */
export function businessToday(t: any, now: Date = new Date()): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: t?.timezone || "UTC", year: "numeric", month: "2-digit", day: "2-digit" }).format(now)
  } catch {
    return now.toISOString().slice(0, 10)
  }
}

/** not_registered, scheduled, registered or deregistered, as of `today`. `registered` (the flag) stays the checkout truth. */
export function registrationStatus(t: any, today: string): RegistrationStatus {
  const flagged = vatRegistrationOf(t).registered
  const w = vatWindowOf(t)
  if (flagged) return w.effective_from && today < w.effective_from ? "scheduled" : "registered"
  return w.effective_to ? "deregistered" : "not_registered"
}

export type TaxRegistrationView = {
  jurisdiction: string
  jurisdiction_info: JurisdictionInfo | null
  status: RegistrationStatus
  /** Today's standard rate from the jurisdiction catalog (null when the catalog has none for today). */
  standard_rate: RateOn | null
  /** Present when a date was requested: the registration status and the rate on that date. */
  as_of?: { date: string; registered: boolean; reason: VatStatusOn["reason"]; standard_rate: RateOn | null }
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
    view.as_of = { date: opts.date, registered: s.registered, reason: s.reason, standard_rate: rateOn(DEFAULT_JURISDICTION, opts.date, "standard", catalog) }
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
    id: "current", jurisdiction: DEFAULT_JURISDICTION, registered: reg.registered, number: reg.number, effective_from: w.effective_from, effective_to: w.effective_to,
    recorded_at: typeof v.updated_at === "string" ? v.updated_at : "", recorded_by: typeof v.updated_by === "string" ? v.updated_by : "", source: "current_record",
  }]
}

/**
 * Appends one history entry in a single statement (concurrent writers append, never overwrite). Called by the vat route
 * after setVatRegistration succeeded. Best effort: a failure is logged (code only) and the registration stays recorded;
 * the read then shows the current record as the one entry. The number is kept here (tenant-scoped, manager read) and
 * never in the audit log.
 */
export async function appendRegistrationHistory(c: any, tenantId: string, e: { jurisdiction: string; registered: boolean; number: string | null; effective_from: string | null; effective_to: string | null }, actorId: string): Promise<boolean> {
  const entry = { id: `txh_${randomBytes(8).toString("hex")}`, ...e, recorded_at: new Date().toISOString(), recorded_by: actorId }
  try {
    const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(
      `update foulad_tenant
          set settings = jsonb_set(case when jsonb_typeof(settings) = 'object' then settings else '{}'::jsonb end, '{vat_history}',
                coalesce(case when jsonb_typeof(settings->'vat_history') = 'array' then settings->'vat_history' end, '[]'::jsonb) || ?::jsonb, true)
        where id = ? and deleted_at is null
    returning id`,
      [JSON.stringify([entry]), tenantId]
    )
    return !!rows?.length
  } catch (err: any) {
    try {
      c.resolve(ContainerRegistrationKeys.LOGGER)?.error?.(`[sedra] tax_registration_history_failed: ${String(err?.code ?? err?.name ?? "Error")}`)
    } catch {}
    return false
  }
}
