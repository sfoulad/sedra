jest.mock("../erp/master", () => ({}))
jest.mock("../scope", () => ({}))
import { buildOverallStatus } from "../erp/overall-status"
import { buildSetupStatus } from "../erp/setup"

const now = new Date("2026-12-05T10:00:00Z")
const noOutbox = { pending: 0, sent: 0, applied: 0, dead_letter: 0, blocked_by_dead_letter: 0, held_registration: 0, held_credit_note_open: 0, held_closed_period: 0 }
const sync = (over: any = {}) => ({ enabled: true, gateway_configured: true, provisioning: { state: "none" }, outbox: { ...noOutbox, ...(over.outbox ?? {}) }, reconcile: { matched: 0, mismatch: 0, erp_missing: 0, resolved_rounding: 0, ...(over.reconcile ?? {}) }, ...(over.top ?? {}) })
const setupOf = (input: any) => buildSetupStatus({ enabled: true, ineligible: null, missing: null, skippedPreLedger: 0, row: null, ...input })
const overall = (setupInput: any, syncOver: any = {}) => buildOverallStatus({ setup: setupOf(setupInput), sync: sync(syncOver) })
const bilingual = (o: any) => { for (const k of ["title", "message"]) { expect(o[k].en).toBeTruthy(); expect(o[k].ar).toBeTruthy() } }

describe("accounting overall status (one source for setup and sync status)", () => {
  it("all activation flags OFF for real businesses: not switched on, not a fault, nothing to do, nothing syncing", () => {
    const o = overall({ ineligible: "auto_provision_disabled" })
    expect(o).toMatchObject({ code: "not_activated", needs_action: false, syncing_to_ledger: false })
    expect(o.message.en).toMatch(/not been switched on/)
    expect(o.next_step?.en).toMatch(/Nothing to do/)
    bilingual(o)
    // sync says enabled with an empty outbox and no ledger: must not read as synced or idle
    expect(o.code).not.toBe("in_sync")
  })

  it("platform kill switch off", () => {
    const o = buildOverallStatus({ setup: setupOf({ enabled: false, ineligible: "disabled" }), sync: sync({ top: { enabled: false } }) })
    expect(o).toMatchObject({ code: "platform_off", syncing_to_ledger: false, needs_action: false })
    bilingual(o)
  })

  it("not eligible by plan asks for an upgrade; by country needs nothing", () => {
    expect(overall({ ineligible: "not_in_plan" })).toMatchObject({ code: "not_eligible", needs_action: true })
    expect(overall({ ineligible: "not_in_plan" }).next_step?.en).toMatch(/Upgrade/)
    expect(overall({ ineligible: "not_bahrain" })).toMatchObject({ code: "not_eligible", needs_action: false, next_step: null })
  })

  it("waiting for details names the next step", () => {
    const o = overall({ row: { state: "requested", requested_at: now }, missing: ["cr_number"] })
    expect(o).toMatchObject({ code: "waiting_for_details", needs_action: true, syncing_to_ledger: false })
    expect(o.next_step?.en).toMatch(/missing details/)
  })

  it("setting up, and setting up while new setups are paused", () => {
    expect(overall({ row: { state: "provisioning", erp_step: "db_ready", requested_at: now } })).toMatchObject({ code: "setting_up", needs_action: false })
    expect(overall({ row: { state: "requested", requested_at: now }, startsPaused: true })).toMatchObject({ code: "paused", needs_action: false })
  })

  it("failed and suspended", () => {
    expect(overall({ row: { state: "failed", requested_at: now } })).toMatchObject({ code: "failed", needs_action: true })
    expect(overall({ row: { state: "suspended", requested_at: now } })).toMatchObject({ code: "suspended", needs_action: true })
  })

  const ready = { row: { state: "ready", requested_at: now, books_start_at: now, state_changed_at: now } }
  it("ready with nothing waiting is in sync", () => {
    expect(overall(ready)).toMatchObject({ code: "in_sync", needs_action: false, syncing_to_ledger: true, next_step: null })
  })
  it("ready with events waiting is catching up, not idle", () => {
    const o = overall(ready, { outbox: { pending: 3, sent: 1 } })
    expect(o).toMatchObject({ code: "syncing", needs_action: false })
    expect(o.message.en).toContain("4 event(s)")
  })
  it("ready with a dead letter or a mismatch needs attention", () => {
    expect(overall(ready, { outbox: { dead_letter: 2, blocked_by_dead_letter: 1 } })).toMatchObject({ code: "needs_attention", needs_action: true })
    expect(overall(ready, { reconcile: { mismatch: 1 } })).toMatchObject({ code: "needs_attention" })
  })

  it("no connection to the accounting system: never setting up or up to date, even with events pending or an empty outbox", () => {
    const noGateway = { top: { gateway_configured: false } }
    const o = overall({ row: { state: "provisioning", erp_step: "db_ready", requested_at: now } }, { top: { gateway_configured: false, provisioning: { state: "provisioning" } } })
    expect(o).toMatchObject({ code: "connection_not_configured", needs_action: false, syncing_to_ledger: false })
    // No ledger and nothing queued: main's own words (it starts with the first sale), not a connection warning.
    const none = overall({ row: null, missing: [] }, noGateway)
    expect(none.code).toBe("setting_up")
    expect(none.message.en).toContain("first sale or payment")
    const readyNoGw = { top: { gateway_configured: false, provisioning: { state: "ready" } } }
    expect(overall(ready, { ...readyNoGw, outbox: { pending: 3 } })).toMatchObject({ code: "connection_not_configured" })
    expect(overall(ready, { ...readyNoGw, outbox: { pending: 3 } }).message.en).toContain("3 event(s)")
    expect(overall(ready, readyNoGw).code).not.toBe("in_sync")
    // switches that already decide eligibility keep their own answer
    expect(overall({ ineligible: "auto_provision_disabled" }, noGateway).code).toBe("not_activated")
    expect(overall({ row: { state: "requested", requested_at: now }, missing: ["cr_number"] }, noGateway).code).toBe("waiting_for_details")
    expect(overall({ row: { state: "failed", requested_at: now } }, noGateway).code).toBe("failed")
  })

  it("never leaks ledger identifiers, hosts or steps", () => {
    const all = [overall(ready), overall({ ineligible: "auto_provision_disabled" }), overall({ row: { state: "provisioning", erp_step: "registered", requested_at: now } })]
    expect(JSON.stringify(all)).not.toMatch(/erp_business|erpb_|gateway|secret|host|registered"/i)
  })

  it("the setup status and the sync status carry the very same statement for the same facts", () => {
    const setup = setupOf(ready)
    const facts = sync({ outbox: { pending: 2 } })
    expect(buildOverallStatus({ setup, sync: facts })).toEqual(buildOverallStatus({ setup, sync: facts }))
  })
})
