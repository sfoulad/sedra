jest.mock("../erp/master", () => ({}))
jest.mock("../scope", () => ({}))
import { buildOverallStatus, overallStatusFrom } from "../erp/overall-status"
import { buildSetupStatus } from "../erp/setup"

const now = new Date("2026-12-05T10:00:00Z")
const noOutbox = { pending: 0, sent: 0, applied: 0, dead_letter: 0, blocked_by_dead_letter: 0, held_registration: 0, held_credit_note_open: 0, held_closed_period: 0, reconciliation_required: 0, held_refund_credit_fault: 0 }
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

  it("an unposted money movement or a held refund row is never read as in sync", () => {
    for (const outbox of [{ reconciliation_required: 2 }, { held_refund_credit_fault: 1 }]) {
      const o = overall(ready, { outbox })
      expect(o.code).toBe("needs_attention")
      expect(o).toMatchObject({ needs_action: true, syncing_to_ledger: true })
      expect(o.message.en).not.toMatch(/every sale, payment and refund/)
      expect(o.message.en).toMatch(/not posted yet/)
      bilingual(o)
      expect(o.message.ar).not.toMatch(/كل بيع/)
    }
    expect(overall(ready, { outbox: { reconciliation_required: 2 } }).message.en).toContain("2 refund")
    expect(overall(ready, { outbox: { held_refund_credit_fault: 1, reconciliation_required: 1 } }).message.en).toContain("2 refund")
  })
  it("failures and unposted refunds are both stated", () => {
    const o = overall(ready, { outbox: { dead_letter: 1, reconciliation_required: 1 } })
    expect(o.code).toBe("needs_attention")
    expect(o.message.en).toContain("1 event(s) failed")
    expect(o.message.en).toMatch(/not posted yet/)
  })
  it("in sync only when no unposted rows exist", () => {
    expect(overall(ready, { outbox: { reconciliation_required: 0, held_refund_credit_fault: 0 } }).code).toBe("in_sync")
  })
  it("rows held for registration are already pending or sent and are counted once", () => {
    const o = overall(ready, { outbox: { pending: 2, held_registration: 2 } })
    expect(o.code).toBe("syncing")
    expect(o.message.en).toContain("2 event(s)")
    expect(overall(ready, { outbox: { pending: 1, sent: 1, held_registration: 2 } }).message.en).toContain("2 event(s)")
  })

  describe("held rows and closed-period skipped rows", () => {
    it("a business with only held rows is not in sync and the reason names the held rows", () => {
      const o = overall(ready, { outbox: { held: 2 } })
      expect(o).toMatchObject({ code: "needs_attention", needs_action: true })
      expect(o.code).not.toBe("in_sync")
      expect(o.message.en).toMatch(/2 event\(s\) are held/)
      expect(o.attention_items).toEqual([expect.objectContaining({ reason: "held", count: 2 })])
      bilingual(o)
      expect(o.message.ar).toBeTruthy()
    })
    it("held plus synced rows is not in sync", () => {
      const o = overall(ready, { outbox: { held: 1, applied: 40 } })
      expect(o.code).toBe("needs_attention")
      expect(o.syncing_to_ledger).toBe(true)
    })
    it("every held reason counts: a total with no per-reason breakdown, and each known reason alone", () => {
      expect(overall(ready, { outbox: { held: 1 } }).code).toBe("needs_attention")
      expect(overall(ready, { outbox: { held_credit_note_open: 1 } }).code).toBe("needs_attention")
      expect(overall(ready, { outbox: { held_refund_credit_fault: 1 } }).code).toBe("needs_attention")
      // per-reason counts are subsets of the total: never added twice
      expect(overall(ready, { outbox: { held: 3, held_credit_note_open: 1, held_refund_credit_fault: 1 } }).attention_items?.find((i: any) => i.reason === "held")?.count).toBe(3)
    })
    it("a credit-note hold is not counted as waiting to be sent automatically", () => {
      const o = overall(ready, { outbox: { held: 1, held_credit_note_open: 1 } })
      expect(o.code).toBe("needs_attention")
      expect(o.message.en).not.toMatch(/waiting to reach|sent automatically/)
    })
    it("closed-period skipped rows need attention and are never counted as sending automatically", () => {
      const o = overall(ready, { outbox: { held_closed_period: 3, skipped: 3 } })
      expect(o).toMatchObject({ code: "needs_attention", needs_action: true })
      expect(o.code).not.toBe("syncing")
      expect(o.message.en).toMatch(/3 event\(s\) were not sent because their accounting period is closed/)
      expect(o.message.en).not.toMatch(/waiting to reach/)
      expect(o.next_step?.en).not.toMatch(/sent automatically/)
      expect(o.attention_items).toEqual([expect.objectContaining({ reason: "closed_period", count: 3 })])
      bilingual(o)
    })
    it("closed-period rows next to pending rows: attention wins and the pending count excludes them", () => {
      const o = overall(ready, { outbox: { pending: 2, held_closed_period: 1 } })
      expect(o.code).toBe("needs_attention")
      expect(o.message.en).not.toContain("3 event(s)")
    })
    it("no held rows and nothing pending is still in sync", () => {
      const o = overall(ready, { outbox: { held: 0, held_closed_period: 0, applied: 12 } })
      expect(o).toMatchObject({ code: "in_sync", needs_action: false, next_step: null })
      expect(o.attention_items).toBeUndefined()
    })
    it("held rows do not change non-ready states", () => {
      expect(overall({ row: { state: "failed", requested_at: now } }, { outbox: { held: 1 } }).code).toBe("failed")
    })
  })

  describe("overallStatusFrom (degrades when the sync facts cannot be read)", () => {
    it("returns the statement when the sync query succeeds", async () => {
      const o = await overallStatusFrom(setupOf(ready), Promise.resolve(sync()))
      expect(o.code).toBe("in_sync")
    })
    it("reports unknown, in both languages, when the sync query fails", async () => {
      const o = await overallStatusFrom(setupOf(ready), Promise.reject(new Error("db down")))
      expect(o).toMatchObject({ code: "unknown", needs_action: false, syncing_to_ledger: false })
      expect(o.message.en).toMatch(/could not be checked/)
      bilingual(o)
      expect(JSON.stringify(o)).not.toMatch(/db down/)
    })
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
