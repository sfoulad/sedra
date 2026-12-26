// The pure helpers are under test; the module graph that needs the Medusa links is not.
jest.mock("../erp/master", () => ({}))
jest.mock("../scope", () => ({}))
import { buildSetupStatus, missingDetails } from "../erp/setup"
import { actionRefOf, TARGETS } from "../notification-meta"

const base = { enabled: true, ineligible: null, missing: null, skippedPreLedger: 0 }
const now = new Date("2026-12-05T10:00:00Z")

describe("accounting setup status", () => {
  it("maps profile codes to merchant details, once each, dropping unknown codes", () => {
    const m = missingDetails(["cr_number", "address.line1", "address.city", "cr_number", "internal.secret"])
    expect(m.map((x) => x.field)).toEqual(["cr_number", "business_address", "branch_location"])
    expect(JSON.stringify(m)).not.toMatch(/internal|secret/)
  })

  it("not_eligible carries a reason in English and Arabic", () => {
    const s = buildSetupStatus({ ...base, row: null, ineligible: "not_in_plan" })
    expect(s).toMatchObject({ state: "not_eligible", eligible: false, reason: "not_in_plan" })
    expect(s.title.en).toBeTruthy()
    expect(s.title.ar).toBeTruthy()
    expect(buildSetupStatus({ ...base, row: null, ineligible: "not_bahrain" }).reason).toBe("not_bahrain")
  })

  it("waiting_for_details lists what is missing; setting_up and ready need nothing", () => {
    const w = buildSetupStatus({ ...base, row: { state: "requested", requested_at: now }, missing: ["cr_number"] })
    expect(w.state).toBe("waiting_for_details")
    expect(w.missing.map((x) => x.field)).toEqual(["cr_number"])
    const s = buildSetupStatus({ ...base, row: { state: "provisioning", erp_step: "db_ready", requested_at: now } })
    expect(s).toMatchObject({ state: "setting_up", progress: 40, missing: [] })
    const r = buildSetupStatus({ ...base, row: { state: "ready", requested_at: now, books_start_at: now, state_changed_at: now }, skippedPreLedger: 2 })
    expect(r).toMatchObject({ state: "ready", ready: true, books_start_at: now.toISOString(), skipped_pre_ledger: 2 })
    expect(r.books_note?.ar).toBeTruthy()
  })

  it("without a ledger the message says it starts with the first sale, never that setup is running (accounting.sync_status reads none)", () => {
    const none = buildSetupStatus({ ...base, row: null, missing: [] })
    expect(none.state).toBe("setting_up")
    expect(none.message.en).toContain("first sale or payment")
    expect(none.message.en).not.toContain("being set up")
    expect(none.message.ar).toContain("أول")
    const waiting = buildSetupStatus({ ...base, row: null, missing: ["cr_number"] })
    expect(waiting.message.en).toContain("first sale or payment")
    expect(waiting.message.en).not.toContain("within minutes")
    expect(buildSetupStatus({ ...base, row: { state: "provisioning", requested_at: now } }).message.en).toContain("being set up")
  })

  it("failed offers the approved retry", () => {
    expect(buildSetupStatus({ ...base, row: { state: "failed", requested_at: now } }).retry).toEqual({ capability: "accounting.retry_failed", needs_approval: true })
  })

  it("never leaks internal identifiers", () => {
    const s = buildSetupStatus({ ...base, row: { state: "provisioning", erp_step: "registered", requested_at: now } })
    expect(JSON.stringify(s)).not.toMatch(/erp_business|erpb_|gateway|secret|host/i)
  })

  it("the accounting_setup notification has one action ref per transition", () => {
    expect(TARGETS.accounting_setup).toBeTruthy()
    const d = { tenant_id: "ten_1", notice_ref: "waiting_for_details:1" }
    expect(actionRefOf({ type: "accounting_setup", ...d })).toBe("accounting_setup:ten_1:waiting_for_details:1")
    expect(actionRefOf({ type: "accounting_setup", tenant_id: "ten_1" })).toBeNull()
  })
})
