import { registrationIdOf } from "../tax-history"

/**
 * `tax.registration_upserted` and the tax point rules of the shared VAT contract (sedra-internal-contracts issue 39; ERP side:
 * sedra-erp docs/core-contracts/erp-tax-registration.md). Pure: nothing here sends, stores or decides tax.
 *
 *  - ERP's dated tri-state registry is the one posting decision. The event `date` of a VAT-bearing event IS the tax point.
 *  - A registration period has its own id (`registration_id`); `version` counts the changes of that period. A missing record is a
 *    hold at ERP (503 tax_registration_unknown / tax_registration_required), never "not registered": Core states an unregistered
 *    period explicitly with a `not_registered` record.
 *  - Tax point basis: until compliance validation confirms the applicable circumstances only `invoice` and `supply` may be used.
 *    `advance_payment` is reserved: it is refused here and nothing may send it. No advance-payment VAT treatment exists.
 *
 * Emission from the registration record is NOT wired (it stays off with ERP_ACCEPTS_DATED_REGISTRATION): this file is the contract
 * and the builder, activated only together with ERP's deployment and the owner's approval.
 */
export const TAX_POINT_BASES_ENABLED = ["invoice", "supply"] as const
export const TAX_POINT_BASES_RESERVED = ["advance_payment"] as const
export type TaxPointBasis = (typeof TAX_POINT_BASES_ENABLED)[number]
export const isUsableTaxPointBasis = (v: unknown): v is TaxPointBasis => (TAX_POINT_BASES_ENABLED as readonly string[]).includes(String(v))

/** The first violated rule of a tax point basis, or null. Absent is allowed (the field is optional until persisted on the order). */
export function taxPointBasisViolation(v: unknown): string | null {
  if (v === undefined || v === null) return null
  if ((TAX_POINT_BASES_RESERVED as readonly string[]).includes(String(v))) return "tax_point_basis: advance_payment is reserved, not supported"
  return isUsableTaxPointBasis(v) ? null : "tax_point_basis: invoice or supply expected"
}

export const registrationEventId = (registrationId: string, version: number) => `${registrationId}:v${version}`
const REG_ID_RE = /^[A-Za-z0-9_.:@-]{1,64}$/
const ISO = /^\d{4}-\d{2}-\d{2}$/
const dateOk = (v: unknown) => typeof v === "string" && ISO.test(v) && !Number.isNaN(Date.parse(v)) && +v.slice(0, 4) >= 2000 && +v.slice(0, 4) <= 2100

export type RegistrationEvent = {
  type: "tax.registration_upserted"; event_id: string; registration_id: string; version: number; jurisdiction: string
  registration_number: string | null; effective_from: string; effective_to: string | null; status: "registered" | "not_registered"
  certificate_ref?: { doc_id: string; sha256: string }
}
export const REGISTRATION_EVENT_FIELDS = ["type", "event_id", "registration_id", "version", "jurisdiction", "registration_number", "effective_from", "effective_to", "status", "certificate_ref"]

/** Core's mirror of ERP's shape checks (the number format and overlap rules stay ERP's). */
export function registrationContractViolation(ev: any): string | null {
  if (typeof ev.registration_id !== "string" || !REG_ID_RE.test(ev.registration_id)) return "registration_id: invalid"
  if (!Number.isInteger(ev.version) || ev.version < 1) return "version: positive integer expected"
  if (!/^[A-Z]{2}$/.test(String(ev.jurisdiction ?? ""))) return "jurisdiction: ISO code expected"
  if (ev.status !== "registered" && ev.status !== "not_registered") return "status: registered or not_registered"
  if (!dateOk(ev.effective_from)) return "effective_from: ISO date expected"
  if (ev.effective_to !== null && ev.effective_to !== undefined && (!dateOk(ev.effective_to) || ev.effective_to < ev.effective_from)) return "effective_to: ISO date not before effective_from, or null"
  if (ev.status === "registered" && !/^\d{8,20}$/.test(String(ev.registration_number ?? ""))) return "registration_number: required when registered"
  if (ev.status === "not_registered" && ev.registration_number !== null && ev.registration_number !== undefined) return "registration_number: null when not_registered"
  if (ev.event_id !== registrationEventId(ev.registration_id, ev.version)) return "event_id: must be <registration_id>:v<version>"
  const c = ev.certificate_ref
  if (c !== undefined && (!c || typeof c !== "object" || Object.keys(c).some((k) => k !== "doc_id" && k !== "sha256") || typeof c.doc_id !== "string" || !/^[a-f0-9]{64}$/.test(String(c.sha256)))) return "certificate_ref: {doc_id, sha256} expected"
  return null
}

type HistoryLike = { jurisdiction: string; registered: boolean; number: string | null; effective_from: string | null; effective_to: string | null }
export type RegistrationBuild = { ok: true; event: RegistrationEvent } | { ok: false; reason: string }

/**
 * Splits a business's history (oldest first) into registration periods. A new period starts when the previous entry had ended
 * (effective_to) and the next one starts after it; every other entry is a correction (higher version) of the current period.
 * Period ids are `<registration id>-p<n>`, deterministic from the tenant and jurisdiction, never random.
 */
export function registrationEventsOf(tenantId: string, history: HistoryLike[]): RegistrationBuild[] {
  const out: RegistrationBuild[] = []
  let period = 0, version = 0
  let prev: HistoryLike | null = null
  for (const e of history) {
    if (!prev || (prev.effective_to && e.effective_from && e.effective_from > prev.effective_to)) { period += 1; version = 0 }
    version += 1
    prev = e
    if (!e.effective_from) { out.push({ ok: false, reason: "registration_start_missing" }); continue }
    const registration_id = `${registrationIdOf(tenantId, e.jurisdiction)}-p${period}`
    const ev: RegistrationEvent = {
      type: "tax.registration_upserted", event_id: registrationEventId(registration_id, version), registration_id, version, jurisdiction: e.jurisdiction.toUpperCase(),
      registration_number: e.registered ? e.number : null, effective_from: e.effective_from, effective_to: e.effective_to ?? null, status: e.registered ? "registered" : "not_registered",
    }
    const bad = registrationContractViolation(ev)
    out.push(bad ? { ok: false, reason: bad.split(":")[0] + "_invalid" } : { ok: true, event: ev })
  }
  return out
}
