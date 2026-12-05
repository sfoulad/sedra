import crypto from "node:crypto"
import { ERP_MODULE } from "../../../modules/erp"
import { ERP_BUSINESS_ID_RE } from "./client"

/**
 * Business mapping and provisioning state for the ERP ledger (ADR 0021).
 *
 * erpBusinessId(tenant id) = "sb" + the first 30 hex characters of sha256(tenant id): 32 characters, matches the
 * gateway's ^[a-z0-9]{4,40}$, stable for a tenant and unique in practice (120 bits). It is stored once in
 * foulad_erp_business (unique on tenant_id and on erp_business_id) and always read back from there, so a future change
 * of this derivation can never move an existing business.
 *
 * Core does NOT create the ERP site. It records the request (state "requested") lazily, before the business's first
 * financial event, and keeps the state the ERP side reports through setErpProvisioningState (the capability hook).
 */
export const ERP_PROVISIONING_STATES = ["none", "requested", "provisioning", "ready", "suspended", "failed"] as const
export type ErpProvisioningState = (typeof ERP_PROVISIONING_STATES)[number]
type StoredState = Exclude<ErpProvisioningState, "none">

export function erpBusinessId(tenantId: string): string {
  if (!tenantId) throw new Error("erpBusinessId needs a tenant id")
  const id = "sb" + crypto.createHash("sha256").update(tenantId, "utf8").digest("hex").slice(0, 30)
  if (!ERP_BUSINESS_ID_RE.test(id)) throw new Error("erpBusinessId produced an invalid id")
  return id
}

const svc = (c: any) => c.resolve(ERP_MODULE)

export async function erpBusinessOf(c: any, tenantId: string): Promise<any | null> {
  const [row] = await svc(c).listErpBusinesses({ tenant_id: tenantId }, { take: 1 })
  return row ?? null
}

/** Hooks called once when a business's ERP ledger is first requested (phase B wires the ERP provisioning trigger). */
type RequestedHook = (c: any, row: { tenant_id: string; erp_business_id: string }) => Promise<void> | void
const requestedHooks: RequestedHook[] = []
export function onErpProvisioningRequested(hook: RequestedHook) {
  requestedHooks.push(hook)
  return () => {
    const i = requestedHooks.indexOf(hook)
    if (i >= 0) requestedHooks.splice(i, 1)
  }
}

/**
 * Idempotent and resumable: returns the business's row, creating it in state "requested" when there is none. A
 * concurrent creator loses on the unique index and reads the winner's row. Hooks run only for the creating call and
 * never fail the caller (a failed hook is resumed by the next request through the stored state).
 */
export async function ensureErpBusiness(c: any, tenantId: string, opts: { booksStartAt?: Date | null } = {}): Promise<any> {
  const found = await erpBusinessOf(c, tenantId)
  if (found) return found
  const now = new Date()
  // The books start when the ledger is requested (or at the time of the fact that requested it): see pre-ledger rules in outbox.ts.
  const booksStartAt = opts.booksStartAt && opts.booksStartAt.getTime() <= now.getTime() ? opts.booksStartAt : now
  let row: any
  try {
    row = await svc(c).createErpBusinesses({ tenant_id: tenantId, erp_business_id: erpBusinessId(tenantId), state: "requested", requested_at: now, state_changed_at: now, books_start_at: booksStartAt })
  } catch (e) {
    const again = await erpBusinessOf(c, tenantId)
    if (again) return again
    throw e
  }
  for (const h of requestedHooks) {
    try {
      await h(c, { tenant_id: row.tenant_id, erp_business_id: row.erp_business_id })
    } catch {
      c.resolve?.("logger")?.warn?.(`[erp] provisioning hook failed for ${row.erp_business_id}`)
    }
  }
  return row
}

/**
 * ERP accepts Bahrain and BHD only (anything else is a 422 there). A business is a Bahrain business when its registration
 * country (settings.onboarding.country, written by self-service registration) is Bahrain; a business created without a
 * registration (the platform default) is Bahrain when its timezone is Asia/Bahrain. Its currency must be BHD.
 */
export function isBahrainBhdBusiness(tenant: any): boolean {
  let s = tenant?.settings
  if (typeof s === "string") {
    try { s = JSON.parse(s) } catch { s = null }
  }
  const country = typeof s?.onboarding?.country === "string" ? s.onboarding.country.toLowerCase() : null
  const bahrain = country ? country === "bh" : String(tenant?.timezone ?? "") === "Asia/Bahrain"
  return bahrain && String(tenant?.default_currency_code ?? "").toLowerCase() === "bhd"
}

const settingsOf = (t: any): Record<string, any> => {
  let s = t?.settings
  if (typeof s === "string") {
    try { s = JSON.parse(s) } catch { s = null }
  }
  return s && typeof s === "object" ? s : {}
}

/**
 * A live merchant: an active business that is not seeded demo data (`settings.demo_data` is false: written by self-service
 * registration and by the admin "convert to merchant" action) and not a test business or a `qa-` look-alike. Only a live
 * merchant gets a NEW ledger by itself; a demo or QA business never uses a ledger of the platform's limited capacity.
 */
export function isLiveMerchant(tenant: any): boolean {
  if (!tenant || tenant.status === "suspended") return false
  if (settingsOf(tenant).test_business === true || /^qa-/.test(String(tenant.handle ?? ""))) return false
  return settingsOf(tenant).demo_data === false
}

/**
 * True when an order was placed before this business's books started: its facts are not posted (pre_ledger). A ledger
 * with no `books_start_at` (requested before the field existed) has no cut-off. Tenant-scoped by the business row.
 */
export function placedBeforeBooks(biz: { books_start_at?: Date | string | null } | null | undefined, orderCreatedAt: Date | string | null | undefined): boolean {
  if (!biz?.books_start_at || !orderCreatedAt) return false
  return new Date(orderCreatedAt).getTime() < new Date(biz.books_start_at).getTime()
}

/** Allowed transitions. The same state again is a no-op (idempotent). "failed" can be requested again (resume). */
const NEXT: Record<StoredState, StoredState[]> = {
  requested: ["provisioning", "ready", "failed", "suspended"],
  provisioning: ["ready", "failed", "suspended"],
  ready: ["suspended"],
  suspended: ["ready"],
  failed: ["requested", "provisioning"],
}

export class ErpStateError extends Error {
  constructor(public reason: "invalid_transition" | "unknown_state", message: string) {
    super(message)
  }
}

/**
 * The capability hook for the ERP side's provisioning report (phase B exposes it to the ERP callback or a platform
 * admin action). Creates the row when needed, validates the transition and stores the company name when given.
 */
export async function setErpProvisioningState(c: any, tenantId: string, state: StoredState, opts: { reason?: string | null; company?: string | null } = {}) {
  if (!(state in NEXT)) throw new ErpStateError("unknown_state", `Unknown ERP provisioning state ${state}`)
  const row = await ensureErpBusiness(c, tenantId)
  const company = opts.company === undefined ? undefined : opts.company === null ? null : String(opts.company).slice(0, 140)
  if (row.state === state) {
    if (company !== undefined && company !== row.erp_company) return svc(c).updateErpBusinesses({ id: row.id, erp_company: company })
    return row
  }
  if (!NEXT[row.state as StoredState]?.includes(state)) throw new ErpStateError("invalid_transition", `ERP provisioning cannot go from ${row.state} to ${state}`)
  return svc(c).updateErpBusinesses({
    id: row.id, state, state_changed_at: new Date(),
    last_error_reason: state === "failed" ? safeReason(opts.reason) : row.last_error_reason ?? null,
    ...(company !== undefined ? { erp_company: company } : {}),
  })
}

/** Reason codes only: letters, digits and _.:- up to 80 characters. */
export function safeReason(r: unknown): string | null {
  const s = String(r ?? "").slice(0, 80)
  return s && /^[A-Za-z0-9_.:-]+$/.test(s) ? s : s ? "unspecified" : null
}
