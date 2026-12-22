jest.mock("../scope", () => ({ TenantScope: {} }))
import fs from "node:fs"
import path from "node:path"
import { buildProfile } from "../erp/events"
import { accountingSetupWritesEnabled, financialYearOn, setAccountingSetup, setupSettingsOf, startOfLocalDay, validFiscalYearStart } from "../accounting-setup"
import { importOpeningReceivables } from "../erp/opening"
import { captureOpeningBalances, openingHoldReasonOf, sendOpeningReceivables, syncOpeningFromOutbox, fromFils, openingLineId, prepareOpeningSet, summariseOpening, toFils, OPENING_REASONS, __openingGuards } from "../accounting-setup-opening"
import { buildReadiness, READINESS_BLOCKER_CODES } from "../accounting-setup-readiness"
import { attestationOf, erpMigrationOf, readReadinessReport } from "../accounting-setup-erp-migration"
import { MigrationPlan, planDigest, runAccountingSetupMigration } from "../accounting-setup-migration"

const ON = { SEDRA_ACCOUNTING_SETUP_WRITES: "1" } as NodeJS.ProcessEnv
const T = "ten_test0001"
jest.mock("../erp/opening", () => ({ ...jest.requireActual("../erp/opening"), importOpeningReceivables: jest.fn() }))
const set = (lines: any[], as_of = "2026-01-01") => ({ as_of, lines })
const BALANCED = [
  { kind: "bank", reference: "BBK main", amount: "1000.000" },
  { kind: "payable", reference: "Supplier A", amount: "250.500" },
  { kind: "opening_equity", reference: "Owner equity", amount: "749.500", side: "credit" },
]

/** In-memory container: tenant, ERP row, outbox count and the opening balance model. */
function fake(opts: { outbox?: number; row?: any; tenant?: any; events?: string[] } = {}) {
  const lines: any[] = []
  const tenant = { id: T, timezone: "Asia/Bahrain", default_currency_code: "bhd", settings: { accounting_setup: { books_start_date: "2026-01-02" } }, ...(opts.tenant ?? {}) }
  const writes: any[] = []
  const updates: any[] = []
  const container: any = {
    resolve: (k: string) => {
      if (k === "foulad_tenant") return { listTenants: async () => [tenant] }
      if (k === "foulad_erp") {
        return {
          listErpBusinesses: async () => (opts.row ? [opts.row] : []),
          updateErpBusinesses: async (u: any) => { updates.push(u) },
          listErpOutboxEvents: async (f: any) => (opts.events ?? []).includes(f.event_id) ? [{ event_id: f.event_id }] : [],
          updateErpOpeningBalances: async (u: any) => { const l = lines.find((x) => x.id === u.id); if (l) Object.assign(l, u) },
          listErpOpeningBalances: async (f: any) => lines.filter((l) => l.tenant_id === f.tenant_id && (f.order_id === undefined || ([] as any[]).concat(f.order_id).includes(l.order_id)) && (f.line_id === undefined || ([] as any[]).concat(f.line_id).includes(l.line_id)) && (f.kind === undefined || l.kind === f.kind) && (f.status === undefined || l.status === f.status)),
          deleteErpOpeningBalances: async (ids: string[]) => { for (const id of ids) { const i = lines.findIndex((l) => l.id === id); if (i >= 0) lines.splice(i, 1) } },
          createErpOpeningBalances: async (rs: any[]) => {
            // All or nothing, like the service's one transaction.
            if (rs.some((r) => lines.some((l) => l.tenant_id === r.tenant_id && (l.line_id === r.line_id || (r.order_id && l.order_id === r.order_id))))) throw new Error("unique")
            const made = rs.map((r, i) => ({ id: `erpob_${lines.length + i + 1}`, ...r }))
            lines.push(...made)
            return made
          },
        }
      }
      if (k === "__pg_connection__") return { raw: async () => ({ rows: [{ n: opts.outbox ?? 0 }] }) }
      throw new Error(`unexpected ${k}`)
    },
  }
  return { container, lines, tenant, updates, writes }
}
jest.mock("@medusajs/framework/utils", () => ({ ...jest.requireActual("@medusajs/framework/utils"), ContainerRegistrationKeys: { ...jest.requireActual("@medusajs/framework/utils").ContainerRegistrationKeys, PG_CONNECTION: "__pg_connection__" } }))
jest.mock("../tenant-settings", () => ({ writeTenantSettingKeys: jest.fn(async () => ({})) }))

describe("exact money", () => {
  it("accepts only positive decimal strings with exactly 3 decimals", () => {
    expect(toFils("0.001")).toBe(1n)
    expect(toFils("125.500")).toBe(125500n)
    expect(toFils("999999999999.999")).toBe(999999999999999n)
    for (const bad of ["125.5", "125", "125.5000", "-1.000", "0.000", "1e3", " 1.000", 125.5, null, "1,000.000", "1234567890123.000"]) expect(toFils(bad as any)).toBeNull()
    expect(fromFils(125500n)).toBe("125.500")
    expect(fromFils(5n)).toBe("0.005")
  })
})

describe("opening set validation", () => {
  it("a balanced set is accepted and each line has a deterministic id independent of the amount", () => {
    const r = prepareOpeningSet(T, set(BALANCED), "2026-12-11")
    expect(r.balance).toMatchObject({ balanced: true, debits: "1000.000", credits: "1000.000", difference: "0.000", suggested_equity: null })
    const a = openingLineId(T, "bank", "BBK main", "2026-01-01")
    expect(r.lines[0].line_id).toBe(a)
    expect(openingLineId(T, "bank", "bbk main ", "2026-01-01")).toBe(a)
    expect(openingLineId(T, "bank", "BBK main", "2026-01-02")).not.toBe(a)
    expect(openingLineId("ten_other001", "bank", "BBK main", "2026-01-01")).not.toBe(a)
  })
  it("refuses an unbalanced set with the difference and the equity line that would balance it (no floating point)", () => {
    const lines = [{ kind: "bank", reference: "a", amount: "0.100" }, { kind: "cash", reference: "b", amount: "0.200" }, { kind: "payable", reference: "c", amount: "0.300" }, { kind: "payable", reference: "d", amount: "0.001" }]
    try { prepareOpeningSet(T, set(lines), "2026-12-11"); throw new Error("no refusal") } catch (e: any) {
      expect(e.status).toBe(422)
      expect(e.details).toMatchObject({ reason: "opening_balances_unbalanced", debits: "0.300", credits: "0.301", difference: "0.001", suggested_equity: { side: "debit", amount: "0.001" } })
    }
    const ok = [{ kind: "bank", reference: "a", amount: "0.100" }, { kind: "cash", reference: "b", amount: "0.200" }, { kind: "payable", reference: "c", amount: "0.300" }]
    expect(prepareOpeningSet(T, set(ok), "2026-12-11").balance.balanced).toBe(true)
  })
  it("refuses bad amounts, dates, sides, duplicates and order ids on non receivables, each with a reason from the closed list", () => {
    const reason = (s: any) => { try { prepareOpeningSet(T, s, "2026-12-11"); return null } catch (e: any) { return e.details?.reason } }
    expect(reason(set([{ kind: "bank", reference: "a", amount: "10.5" }]))).toBe("invalid_amount")
    expect(reason(set(BALANCED, "2027-01-01"))).toBe("invalid_as_of")
    expect(reason(set(BALANCED, "2026-02-30"))).toBe("invalid_as_of")
    expect(reason(set([{ kind: "opening_equity", reference: "e", amount: "1.000" }]))).toBe("equity_side_required")
    expect(reason(set([{ kind: "bank", reference: "a", amount: "1.000", side: "credit" }]))).toBe("side_not_allowed")
    expect(reason(set([{ kind: "bank", reference: "a", amount: "1.000", order_id: "order_01ABCDEF" }]))).toBe("order_id_only_for_receivable")
    expect(reason(set([...BALANCED, { kind: "payable", reference: "supplier a", amount: "1.000" }]))).toBe("duplicate_line")
    for (const r of ["opening_balances_unbalanced", "opening_balance_conflict", "duplicate_line", "invalid_amount", "invalid_as_of", "equity_side_required", "side_not_allowed", "order_id_only_for_receivable"]) expect(OPENING_REASONS).toContain(r)
  })
  it("holds what the deployed ERP contract has no event for: no invented events", () => {
    const r = prepareOpeningSet(T, set([
      { kind: "receivable", reference: "inv 1", amount: "5.000", order_id: "order_01ABCDEF" },
      { kind: "receivable", reference: "inv 2", amount: "5.000" },
      { kind: "inventory", reference: "stock", amount: "5.000" },
      { kind: "payable", reference: "p", amount: "15.000" },
    ]), "2026-12-11")
    expect(r.lines.map((l) => [l.status, l.held_reason])).toEqual([["captured", null], ["held", "erp_requires_order_reference"], ["held", "erp_event_not_available"], ["held", "erp_requires_supplier_reference"]])
  })
  it("summarises stored rows", () => {
    const s = summariseOpening([{ kind: "bank", side: "debit", amount: "10.000", status: "held", held_reason: "erp_event_not_available" }, { kind: "payable", side: "credit", amount: "10.000", status: "held", held_reason: "erp_event_not_available" }])
    expect(s).toMatchObject({ total: 2, held: 2, balanced: true, state: "captured", held_reasons: { erp_event_not_available: 2 } })
    expect(summariseOpening([]).state).toBe("not_started")
    expect(summariseOpening([{ kind: "receivable", side: "debit", amount: "1.000", status: "sent" }]).state).toBe("sent")
  })
})

describe("capture is idempotent and conflict-safe", () => {
  const actor: any = { type: "user", id: "usr_1" }
  it("is off by default", async () => {
    const f = fake()
    expect(accountingSetupWritesEnabled({} as any)).toBe(false)
    await expect(captureOpeningBalances(f.container, T, set(BALANCED), actor, {}, {} as any)).rejects.toMatchObject({ details: { reason: "accounting_setup_writes_disabled" } })
    expect(f.lines).toHaveLength(0)
  })
  it("dry run writes nothing; capture writes once; a repeat reports existing; another amount is a 409 and writes nothing", async () => {
    const f = fake()
    const dry = await captureOpeningBalances(f.container, T, set(BALANCED), actor, { dry_run: true }, ON)
    expect(dry).toMatchObject({ dry_run: true, would_create: 3, created: 0 })
    expect(f.lines).toHaveLength(0)
    const first = await captureOpeningBalances(f.container, T, set(BALANCED), actor, {}, ON)
    expect(first).toMatchObject({ created: 3, existing: 0, held: 2 })
    const again = await captureOpeningBalances(f.container, T, set(BALANCED), actor, {}, ON)
    expect(again).toMatchObject({ created: 0, existing: 3 })
    expect(f.lines).toHaveLength(3)
    const changed = BALANCED.map((l, i) => (i === 0 ? { ...l, amount: "1000.500" } : i === 2 ? { ...l, amount: "750.000" } : l))
    await expect(captureOpeningBalances(f.container, T, set(changed), actor, {}, ON)).rejects.toMatchObject({ status: 409, details: { reason: "opening_balance_conflict" } })
    expect(f.lines).toHaveLength(3)
    expect(f.lines.every((l) => l.tenant_id === T)).toBe(true)
  })
})

describe("one opening set, locked and dated", () => {
  const actor: any = { type: "user", id: "usr_1" }
  it("allows one set per business: a repeat is fine; another date, reference or an extra line is refused and writes nothing", async () => {
    const f = fake()
    await captureOpeningBalances(f.container, T, set(BALANCED), actor, {}, ON)
    expect(await captureOpeningBalances(f.container, T, set(BALANCED), actor, {}, ON)).toMatchObject({ created: 0, existing: 3 })
    const other = [{ kind: "bank", reference: "BBK second", amount: "1.000" }, { kind: "payable", reference: "S", amount: "1.000" }]
    for (const s2 of [set(other), set(BALANCED, "2025-12-31"), set([...BALANCED, { kind: "cash", reference: "till", amount: "5.000" }, { kind: "customer_advance", reference: "adv", amount: "5.000" }]), set(BALANCED.slice(0, 2).concat([{ kind: "opening_equity", reference: "Owner equity", amount: "749.500", side: "credit" }]).slice(0, 2).concat([{ kind: "opening_equity", reference: "Other", amount: "749.500", side: "credit" }]))]) {
      await expect(captureOpeningBalances(f.container, T, s2, actor, {}, ON)).rejects.toMatchObject({ status: 409, details: { reason: "opening_set_already_captured" } })
    }
    expect(f.lines).toHaveLength(3)
  })
  it("is refused once real postings exist or the ledger is active, but not by pre-ledger skipped rows alone", async () => {
    await expect(captureOpeningBalances(fake({ outbox: 2 }).container, T, set(BALANCED), actor, {}, ON)).rejects.toMatchObject({ details: { reason: "opening_balances_locked", lock_reason: "postings_exist" } })
    await expect(captureOpeningBalances(fake({ row: { id: "erpb_1", state: "ready", books_start_at: new Date("2026-01-02T10:00:00Z") } }).container, T, set(BALANCED), actor, {}, ON)).rejects.toMatchObject({ details: { reason: "opening_balances_locked", lock_reason: "ledger_active" } })
    const waiting = fake({ row: { id: "erpb_1", state: "requested", books_start_at: new Date("2026-01-01T21:00:00Z") } })
    expect(await captureOpeningBalances(waiting.container, T, set(BALANCED), actor, {}, ON)).toMatchObject({ created: 3 })
  })
  it("ties as_of to the books start: the day before it; no books start is refused", async () => {
    const none = fake({ tenant: { settings: {} } })
    await expect(captureOpeningBalances(none.container, T, set(BALANCED), actor, {}, ON)).rejects.toMatchObject({ details: { reason: "books_start_required" } })
    await expect(captureOpeningBalances(fake().container, T, set(BALANCED, "2026-01-02"), actor, {}, ON)).rejects.toMatchObject({ status: 422, details: { reason: "as_of_not_books_start", expected_as_of: "2026-01-01" } })
    // The ledger's own start wins over the request (21:00 UTC is the next Bahrain day).
    const led = fake({ row: { id: "erpb_1", state: "requested", books_start_at: new Date("2026-02-09T21:00:00Z") } })
    await expect(captureOpeningBalances(led.container, T, set(BALANCED), actor, {}, ON)).rejects.toMatchObject({ details: { expected_as_of: "2026-02-09" } })
    expect(await captureOpeningBalances(fake().container, T, set(BALANCED, "2026-01-01"), actor, { dry_run: true }, ON)).toMatchObject({ would_create: 3 })
  })
  it("shows the ledger's answer to a sent line as held with a visible reason, and clears it when the event is applied", async () => {
    expect(openingHoldReasonOf("http_422:rejected:tax_registration_unknown")).toBe("tax_registration_unknown")
    expect(openingHoldReasonOf("tax_registration_required")).toBe("tax_registration_required")
    expect(openingHoldReasonOf("closed_period")).toBe("period_closed")
    expect(openingHoldReasonOf("http_422:rejected:something_new")).toBe("erp_rejected")
    const updates: any[] = []
    const outbox = [{ event_id: "ord_A:opening", status: "held", last_error_reason: "http_422:rejected:tax_registration_unknown" }]
    const c: any = { resolve: (k: string) => (k === "__pg_connection__" ? { raw: async () => ({ rows: outbox }) } : { updateErpOpeningBalances: async (u: any) => { updates.push(u) } }) }
    const out = await syncOpeningFromOutbox(c, T, [{ id: "erpob_1", status: "sent", event_id: "ord_A:opening", held_reason: null }])
    expect(out[0]).toMatchObject({ status: "held", held_reason: "tax_registration_unknown" })
    outbox[0] = { event_id: "ord_A:opening", status: "applied", last_error_reason: null } as any
    expect((await syncOpeningFromOutbox(c, T, out))[0]).toMatchObject({ status: "sent", held_reason: null })
    expect(updates).toHaveLength(2)
  })
})

describe("financial year and books start", () => {
  it("validates the financial year start", () => {
    for (const ok of ["01-01", "07-01", "04-06", "12-31", "02-28"]) expect(validFiscalYearStart(ok)).toBe(true)
    for (const bad of ["02-29", "02-30", "13-01", "00-10", "1-1", "2026-01-01", "", null]) expect(validFiscalYearStart(bad as any)).toBe(false)
  })
  it("computes the current financial year, with the end the day before the next start", () => {
    expect(financialYearOn("2026-12-11", "01-01")).toEqual({ start: "2026-01-01", end: "2026-12-31" })
    expect(financialYearOn("2026-03-15", "07-01")).toEqual({ start: "2025-07-01", end: "2026-06-30" })
    expect(financialYearOn("2026-07-01", "07-01")).toEqual({ start: "2026-07-01", end: "2027-06-30" })
    expect(financialYearOn("2027-02-27", "03-01")).toEqual({ start: "2026-03-01", end: "2027-02-28" })
  })
  it("the start of a Bahrain day is 21:00 UTC the day before", () => {
    expect(startOfLocalDay("2026-12-11", "Asia/Bahrain").toISOString()).toBe("2026-12-10T21:00:00.000Z")
  })
  it("the stored financial year reaches the ERP profile; unset keeps 01-01; the test override still wins", () => {
    const input = (settings: any) => ({ tenant: { name: "Shop", settings }, vat: { registered: false, number: null }, names: { legal_en: "Shop" }, cr_number: "CR123", address: { line1: "Road 1", city: "Manama" } })
    const fy = (settings: any) => (buildProfile(input(settings) as any, 1) as any).profile.fiscal_year_start
    expect(fy({})).toBe("01-01")
    expect(fy({ accounting_setup: { fiscal_year_start: "07-01" } })).toBe("07-01")
    expect(fy({ accounting_setup: { fiscal_year_start: "07-01" }, erp_profile: { fiscal_year_start: "04-01" } })).toBe("04-01")
    expect(fy({ accounting_setup: { fiscal_year_start: "13-45" } })).toBe("01-01")
    // An invalid override must not discard a valid stored year.
    expect(fy({ accounting_setup: { fiscal_year_start: "07-01" }, erp_profile: { fiscal_year_start: "nope" } })).toBe("07-01")
  })
  it("writes are off by default", async () => {
    await expect(setAccountingSetup(fake().container, T, { fiscal_year_start: "07-01" }, {}, {} as any)).rejects.toMatchObject({ status: 409, details: { reason: "accounting_setup_writes_disabled" } })
  })
  it("validates input with closed reasons", async () => {
    const f = fake()
    await expect(setAccountingSetup(f.container, T, {}, {}, ON)).rejects.toMatchObject({ details: { reason: "nothing_to_change" } })
    await expect(setAccountingSetup(f.container, T, { fiscal_year_start: "02-29" }, {}, ON)).rejects.toMatchObject({ details: { reason: "invalid_financial_year_start" } })
    await expect(setAccountingSetup(f.container, T, { books_start_date: "2026-02-30" }, {}, ON)).rejects.toMatchObject({ details: { reason: "invalid_books_start_date" } })
    await expect(setAccountingSetup(f.container, T, { books_start_date: "2999-01-01" }, {}, ON)).rejects.toMatchObject({ details: { reason: "books_start_in_future" } })
  })
  it("cannot move after postings exist (any outbox row, including a pre_ledger skip), but a repeat of the stored value is accepted", async () => {
    const locked = fake({ outbox: 1, tenant: { settings: { accounting_setup: { fiscal_year_start: "07-01" } } } })
    await expect(setAccountingSetup(locked.container, T, { fiscal_year_start: "01-01" }, {}, ON)).rejects.toMatchObject({ status: 409, details: { reason: "accounting_setup_locked", lock_reason: "postings_exist" } })
    expect(await setAccountingSetup(locked.container, T, { fiscal_year_start: "07-01" }, {}, ON)).toMatchObject({ changed: false, fiscal_year_start: "07-01" })
  })
  it("provisioning started also locks; with no postings and no start it changes and applies the books start to a waiting ledger row", async () => {
    const started = fake({ row: { id: "erpb_1", provision_started_at: new Date() } })
    await expect(setAccountingSetup(started.container, T, { fiscal_year_start: "07-01" }, {}, ON)).rejects.toMatchObject({ details: { lock_reason: "ledger_provisioning_started" } })
    const ready = fake({ row: { id: "erpb_1", state: "ready", provision_started_at: null } })
    await expect(setAccountingSetup(ready.container, T, { fiscal_year_start: "07-01" }, {}, ON)).rejects.toMatchObject({ details: { lock_reason: "ledger_provisioning_started" } })
    const waiting = fake({ row: { id: "erpb_1", state: "requested", books_start_at: new Date("2026-10-01T10:00:00Z"), provision_started_at: null } })
    const r = await setAccountingSetup(waiting.container, T, { fiscal_year_start: "07-01", books_start_date: "2026-11-01" }, {}, ON)
    expect(r).toMatchObject({ changed: true, applied_to_ledger: true, lock: { locked: false } })
    expect(waiting.updates[0].books_start_at.toISOString()).toBe("2026-10-31T21:00:00.000Z")
    // Never earlier than the ledger's current start (the catch-up sweep would invoice history): stays a request.
    const earlier = fake({ row: { id: "erpb_1", state: "requested", books_start_at: new Date("2026-10-01T10:00:00Z"), provision_started_at: null } })
    const e = await setAccountingSetup(earlier.container, T, { books_start_date: "2026-09-01" }, {}, ON)
    expect(e).toMatchObject({ changed: true, applied_to_ledger: false })
    expect(earlier.updates).toHaveLength(0)
    const dry = fake({ row: { id: "erpb_1", state: "requested", books_start_at: new Date("2026-10-01T10:00:00Z"), provision_started_at: null } })
    await setAccountingSetup(dry.container, T, { books_start_date: "2026-11-01" }, { dry_run: true }, ON)
    expect(dry.updates).toHaveLength(0)
  })
  it("reads stored values defensively", () => {
    expect(setupSettingsOf({ settings: JSON.stringify({ accounting_setup: { fiscal_year_start: "07-01", books_start_date: "2026-01-31" } }) })).toEqual({ fiscal_year_start: "07-01", books_start_date: "2026-01-31" })
    expect(setupSettingsOf({ settings: { accounting_setup: { fiscal_year_start: "x", books_start_date: 5 } } })).toEqual({ fiscal_year_start: null, books_start_date: null })
    expect(setupSettingsOf(null)).toEqual({ fiscal_year_start: null, books_start_date: null })
  })
})

describe("readiness", () => {
  const base = (over: any = {}) => ({
    tenant: { timezone: "Asia/Bahrain", default_currency_code: "bhd", settings: { accounting_setup: { fiscal_year_start: "01-01", books_start_date: "2026-01-01" } } },
    setup: { state: "setting_up" as const, missing: [] as any[] },
    ledger: { state: null, books_start_at: null },
    lock: { locked: false, reason: null, postings: 0 },
    opening: summariseOpening([]),
    writesEnabled: true,
    erpMigration: { state: "ready" as const, source: "erp" as const, capabilities_not_ready: [] as string[] },
    today: "2026-12-11",
    ...over,
  })
  const codes = (r: any) => r.blocking_reasons.map((b: any) => b.code)
  it("a complete business has no blocking reason", () => {
    const r = buildReadiness(base())
    expect(r).toMatchObject({ complete: true, base_currency: "BHD", timezone: "Asia/Bahrain", books_start: { requested: "2026-01-01", effective: null, source: "requested", applied_to_ledger: false }, financial_year: { start: "01-01", source: "business", current_start: "2026-01-01", current_end: "2026-12-31" }, erp_provisioning: { state: "none" }, vat: { registered: false, number_captured: false }, opening_balances: { state: "not_started", balanced: null }, writes_enabled: true })
    expect(r.blocking_reasons).toEqual([])
  })
  it("reports each blocker from the closed list, with English and Arabic labels", () => {
    const r = buildReadiness(base({
      tenant: { timezone: null, default_currency_code: "usd", settings: { vat: { registered: true, number: "123" } } },
      setup: { state: "waiting_for_details", missing: [{ field: "cr_number" }] },
    }))
    expect(codes(r)).toEqual(["profile_incomplete", "vat_number_missing", "base_currency_unsupported", "timezone_missing", "books_start_not_set", "financial_year_not_set", "vat_effective_from_missing"])
    for (const b of r.blocking_reasons) { expect(b.label.en.length).toBeGreaterThan(5); expect(b.label.ar.length).toBeGreaterThan(5) }
    expect(codes(buildReadiness(base({ setup: { state: "not_eligible", missing: [] } })))).toEqual(["ledger_not_eligible"])
    expect(codes(buildReadiness(base({ setup: { state: "failed", missing: [] } })))).toEqual(["ledger_failed"])
    expect(codes(buildReadiness(base({ setup: { state: "suspended", missing: [] } })))).toEqual(["ledger_suspended"])
    expect(codes(buildReadiness(base({ opening: summariseOpening([{ kind: "bank", side: "debit", amount: "1.000", status: "held" }]) })))).toEqual(["opening_balances_unbalanced", "opening_balances_not_in_ledger"])
  })
  it("lists the date blockers only while the merchant can clear them; the test override year counts", () => {
    const noDates = { tenant: { timezone: "Asia/Bahrain", default_currency_code: "bhd", settings: {} } }
    expect(codes(buildReadiness(base({ ...noDates, writesEnabled: false })))).toEqual([])
    expect(codes(buildReadiness(base({ ...noDates, lock: { locked: true, reason: "postings_exist", postings: 2 } })))).toEqual([])
    expect(codes(buildReadiness(base(noDates)))).toEqual(["books_start_not_set", "financial_year_not_set"])
    const o = buildReadiness(base({ tenant: { timezone: "Asia/Bahrain", default_currency_code: "bhd", settings: { erp_profile: { fiscal_year_start: "04-01" }, accounting_setup: { books_start_date: "2026-01-01" } } } }))
    expect(o.financial_year).toMatchObject({ start: "04-01", source: "business", current_start: "2026-04-01" })
    expect(codes(o)).toEqual([])
  })
  it("never returns the VAT number, an ERP step or an id; the ledger date wins over the request", () => {
    const r = buildReadiness(base({
      tenant: { timezone: "Asia/Bahrain", default_currency_code: "bhd", settings: { vat: { registered: true, number: "123456789012345" }, accounting_setup: { fiscal_year_start: "07-01", books_start_date: "2026-11-01" } } },
      ledger: { state: "ready", books_start_at: "2026-10-31T21:00:00.000Z" },
    }))
    expect(JSON.stringify(r)).not.toContain("123456789012345")
    expect(r.vat).toEqual({ registered: true, number_captured: true })
    expect(r.books_start).toEqual({ requested: "2026-11-01", effective: "2026-11-01", source: "ledger", applied_to_ledger: true })
    expect(r.erp_provisioning).toEqual({ state: "ready" })
    expect(r.financial_year).toMatchObject({ start: "07-01", current_start: "2026-07-01", current_end: "2027-06-30" })
  })
  it("does not read complete while any opening line is not in the ledger, or while ERP has not confirmed its migration (absent or failed is not ready)", () => {
    const balancedHeld = summariseOpening([{ kind: "bank", side: "debit", amount: "5.000", status: "held" }, { kind: "payable", side: "credit", amount: "5.000", status: "held" }])
    const r = buildReadiness(base({ opening: balancedHeld }))
    expect(r.opening_balances).toMatchObject({ balanced: true, held: 2, sent: 0 })
    expect(r.complete).toBe(false)
    expect(codes(r)).toEqual(["opening_balances_not_in_ledger"])
    expect(buildReadiness(base({ opening: summariseOpening([{ kind: "receivable", side: "debit", amount: "5.000", status: "sent" }, { kind: "opening_equity", side: "credit", amount: "5.000", status: "sent" }]) })).complete).toBe(true)
    const mig = (state: any, source: any = "erp", capabilities_not_ready: string[] = []) => ({ state, source, capabilities_not_ready })
    expect(codes(buildReadiness(base({ erpMigration: undefined })))).toEqual(["erp_migration_not_ready"])
    expect(codes(buildReadiness(base({ erpMigration: mig("failed") })))).toEqual(["erp_migration_not_ready"])
    expect(buildReadiness(base({ erpMigration: mig("not_ready", "erp", ["expense_integrity"]) })).erp_migration).toEqual(mig("not_ready", "erp", ["expense_integrity"]))
    expect(attestationOf({} as any)).toBe("not_ready")
    expect(attestationOf({ SEDRA_ERP_MIGRATION_CONFIRMED: "1" } as any)).toBe("ready")
    expect(attestationOf({ SEDRA_ERP_MIGRATION_CONFIRMED: "failed" } as any)).toBe("failed")
    expect(attestationOf({ SEDRA_ERP_MIGRATION_CONFIRMED: "maybe" } as any)).toBe("not_ready")
  })
  it("the closed list is pinned to the contract document", () => {
    const doc = fs.readFileSync(path.resolve(__dirname, "../../../../../../docs/contracts/accounting-setup-readiness.md"), "utf8")
    const listed = [...doc.matchAll(/^\| `([a-z_]+)` \| blocker \|/gm)].map((m) => m[1]).sort()
    expect(listed).toEqual([...READINESS_BLOCKER_CODES].sort())
    const opening = [...doc.matchAll(/^\| `([a-z_]+)` \| opening reason \|/gm)].map((m) => m[1]).sort()
    expect(opening).toEqual([...OPENING_REASONS].sort())
  })
})

describe("migration workflow", () => {
  const actor: any = { type: "system", id: "script" }
  const plan = { fiscal_year_start: "07-01", books_start_date: "2026-01-02", opening: set(BALANCED) }
  const testBiz = { settings: { test_business: true } }
  it("is refused for a real merchant while the activation gate is closed, even as a dry run", async () => {
    const f = fake()
    await expect(runAccountingSetupMigration(f.container, { tenantId: T, plan, actor }, ON)).rejects.toMatchObject({ details: { reason: "activation_gate_closed" } })
    expect(f.lines).toHaveLength(0)
    const open = await runAccountingSetupMigration(f.container, { tenantId: T, plan, actor }, { ...ON, SEDRA_ERP_REAL_MERCHANT_ACTIVATION: "1" })
    expect(open.dry_run).toBe(true)
  })
  it("dry run first: no confirm writes nothing and returns counts and a digest; a wrong digest is refused; the right one applies once", async () => {
    const f = fake({ tenant: testBiz })
    const dry = await runAccountingSetupMigration(f.container, { tenantId: T, plan, actor }, ON)
    expect(dry).toMatchObject({ dry_run: true, counts: { settings_changed: 1, lines_created: 3, lines_existing: 0, lines_held: 2, receivables_sent: 0 } })
    expect(f.lines).toHaveLength(0)
    await expect(runAccountingSetupMigration(f.container, { tenantId: T, plan, confirm: "0".repeat(32), actor }, ON)).rejects.toMatchObject({ details: { reason: "confirm_mismatch" } })
    await expect(runAccountingSetupMigration(f.container, { tenantId: T, plan: { ...plan, fiscal_year_start: "04-01" }, confirm: dry.plan_digest, actor }, ON)).rejects.toMatchObject({ details: { reason: "confirm_mismatch" } })
    const applied = await runAccountingSetupMigration(f.container, { tenantId: T, plan, confirm: dry.plan_digest, actor }, ON)
    expect(applied).toMatchObject({ dry_run: false, counts: { lines_created: 3 } })
    expect(f.lines).toHaveLength(3)
    const rerun = await runAccountingSetupMigration(f.container, { tenantId: T, plan, confirm: dry.plan_digest, actor }, ON)
    expect(rerun.counts).toMatchObject({ lines_created: 0, lines_existing: 3 })
    expect(f.lines).toHaveLength(3)
  })
  it("applying needs the writes switch; the digest depends on the tenant and the plan, not on key order", async () => {
    const f = fake({ tenant: testBiz })
    const d = planDigest(T, plan)
    await expect(runAccountingSetupMigration(f.container, { tenantId: T, plan, confirm: d, actor }, {} as any)).rejects.toMatchObject({ details: { reason: "accounting_setup_writes_disabled" } })
    expect(planDigest(T, { opening: plan.opening, books_start_date: plan.books_start_date, fiscal_year_start: plan.fiscal_year_start })).toBe(d)
    expect(planDigest("ten_other001", plan)).not.toBe(d)
    expect(MigrationPlan.safeParse({ ...plan, extra: 1 }).success).toBe(false)
    await expect(runAccountingSetupMigration(f.container, { tenantId: T, plan: { nope: true }, actor }, ON)).rejects.toMatchObject({ details: { reason: "invalid_plan" } })
  })
})

describe("opening receivable emitter delegates to the order import", () => {
  const imp = importOpeningReceivables as jest.Mock
  const actor: any = { type: "user", id: "usr_1" }
  const rows = () => [
    { id: "erpob_1", line_id: "ob_a", kind: "receivable", status: "captured", order_id: "order_A", amount: "10.000", tenant_id: T },
    { id: "erpob_2", line_id: "ob_b", kind: "receivable", status: "captured", order_id: "order_B", amount: "7.000", tenant_id: T },
    { id: "erpob_3", line_id: "ob_c", kind: "receivable", status: "captured", order_id: "order_C", amount: "3.000", tenant_id: T },
  ]
  const container = (stored: any[], updates: any[]) => ({ resolve: () => ({ listErpOpeningBalances: async () => stored, updateErpOpeningBalances: async (u: any) => { updates.push(u) } }) })
  beforeEach(() => imp.mockReset())
  it("sends only lines whose computed amount equals the captured amount, never builds its own event, marks sent from the import's answer", async () => {
    const updates: any[] = []
    imp.mockImplementation(async (_c: any, _t: string, _a: any, o: any) => ({
      results: o.dry_run
        ? [{ order_id: "order_A", status: "would_send", amount: "10.000" }, { order_id: "order_B", status: "would_send", amount: "6.500" }]
        : [{ order_id: "order_A", status: "sent", amount: "10.000", event_id: "ord_order_A:opening" }],
    }))
    const r = await sendOpeningReceivables(container(rows(), updates), T, actor)
    expect(imp.mock.calls.map((x) => [x[3].dry_run, x[3].order_ids])).toEqual([[true, ["order_A", "order_B", "order_C"]], [false, ["order_A"]]])
    expect(r).toMatchObject({ sent: 1, skipped: 2, blocked: null })
    expect(r.results.map((x) => [x.id, x.status, x.reason])).toEqual([["ob_b", "skipped", "amount_differs_from_order"], ["ob_c", "skipped", "order_not_pre_ledger"], ["ob_a", "sent", undefined]])
    expect(updates).toEqual([{ id: "erpob_1", status: "sent", event_id: "ord_order_A:opening" }])
  })
  it("a dry run writes nothing; blocked ledgers report the reason; an existing event marks the line sent", async () => {
    const updates: any[] = []
    imp.mockResolvedValue({ results: [{ order_id: "order_A", status: "would_send", amount: "10.000" }] })
    expect(await sendOpeningReceivables(container(rows().slice(0, 1), updates), T, actor, { dry_run: true })).toMatchObject({ would_send: 1, sent: 0 })
    expect(imp).toHaveBeenCalledTimes(1)
    expect(updates).toHaveLength(0)
    imp.mockRejectedValue(Object.assign(new Error("x"), { details: { reason: "erp_not_active" } }))
    expect(await sendOpeningReceivables(container(rows(), updates), T, actor)).toMatchObject({ sent: 0, blocked: "erp_not_active" })
    imp.mockReset().mockResolvedValue({ results: [{ order_id: "order_A", status: "exists", event_id: "ord_order_A:opening" }] })
    expect(await sendOpeningReceivables(container(rows().slice(0, 1), updates), T, actor)).toMatchObject({ skipped: 0, results: [{ status: "exists" }] })
    expect(updates).toEqual([{ id: "erpob_1", status: "sent", event_id: "ord_order_A:opening" }])
  })
})

describe("duplicate receivables, replays and immutable sent lines", () => {
  const actor: any = { type: "user", id: "usr_1" }
  const recv = (order_id: string, amount = "10.000") => ({ kind: "receivable", reference: `INV ${order_id}`, amount, order_id })
  const withEq = (...ls: any[]) => [...ls, { kind: "opening_equity", reference: "Owner equity", amount: "10.000", side: "credit" }]
  it("refuses the same order twice in one set, even under different references", async () => {
    const f = fake()
    const dup = withEq({ ...recv("order_A"), amount: "5.000" }, { ...recv("order_A"), reference: "other ref", amount: "5.000" })
    await expect(captureOpeningBalances(f.container, T, set(dup), actor, {}, ON)).rejects.toMatchObject({ details: { reason: "duplicate_receivable" } })
    expect(f.lines).toHaveLength(0)
  })
  it("refuses an order that already has an opening.receivable event, and an order captured by a racing request", async () => {
    const ev = fake({ events: ["ord_order_A:opening"] })
    await expect(captureOpeningBalances(ev.container, T, set(withEq(recv("order_A"))), actor, {}, ON)).rejects.toMatchObject({ status: 409, details: { reason: "duplicate_receivable" } })
    expect(ev.lines).toHaveLength(0)
    // A racing capture lands a line for the same order after our read: the unique (tenant, order) index refuses ours.
    const f = fake()
    const real = f.container.resolve("foulad_erp").listErpOpeningBalances
    let first = true
    const c: any = { resolve: (k: string) => { const m = f.container.resolve(k); if (k !== "foulad_erp") return m; return { ...m, listErpOpeningBalances: async (q: any, o: any) => { if (first) { first = false; return real(q, o) } return real(q, o) }, createErpOpeningBalances: async (rs: any[]) => { f.lines.push({ id: "erpob_race", tenant_id: T, line_id: "ob_other", order_id: "order_A", kind: "receivable", status: "captured", amount: "10.000" }); return m.createErpOpeningBalances(rs) } } } }
    await expect(captureOpeningBalances(c, T, set(withEq(recv("order_A"))), actor, {}, ON)).rejects.toMatchObject({ status: 409, details: { reason: "duplicate_receivable" } })
    expect(f.lines.filter((l) => l.order_id === "order_A")).toHaveLength(1)
  })
  it("replays an identical set, also after its lines were sent, without writing", async () => {
    const f = fake()
    const s1 = set(withEq(recv("order_A")))
    expect(await captureOpeningBalances(f.container, T, s1, actor, {}, ON)).toMatchObject({ created: 2 })
    f.lines.forEach((l) => { l.status = "sent"; l.event_id = "ord_x:opening" })
    const snapshot = JSON.stringify(f.lines)
    expect(await captureOpeningBalances(f.container, T, s1, actor, {}, ON)).toMatchObject({ created: 0, existing: 2 })
    expect(JSON.stringify(f.lines)).toBe(snapshot)
  })
  it("never changes the values of, or deletes, a sent line; only the ledger's answer is recorded on it", async () => {
    const f = fake()
    const sent = { id: "erpob_1", status: "sent", event_id: "ord_A:opening", amount: "10.000" }
    const svc = f.container.resolve("foulad_erp")
    const spyU = jest.spyOn(svc, "updateErpOpeningBalances")
    const spyD = jest.spyOn(svc, "deleteErpOpeningBalances")
    await expect(__openingGuards.updateOpeningLine(f.container, sent, { amount: "99.000" })).rejects.toMatchObject({ status: 409, details: { reason: "opening_line_immutable" } })
    await expect(__openingGuards.updateOpeningLine(f.container, { id: "erpob_2", status: "captured" }, { amount: "99.000" })).rejects.toMatchObject({ details: { reason: "opening_line_immutable" } })
    await expect(__openingGuards.deleteOpeningLines(f.container, [sent])).rejects.toMatchObject({ details: { reason: "opening_line_immutable" } })
    await expect(__openingGuards.deleteOpeningLines(f.container, [{ id: "erpob_3", status: "held", event_id: "ord_B:opening" }])).rejects.toMatchObject({ details: { reason: "opening_line_immutable" } })
    expect(spyU).not.toHaveBeenCalled()
    expect(spyD).not.toHaveBeenCalled()
  })
  it("no code outside the guards calls the opening model's update or delete", () => {
    const dir = path.resolve(__dirname, "..")
    const files = fs.readdirSync(dir).filter((x) => x.startsWith("accounting-setup") && x.endsWith(".ts"))
    const hits: string[] = []
    for (const file of files) for (const [i, line] of fs.readFileSync(path.join(dir, file), "utf8").split("\n").entries()) if (/(update|delete|softDelete)ErpOpeningBalances?\(/.test(line)) hits.push(`${file}:${i + 1}`)
    expect(hits).toEqual(expect.arrayContaining([expect.stringMatching(/^accounting-setup-opening\.ts:/)]))
    expect(hits).toHaveLength(2)
    expect(hits.every((h) => h.startsWith("accounting-setup-opening.ts:"))).toBe(true)
    const src = fs.readFileSync(path.join(dir, "accounting-setup-opening.ts"), "utf8").split("\n")
    expect(hits.map((h) => src[Number(h.split(":")[1]) - 1].trim()).sort()).toEqual(["return svc(c).deleteErpOpeningBalances(rows.map((r) => r.id))", "return svc(c).updateErpOpeningBalances({ id: row.id, ...patch })"])
  })
})

describe("ERP migration readiness never lets the attestation override ERP", () => {
  const ATT = { SEDRA_ERP_MIGRATION_CONFIRMED: "1" } as any
  const ledger = { erp_business_id: "biz_1", state: "ready" }
  const cont = (outbox: number) => ({ resolve: () => ({ raw: async () => ({ rows: outbox ? [{}] : [] }) }) }) as any
  const gw = () => ({ keyId: "k", secret: "s", baseUrl: "http://erp" }) as any
  it("parses ERP's readiness report strictly", () => {
    expect(readReadinessReport({ readiness: { expense_integrity: { ready: true, missing: [] } } })).toEqual({ state: "ready", capabilities_not_ready: [] })
    expect(readReadinessReport({ readiness: { b: { ready: false, missing: ["table:x"] }, a: { ready: false }, c: { ready: true } } })).toEqual({ state: "not_ready", capabilities_not_ready: ["a", "b"] })
    for (const bad of [{}, { readiness: {} }, { readiness: { a: { ready: "yes" } } }, { readiness: [] }, null]) expect(readReadinessReport(bad).state).toBe("failed")
  })
  it("ERP not ready stays not ready with the attestation on", async () => {
    const report = jest.fn(async () => ({ kind: "ok", report: { readiness: { expense_integrity: { ready: false, missing: ["index:x"] } } } })) as any
    expect(await erpMigrationOf(cont(0), T, ledger, ATT, { report, gateway: gw })).toEqual({ state: "not_ready", source: "erp", capabilities_not_ready: ["expense_integrity"] })
  })
  it("an unreadable or failed ERP answer is failed, not ready, with the attestation on", async () => {
    for (const res of [{ kind: "retryable", reason: "http_503", status: 503 }, { kind: "ok", report: {} }, { kind: "not_found", status: 404 }]) {
      const m = await erpMigrationOf(cont(0), T, ledger, ATT, { report: (async () => res) as any, gateway: gw })
      expect(m.state).toBe("failed")
    }
    const m = await erpMigrationOf(cont(0), T, ledger, ATT, { report: (async () => { throw new Error("boom") }) as any, gateway: gw })
    expect(m.state).toBe("failed")
  })
  it("a migration_not_ready outbox event wins over the attestation and over an ERP ready answer", async () => {
    const report = jest.fn(async () => ({ kind: "ok", report: { readiness: { expense_integrity: { ready: true } } } })) as any
    expect(await erpMigrationOf(cont(1), T, ledger, ATT, { report, gateway: gw })).toMatchObject({ state: "not_ready", source: "outbox" })
    expect(report).not.toHaveBeenCalled()
  })
  it("ERP ready is ready; the attestation decides only when ERP cannot be asked", async () => {
    const ok = (async () => ({ kind: "ok", report: { readiness: { expense_integrity: { ready: true } } } })) as any
    expect(await erpMigrationOf(cont(0), T, ledger, {} as any, { report: ok, gateway: gw })).toMatchObject({ state: "ready", source: "erp" })
    expect(await erpMigrationOf(cont(0), T, null, ATT, { gateway: gw })).toMatchObject({ state: "ready", source: "attestation" })
    expect(await erpMigrationOf(cont(0), T, ledger, ATT, { gateway: () => null })).toMatchObject({ state: "ready", source: "attestation" })
    expect(await erpMigrationOf(cont(0), T, null, {} as any, { gateway: gw })).toMatchObject({ state: "not_ready", source: "none" })
  })
})
