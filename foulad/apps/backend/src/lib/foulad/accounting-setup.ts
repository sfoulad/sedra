import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { TENANT_MODULE } from "../../modules/tenant"
import { ERP_MODULE } from "../../modules/erp"
import { FouladError } from "./errors"
import { writeTenantSettingKeys } from "./tenant-settings"
import { erpBusinessOf } from "./erp/business"
import { localDate } from "./erp/events"

/**
 * Accounting setup values the merchant (or an approved proposal) states before the books run: the financial year start and the
 * books-start date (docs/contracts/accounting-setup-readiness.md). Stored under the tenant setting `accounting_setup` (one key,
 * only this module writes it). No model, no ERP call.
 *
 * - `fiscal_year_start` (MM-DD): read by the ERP profile builder when the ledger is provisioned (erp/events.ts buildProfile), so
 *   it reaches ERP with the first profile. After provisioning started it cannot change (locked).
 * - `books_start_date` (YYYY-MM-DD): the first day the books cover. It is applied to the business's ledger row only while that
 *   row exists, has not started provisioning and no financial fact was recorded. Before any ledger exists it stays a request:
 *   the ledger row is created by the first financial fact, which this module never triggers (lazy provisioning is unchanged).
 *
 * Writes are OFF by default (SEDRA_ACCOUNTING_SETUP_WRITES); reads never are. No activation gate is touched here.
 */
export const ACCOUNTING_SETUP_WRITES_ENV = "SEDRA_ACCOUNTING_SETUP_WRITES"
const truthy = (v: unknown) => /^(1|true|on|yes)$/i.test(String(v ?? "").trim())
export const accountingSetupWritesEnabled = (env: NodeJS.ProcessEnv = process.env) => truthy(env[ACCOUNTING_SETUP_WRITES_ENV])

export const FY_START_RE = /^(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const MIN_BOOKS_START = "2000-01-01"

export type AccountingSetupSettings = { fiscal_year_start: string | null; books_start_date: string | null }

/** Closed list of reasons a setup write is refused (details.reason). */
export const SETUP_REFUSAL_REASONS = ["accounting_setup_writes_disabled", "accounting_setup_locked", "invalid_financial_year_start", "invalid_books_start_date", "books_start_in_future", "nothing_to_change"] as const
export type SetupRefusalReason = (typeof SETUP_REFUSAL_REASONS)[number]
const refuse = (code: "conflict" | "invalid_input", message: string, reason: SetupRefusalReason, extra: Record<string, unknown> = {}) => new FouladError(code, message, { reason, ...extra })

const settingsOf = (t: any): Record<string, any> => {
  let s = t?.settings
  if (typeof s === "string") {
    try { s = JSON.parse(s) } catch { s = null }
  }
  return s && typeof s === "object" ? s : {}
}

/** The stored values, validated again on read (a malformed stored value reads as not set). */
export function setupSettingsOf(tenant: any): AccountingSetupSettings {
  const a = settingsOf(tenant).accounting_setup
  const fy = a && typeof a.fiscal_year_start === "string" && validFiscalYearStart(a.fiscal_year_start) ? a.fiscal_year_start : null
  const bs = a && typeof a.books_start_date === "string" && validDate(a.books_start_date) ? a.books_start_date : null
  return { fiscal_year_start: fy, books_start_date: bs }
}

export function validDate(d: unknown): d is string {
  if (typeof d !== "string" || !DATE_RE.test(d)) return false
  const x = new Date(`${d}T00:00:00Z`)
  return !Number.isNaN(+x) && x.toISOString().slice(0, 10) === d
}

/** MM-DD of a real calendar day that exists every year (02-29 is refused: it would start some years a day late). */
export function validFiscalYearStart(v: unknown): v is string {
  if (typeof v !== "string" || !FY_START_RE.test(v) || v === "02-29") return false
  return validDate(`2025-${v}`)
}

const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)

/** The financial year that contains `today` (YYYY-MM-DD, business calendar day), for a start MM-DD. */
export function financialYearOn(today: string, start: string): { start: string; end: string } {
  const year = Number(today.slice(0, 4))
  const thisYear = `${year}-${start}`
  const s = today >= thisYear ? thisYear : `${year - 1}-${start}`
  const nextStart = `${Number(s.slice(0, 4)) + 1}-${start}`
  return { start: s, end: addDays(nextStart, -1) }
}

/** Midnight (start of the calendar day) of a YYYY-MM-DD in a time zone, as an instant. */
export function startOfLocalDay(date: string, timeZone = "Asia/Bahrain"): Date {
  const guess = new Date(`${date}T00:00:00Z`)
  const offsetMin = (at: Date) => {
    try {
      const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(at).map((x) => [x.type, x.value]))
      return (Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - at.getTime()) / 60_000
    } catch {
      return 180
    }
  }
  let t = new Date(guess.getTime() - offsetMin(guess) * 60_000)
  t = new Date(guess.getTime() - offsetMin(t) * 60_000)
  return t
}

/**
 * What locks the setup values. A financial year or books start cannot move once ledger facts exist. "Facts" is every outbox row
 * of the business, whatever its status: a `pre_ledger` skipped row was classified against the current books start, so moving the
 * start would silently re-classify it. Provisioning started at ERP, or a ledger that is no longer waiting (`state` other than `requested`), also locks: the profile with the financial year was sent.
 */
export type SetupLock = { locked: boolean; reason: "postings_exist" | "ledger_provisioning_started" | null; postings: number }
export async function setupLockOf(c: any, tenantId: string, row?: any | null): Promise<SetupLock> {
  const { rows } = await c.resolve(ContainerRegistrationKeys.PG_CONNECTION).raw(`select count(*)::int as n from foulad_erp_outbox where tenant_id = ? and deleted_at is null`, [tenantId])
  const postings = rows[0]?.n ?? 0
  const r = row === undefined ? await erpBusinessOf(c, tenantId) : row
  if (postings > 0) return { locked: true, reason: "postings_exist", postings }
  if (r?.provision_started_at || (r && r.state !== "requested")) return { locked: true, reason: "ledger_provisioning_started", postings }
  return { locked: false, reason: null, postings }
}

export type SetupChange = { fiscal_year_start?: string; books_start_date?: string }
export type SetupChangeResult = AccountingSetupSettings & { changed: boolean; dry_run: boolean; applied_to_ledger: boolean; lock: SetupLock }

/**
 * Validates and (unless dry_run) stores a change. A value equal to the stored one is not a change, so a retry is safe. 409
 * accounting_setup_locked once ledger facts exist or provisioning started (a repeat of the stored value is still accepted).
 */
export async function setAccountingSetup(c: any, tenantId: string, change: SetupChange, opts: { dry_run?: boolean } = {}, env: NodeJS.ProcessEnv = process.env): Promise<SetupChangeResult> {
  if (!accountingSetupWritesEnabled(env)) throw refuse("conflict", "Changing the accounting setup is not enabled", "accounting_setup_writes_disabled")
  if (change.fiscal_year_start === undefined && change.books_start_date === undefined) throw refuse("invalid_input", "Nothing to change", "nothing_to_change")
  const [tenant] = await c.resolve(TENANT_MODULE).listTenants({ id: tenantId }, { take: 1 })
  if (!tenant) throw new FouladError("not_found", "Business not found")
  if (change.fiscal_year_start !== undefined && !validFiscalYearStart(change.fiscal_year_start)) throw refuse("invalid_input", "fiscal_year_start must be a month and day as MM-DD (not 02-29)", "invalid_financial_year_start")
  if (change.books_start_date !== undefined) {
    if (!validDate(change.books_start_date) || change.books_start_date < MIN_BOOKS_START) throw refuse("invalid_input", "books_start_date must be a real date as YYYY-MM-DD", "invalid_books_start_date")
    if (change.books_start_date > localDate(new Date(), tenant.timezone || undefined)) throw refuse("invalid_input", "The books cannot start in the future", "books_start_in_future")
  }
  const cur = setupSettingsOf(tenant)
  const next: AccountingSetupSettings = {
    fiscal_year_start: change.fiscal_year_start ?? cur.fiscal_year_start,
    books_start_date: change.books_start_date ?? cur.books_start_date,
  }
  const changed = next.fiscal_year_start !== cur.fiscal_year_start || next.books_start_date !== cur.books_start_date
  const row = await erpBusinessOf(c, tenantId)
  const lock = await setupLockOf(c, tenantId, row)
  if (changed && lock.locked) throw refuse("conflict", "The financial year and books start cannot change once the books have started", "accounting_setup_locked", { lock_reason: lock.reason })
  let applied = false
  if (changed && !opts.dry_run) {
    await writeTenantSettingKeys(c, tenantId, { accounting_setup: { ...settingsOf(tenant).accounting_setup, ...next } })
    // The ledger row's start is only ever moved LATER (or kept): an earlier start would make the catch-up sweep invoice orders
    // placed before the books started (no history is replayed). An earlier request stays a request.
    if (next.books_start_date && next.books_start_date !== cur.books_start_date && row && !lock.locked) {
      const at = startOfLocalDay(next.books_start_date, tenant.timezone || undefined)
      if (row.books_start_at && at.getTime() >= new Date(row.books_start_at).getTime()) {
        await c.resolve(ERP_MODULE).updateErpBusinesses({ id: row.id, books_start_at: at })
        applied = true
      }
    }
  }
  if (!changed) applied = !!row && !!next.books_start_date && !!row.books_start_at && localDate(row.books_start_at, tenant.timezone || undefined) === next.books_start_date
  return { ...next, changed, dry_run: !!opts.dry_run, applied_to_ledger: applied, lock }
}

/** The business-time date the books start: the ledger row's when a ledger exists, else the requested date, else null. */
export function booksStartDateOf(tenant: any, row?: any | null): string | null {
  if (row?.books_start_at) return localDate(row.books_start_at, tenant?.timezone || undefined)
  return setupSettingsOf(tenant).books_start_date
}

/** The date an opening position is stated as of: the day before the books start (the closing position of the previous day). */
export const openingAsOfFor = (booksStart: string | null): string | null => (booksStart ? addDays(booksStart, -1) : null)
