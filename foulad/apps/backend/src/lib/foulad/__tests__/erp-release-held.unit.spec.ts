// Synthetic data only (fixtures/erp-contract-events.json is synthetic). Nothing here calls the ERP or a database.
jest.mock("../../../modules/erp", () => ({ ERP_MODULE: "erp" }))
const mockSync = jest.fn()
const mockEligible = jest.fn()
const mockPeriod = jest.fn()
jest.mock("../erp/outbox", () => ({ erpSyncEnabled: (...a: any[]) => mockSync(...a), erpEligible: (...a: any[]) => mockEligible(...a), filedPeriodOf: (...a: any[]) => mockPeriod(...a) }))
import fs from "node:fs"
import path from "node:path"
import { holdReasonOf, releaseHeldEvents } from "../erp/release-held"

const fx = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "erp-contract-events.json"), "utf8"))
const T1 = "ten_synthetic_1", T2 = "ten_synthetic_2"
const NEW_WIRE = "erp_amount_cancel_unconfirmed"

function world(initial: any[], ledger: any[] = []) {
  const rows = initial.map((r, i) => ({ id: `erpo_${i}`, deleted_at: null, depends_on: [], meta: null, attempts: 3, created_at: new Date(2026, 11, 1, 0, i), ...r }))
  const match = (r: any, f: any) => Object.entries(f).every(([k, v]) => (Array.isArray(v) ? v.includes(r[k]) : r[k] === v))
  // Read layer used by release-time revalidation (live reads): the order of every credit event, and the invoice row of its order (absent rows count as posted).
  const syntheticOrder = { id: "ord_syn_9", currency_code: "bhd", items: [{ id: "i1", quantity: 1, variant_sku: "SYN-WIDGET", subtotal: 10, discount_subtotal: 0, tax_total: 1, tax_lines: [{ rate: 10 }] }], shipping_methods: [] }
  const c: any = {
    resolve: (k: string) => k === "query" ? { graph: async () => ({ data: [syntheticOrder] }) } : k === "erp"
      ? {
        listErpOutboxEvents: async (f: any, o: any) => (await Promise.resolve(), rows).filter((r) => match(r, f)).sort((a, b) => a.created_at - b.created_at).slice(0, o?.take ?? 1000),
        updateErpOutboxEvents: async (u: any[]) => { for (const x of u) Object.assign(rows.find((r) => r.id === x.id)!, x) },
      }
      : { raw: async (sql: string, args: any[]) => {
        await Promise.resolve()
        if (/select status from foulad_erp_outbox where tenant_id = \? and event_id = \?/.test(sql)) return { rows: [{ status: rows.find((x) => x.tenant_id === args[0] && x.event_id === args[1])?.status ?? "applied" }] }
        if (/payload->>'order_id' = \?/.test(sql)) return { rows: [] }
        if (/foulad_erp_inventory_movement/.test(sql)) return { rows: ledger.filter((m) => m.movement_id === args[0] && m.tenant_id === args[1]).slice(0, 1) }
        const [now, payload, meta, id, tenant, fromStatus, reason] = args
        const r = rows.find((x) => x.id === id && x.tenant_id === tenant && x.status === fromStatus && x.last_error_reason === reason)
        if (!r) return { rows: [] }
        Object.assign(r, { status: "pending", attempts: 0, next_attempt_at: now, last_error_reason: null, payload: JSON.parse(payload), meta: JSON.parse(meta) })
        return { rows: [{ event_id: r.event_id }] }
      } },
  }
  return { rows, c, ledger, by: (id: string) => rows.find((r) => r.event_id === id)! }
}
const held = (event_id: string, payload: any, extra: any = {}) => ({ event_id, tenant_id: T1, type: payload.type, payload, status: "held", last_error_reason: NEW_WIRE, ...extra })
const cust = { ...fx["customer.upserted"] }
const cap = { ...fx["payment.captured"] }

beforeEach(() => { mockPeriod.mockReset().mockResolvedValue(null); mockSync.mockReset().mockReturnValue(true); mockEligible.mockReset().mockResolvedValue({ ok: true }) })

describe("releaseHeldEvents (synthetic)", () => {
  it("has no default allowlist: an empty or missing reasons list is refused", async () => {
    const w = world([held(cust.event_id, cust)])
    await expect(releaseHeldEvents(w.c, { reasons: [] })).rejects.toThrow(/reasons/)
    await expect(releaseHeldEvents(w.c, { reasons: undefined as any })).rejects.toThrow(/reasons/)
    expect(w.rows[0].status).toBe("held")
  })

  it("does nothing when erp_sync is off, and never reads a row", async () => {
    mockSync.mockReturnValue(false)
    const w = world([held(cust.event_id, cust)])
    const r = await releaseHeldEvents(w.c, { reasons: [NEW_WIRE] })
    expect(r).toMatchObject({ skipped: "erp_sync_off", released: 0 })
    expect(w.rows[0].status).toBe("held")
  })

  it("releases only the named reason; other held reasons stay held", async () => {
    const w = world([held(cust.event_id, cust), held(cap.event_id, cap, { last_error_reason: "erp_booking_unconfirmed" })])
    const r = await releaseHeldEvents(w.c, { reasons: [NEW_WIRE], tenantId: T1 })
    expect(r.event_ids).toEqual([cust.event_id])
    expect(w.by(cust.event_id)).toMatchObject({ status: "pending", attempts: 0, last_error_reason: null })
    expect(w.by(cust.event_id).meta.released).toMatchObject({ from: NEW_WIRE })
    expect(w.by(cap.event_id).status).toBe("held")
    expect(r.by_reason[NEW_WIRE]).toMatchObject({ held: 1, released: 1 })
  })

  it("is tenant-scoped", async () => {
    const w = world([held(cust.event_id, cust, { tenant_id: T2 })])
    expect((await releaseHeldEvents(w.c, { reasons: [NEW_WIRE], tenantId: T1 })).released).toBe(0)
    expect(w.rows[0].status).toBe("held")
  })

  it("keeps a row held when its stored payload fails the contract, and records why (a provisional stub never ships)", async () => {
    const stub = { event_id: "mov_synthetic_1", type: "inventory.movement", source_id: "ord_1", held: "wire_unconfirmed" }
    const w = world([held(stub.event_id, stub, { last_error_reason: "wire_unconfirmed" }), held(cust.event_id, { ...cust, surprise: 1 })])
    const r = await releaseHeldEvents(w.c, { reasons: ["wire_unconfirmed", NEW_WIRE] })
    expect(r.released).toBe(0)
    expect(w.rows.every((x) => x.status === "held")).toBe(true)
    expect(w.rows[0].meta.release_blocked.detail).toMatch(/./)
    expect(w.rows[1].meta.release_blocked.detail).toMatch(/unknown field/)
    expect(r.blocked.map((b) => b.detail)).toEqual(expect.arrayContaining([expect.stringMatching(/^contract:/)]))
    expect(r.by_reason[NEW_WIRE].blocked_contract).toBe(1)
  })

  it("respects depends_on: a dependant waits while its dependency is held, and goes with it once the dependency is released", async () => {
    const dep = held(cust.event_id, cust, { last_error_reason: "erp_booking_unconfirmed" })
    const child = held(cap.event_id, cap, { depends_on: [cust.event_id] })
    const w = world([dep, child])
    const blocked = await releaseHeldEvents(w.c, { reasons: [NEW_WIRE] })
    expect(blocked.released).toBe(0)
    expect(blocked.by_reason[NEW_WIRE].blocked_dependency).toBe(1)
    expect(w.by(cap.event_id).status).toBe("held")
    const both = await releaseHeldEvents(w.c, { reasons: [NEW_WIRE, "erp_booking_unconfirmed"] })
    expect(both.event_ids.sort()).toEqual([cap.event_id, cust.event_id].sort())
  })

  it("a dependency that is not held (applied, pending or absent from the outbox) does not block", async () => {
    const w = world([{ ...held("cus_applied:v1", cust), status: "applied" }, held(cap.event_id, cap, { depends_on: ["cus_applied:v1", "cus_missing:v1"] })])
    expect((await releaseHeldEvents(w.c, { reasons: [NEW_WIRE] })).event_ids).toEqual([cap.event_id])
  })

  it("does not release a dependant of a dependency that fails the contract", async () => {
    const w = world([held(cust.event_id, { ...cust, extra: 1 }), held(cap.event_id, cap, { depends_on: [cust.event_id] })])
    expect((await releaseHeldEvents(w.c, { reasons: [NEW_WIRE] })).released).toBe(0)
  })

  it("dry run returns counts per reason and changes nothing (no row, no meta)", async () => {
    const w = world([held(cust.event_id, cust), held(cap.event_id, cap, { last_error_reason: "erp_booking_unconfirmed" }), held("x_bad", { ...cust, event_id: "short" })])
    const before = JSON.stringify(w.rows)
    const r = await releaseHeldEvents(w.c, { reasons: [NEW_WIRE, "erp_booking_unconfirmed"], dryRun: true })
    expect(r.dry_run).toBe(true)
    expect(r.by_reason[NEW_WIRE]).toMatchObject({ held: 2, released: 1, blocked_contract: 1 })
    expect(r.by_reason["erp_booking_unconfirmed"]).toMatchObject({ held: 1, released: 1 })
    expect(JSON.stringify(w.rows)).toBe(before)
  })

  it("is idempotent: a second call releases nothing and a lost race moves a row once", async () => {
    const w = world([held(cust.event_id, cust)])
    expect((await releaseHeldEvents(w.c, { reasons: [NEW_WIRE] })).released).toBe(1)
    expect((await releaseHeldEvents(w.c, { reasons: [NEW_WIRE] })).released).toBe(0)
    // Race: the row is released by someone else between the read and the guarded update.
    const w2 = world([held(cust.event_id, cust)])
    const list = w2.c.resolve("erp").listErpOutboxEvents
    w2.c.resolve = ((orig) => (k: string) => k === "erp" ? { ...orig(k), listErpOutboxEvents: async (...a: any[]) => { const out = await list(...a); w2.rows[0].status = "pending"; return out } } : orig(k))(w2.c.resolve)
    expect((await releaseHeldEvents(w2.c, { reasons: [NEW_WIRE] })).released).toBe(0)
  })

  it("keeps a row held for a tenant that is not eligible", async () => {
    mockEligible.mockResolvedValue({ ok: false, reason: "not_in_plan" })
    const w = world([held(cust.event_id, cust)])
    const r = await releaseHeldEvents(w.c, { reasons: [NEW_WIRE] })
    expect(r.released).toBe(0)
    expect(r.by_reason[NEW_WIRE].blocked_tenant).toBe(1)
  })

  it("honours the type filter and the limit", async () => {
    const w = world([held(cust.event_id, cust), held(cap.event_id, cap)])
    expect((await releaseHeldEvents(w.c, { reasons: [NEW_WIRE], types: ["payment.captured"] })).event_ids).toEqual([cap.event_id])
    const w2 = world([held(cust.event_id, cust), held(cap.event_id, cap)])
    expect((await releaseHeldEvents(w2.c, { reasons: [NEW_WIRE], limit: 1 })).released).toBe(1)
  })

  it("reads the hold reason from the row", () => {
    expect(holdReasonOf({ last_error_reason: "a" })).toBe("a")
    expect(holdReasonOf({ meta: { held_reason: "b" } })).toBe("b")
    expect(holdReasonOf({})).toBeNull()
  })
})

describe("accounting.release_held capability (synthetic)", () => {
  it("is platform-only, sensitive (approval) and requires reasons", () => {
    const src = fs.readFileSync(path.join(__dirname, "../capabilities/accounting.ts"), "utf8")
    const block = src.slice(src.indexOf('name: "accounting.release_held"'), src.indexOf("const reportDate"))
    expect(block).toMatch(/action: "sensitive"/)
    expect(block).toMatch(/platformOnly: true/)
    expect(block).toMatch(/feature: "erp_sync"/)
    expect(src).toMatch(/reasons: z\.array\(z\.enum\(HOLD_REASONS\)\)\.min\(1\)/)
  })
})

// ---------------------------------------------------------------------------------------------------------------------------------
// Rows shaped exactly as the stacked branches store them (synthetic ids and amounts only).
//  #389 pmo/gap-cancel  skipHeld(): status "skipped", payload = stub of ids {event_id,type,source_id,skipped}, last_error_reason = reason,
//                       meta = { held: reason, held_event: <exact ERP event> }, depends_on = input.dependsOn.
//  #390 pmo/gap-booking enqueueErpEvent(hold): status "held", payload = the exact ERP event, last_error_reason = reason, meta = { core, booking_lifecycle }.
// ---------------------------------------------------------------------------------------------------------------------------------
const CANCEL_HOLD = "erp_amount_cancel_unconfirmed"
const BOOKING_HOLD = "erp_booking_unconfirmed"
const cancelRow = (event: any, o: any = {}) => ({
  event_id: event.event_id, tenant_id: T1, type: event.type, source_id: event.order_id, status: "skipped", last_error_reason: CANCEL_HOLD,
  payload: { event_id: event.event_id, type: event.type, source_id: event.order_id, skipped: CANCEL_HOLD }, meta: { held: CANCEL_HOLD, held_event: event }, ...o,
})
const bookingRow = (event: any, o: any = {}) => ({
  event_id: event.event_id, tenant_id: T1, type: event.type, source_id: event.order_id ?? "bkg_syn_1", status: "held", last_error_reason: BOOKING_HOLD,
  payload: event, meta: { booking_lifecycle: { booking_id: "bkg_syn_1" } }, ...o,
})
// Booking chain with the ids of booking-wire.ts: invoice, then the receipt, then the reversal of that receipt.
const bkInvoice = { ...fx["order.invoiced"], event_id: "inv_bkg_syn_1:invoiced", order_id: "bkg_syn_1" }
const bkReceipt = { ...fx["payment.captured"], event_id: "pay_rec_syn_1:captured", order_id: "bkg_syn_1" }
const bkReversal = { type: "payment.reversed", event_id: "rev_rrev_syn_1:reversed", order_id: "bkg_syn_1", payment_id: "rec_syn_1", original_event_id: bkReceipt.event_id, reversal_reference: "rrev_syn_1", amount: "5.495", currency: "BHD", date: "2026-12-05", reason: "synthetic correction", authorized_by_role: "owner" }
const bkChain = () => [
  bookingRow(bkReversal, { depends_on: [bkReceipt.event_id] }),   // deliberately stored first: release order must not follow row order
  bookingRow(bkReceipt, { depends_on: [bkInvoice.event_id] }),
  bookingRow(bkInvoice),
]
const cancelEvent = { ...fx["order.cancelled"], event_id: "inv_ord_syn_9:cancelled", order_id: "ord_syn_9" }

describe("release of rows shaped like #389 (skipped + meta.held_event) and #390 (held + full payload) - synthetic", () => {
  it("#389: a skipped row with meta.held_event is rebuilt from the exact event, keeps its event id and depends_on, and becomes pending", async () => {
    const w = world([cancelRow(cancelEvent, { depends_on: ["inv_ord_syn_9:invoiced"] })])
    const r = await releaseHeldEvents(w.c, { reasons: [CANCEL_HOLD], tenantId: T1, by: "usr_platform" })
    expect(r.event_ids).toEqual([cancelEvent.event_id])
    const row = w.rows[0]
    expect(row).toMatchObject({ status: "pending", attempts: 0, last_error_reason: null, event_id: cancelEvent.event_id, depends_on: ["inv_ord_syn_9:invoiced"] })
    expect(row.payload).toEqual(cancelEvent)                                   // the stub is replaced by the exact validated event
    expect(row.meta.held_event).toEqual(cancelEvent)                           // kept for support
    expect(row.meta.released).toMatchObject({ from: CANCEL_HOLD, from_status: "skipped", by: "usr_platform" })
    expect(w.rows).toHaveLength(1)                                              // no second outbox row
  })

  it("#389: a plain skipped row (pre_ledger, reconciliation_required, closed_period) or one without meta.held_event is never released", async () => {
    const stub = (reason: string, meta: any) => ({ event_id: cancelEvent.event_id, tenant_id: T1, type: "order.cancelled", status: "skipped", last_error_reason: reason, payload: { event_id: cancelEvent.event_id, skipped: reason }, meta })
    for (const row of [stub("pre_ledger", { pre_ledger: true }), stub("reconciliation_required", { pre_ledger: true, reconciliation_required: true }), stub("closed_period", { closed_period: {} }), stub(CANCEL_HOLD, { held: CANCEL_HOLD }), stub(CANCEL_HOLD, { held: "other", held_event: cancelEvent })]) {
      const w = world([row])
      const r = await releaseHeldEvents(w.c, { reasons: [CANCEL_HOLD, "pre_ledger", "reconciliation_required", "closed_period"] })
      expect(r.released).toBe(0)
      expect(w.rows[0].status).toBe("skipped")
    }
  })

  it("#389: an amount-bearing cancellation stays held while this branch's contract mirror rejects credit_amount, with the reason recorded", async () => {
    const withAmount = { ...cancelEvent, credit_amount: "1.000", tax_lines: [{ sku: "SYN-WIDGET", rate: "10", taxable_amount: "0.909", tax_amount: "0.091" }] }
    const w = world([cancelRow(withAmount)])
    const r = await releaseHeldEvents(w.c, { reasons: [CANCEL_HOLD] })
    expect(r.released).toBe(0)
    expect(w.rows[0]).toMatchObject({ status: "skipped", last_error_reason: CANCEL_HOLD })
    expect(w.rows[0].payload).toEqual(expect.objectContaining({ skipped: CANCEL_HOLD }))   // still the stub: nothing shippable was written
    expect(w.rows[0].meta.release_blocked.detail).toMatch(/unknown field/)
  })

  it("a stored event whose id or type differs from its row is refused (event_mismatch)", async () => {
    const w = world([cancelRow(cancelEvent, { event_id: "inv_ord_other_1:cancelled" }), bookingRow(bkInvoice, { type: "payment.captured" })])
    const r = await releaseHeldEvents(w.c, { reasons: [CANCEL_HOLD, BOOKING_HOLD] })
    expect(r.released).toBe(0)
    expect(r.blocked.map((b) => b.detail)).toEqual(["contract:event_mismatch", "contract:event_mismatch"])
  })

  it("#390: booking chain is released dependency first: invoice, then payment, then reversal, whatever the row order", async () => {
    const w = world(bkChain())
    const dry = await releaseHeldEvents(w.c, { reasons: [BOOKING_HOLD], dryRun: true })
    expect(dry.event_ids).toEqual([bkInvoice.event_id, bkReceipt.event_id, bkReversal.event_id])
    expect(w.rows.every((x) => x.status === "held")).toBe(true)
    const r = await releaseHeldEvents(w.c, { reasons: [BOOKING_HOLD] })
    expect(r.event_ids).toEqual([bkInvoice.event_id, bkReceipt.event_id, bkReversal.event_id])
    expect(w.rows.every((x) => x.status === "pending")).toBe(true)
    expect(w.by(bkReceipt.event_id).payload).toEqual(bkReceipt)
  })

  it("#390: a reversal never goes before its receipt or invoice when those are not releasable", async () => {
    // Invoice carries an unknown field: it stays held, and so do the receipt and the reversal that depend on it.
    const w = world([bookingRow({ ...bkInvoice, surprise: 1 }), bookingRow(bkReceipt, { depends_on: [bkInvoice.event_id] }), bookingRow(bkReversal, { depends_on: [bkReceipt.event_id] })])
    const r = await releaseHeldEvents(w.c, { reasons: [BOOKING_HOLD] })
    expect(r.released).toBe(0)
    expect(r.by_reason[BOOKING_HOLD]).toMatchObject({ held: 3, blocked_contract: 1, blocked_dependency: 2 })
    expect(w.rows.every((x) => x.status === "held")).toBe(true)
  })

  it("a dependant of a dependency held under a reason that was not named stays held, for both shapes", async () => {
    const w = world([bookingRow(bkInvoice, { last_error_reason: "wire_unconfirmed" }), bookingRow(bkReceipt, { depends_on: [bkInvoice.event_id] }), cancelRow(cancelEvent, { depends_on: [bkReceipt.event_id] })])
    const r = await releaseHeldEvents(w.c, { reasons: [BOOKING_HOLD, CANCEL_HOLD] })
    expect(r.released).toBe(0)
    expect(r.by_reason[BOOKING_HOLD].blocked_dependency).toBe(1)
    expect(r.by_reason[CANCEL_HOLD].blocked_dependency).toBe(1)
  })

  it("a skipped #389 row that depends on an unreleased #390 row waits for it, then goes with it in the next order", async () => {
    const w = world([cancelRow(cancelEvent, { depends_on: [bkInvoice.event_id] }), bookingRow(bkInvoice)])
    expect((await releaseHeldEvents(w.c, { reasons: [CANCEL_HOLD] })).released).toBe(0)
    const both = await releaseHeldEvents(w.c, { reasons: [CANCEL_HOLD, BOOKING_HOLD] })
    expect(both.event_ids).toEqual([bkInvoice.event_id, cancelEvent.event_id])
  })

  it("an unreconciled or incompatible event stays held with the recorded reason, the others of the same call are released", async () => {
    const unreconciled = { type: "inventory.movement", event_id: "mov_syn_0001", source_id: "ord_1", held: "wire_unconfirmed" }
    const w = world([bookingRow(unreconciled, { last_error_reason: BOOKING_HOLD }), bookingRow({ ...bkInvoice, lines: [] }), bookingRow(bkReceipt)])
    const r = await releaseHeldEvents(w.c, { reasons: [BOOKING_HOLD] })
    expect(r.event_ids).toEqual([bkReceipt.event_id])
    expect(w.by("mov_syn_0001")).toMatchObject({ status: "held", last_error_reason: BOOKING_HOLD })
    expect(w.by("mov_syn_0001").meta.release_blocked.detail).toMatch(/./)
    expect(w.by(bkInvoice.event_id).status).toBe("held")
    expect(w.by(bkInvoice.event_id).meta.release_blocked.detail).toMatch(/./)
  })
})

describe("tenant isolation, concurrency and duplicates - synthetic", () => {
  it("tenant A's release never touches tenant B's rows, even with the same hold reason, types and dependency ids", async () => {
    // Tenant B holds an identical chain under distinct event ids (the real unique index is global on event_id).
    const sfx = (id: string) => id.replace(":", "_b:")
    const chainB = bkChain().map((r) => ({ ...r, tenant_id: T2, event_id: sfx(r.event_id), payload: { ...r.payload, event_id: sfx(r.event_id) }, depends_on: r.depends_on?.map(sfx) }))
    const w = world([...bkChain(), ...chainB, cancelRow({ ...cancelEvent, event_id: "inv_ord_syn_b:cancelled" }, { tenant_id: T2 })])
    const ids = (t: string) => w.rows.filter((r) => r.tenant_id === t).map((r) => r.status)
    const before2 = JSON.stringify(w.rows.filter((r) => r.tenant_id === T2))
    const r = await releaseHeldEvents(w.c, { reasons: [BOOKING_HOLD, CANCEL_HOLD], tenantId: T1 })
    expect(r.released).toBeGreaterThan(0)
    expect(ids(T1).every((x) => x === "pending")).toBe(true)
    expect(JSON.stringify(w.rows.filter((r) => r.tenant_id === T2))).toBe(before2)
  })

  it("a dependency that is held only in another tenant does not hold a row back, and is not released by it", async () => {
    const w = world([bookingRow(bkReceipt, { depends_on: [bkInvoice.event_id] }), bookingRow(bkInvoice, { tenant_id: T2 })])
    const r = await releaseHeldEvents(w.c, { reasons: [BOOKING_HOLD], tenantId: T1 })
    expect(r.event_ids).toEqual([bkReceipt.event_id])
    expect(w.by(bkInvoice.event_id)).toMatchObject({ tenant_id: T2, status: "held" })
  })

  it("only the named tenant is eligible-checked: tenant B being ineligible does not block tenant A", async () => {
    mockEligible.mockImplementation(async (_c: any, t: string) => ({ ok: t === T1 }))
    const w = world([bookingRow(bkInvoice), bookingRow({ ...bkReceipt, event_id: "pay_rec_syn_2:captured" }, { tenant_id: T2 })])
    const r = await releaseHeldEvents(w.c, { reasons: [BOOKING_HOLD] })
    expect(r.event_ids).toEqual([bkInvoice.event_id])
    expect(r.by_reason[BOOKING_HOLD].blocked_tenant).toBe(1)
  })

  it("two simultaneous releases move each row exactly once (held and skipped shapes), and only one call reports each row", async () => {
    const w = world([...bkChain(), cancelRow(cancelEvent)])
    const input = { reasons: [BOOKING_HOLD, CANCEL_HOLD], tenantId: T1 }
    const [a, b] = await Promise.all([releaseHeldEvents(w.c, input), releaseHeldEvents(w.c, input)])
    const all = [...a.event_ids, ...b.event_ids]
    expect(all.sort()).toEqual([bkInvoice.event_id, bkReceipt.event_id, bkReversal.event_id, cancelEvent.event_id].sort())   // each exactly once
    expect(new Set(all).size).toBe(all.length)
    expect(w.rows.every((x) => x.status === "pending")).toBe(true)
    expect(w.rows).toHaveLength(4)
  })

  it("replay is a no-op: no second outbox row, no new event id, no change to the released rows", async () => {
    const w = world([...bkChain(), cancelRow(cancelEvent)])
    await releaseHeldEvents(w.c, { reasons: [BOOKING_HOLD, CANCEL_HOLD] })
    const snapshot = JSON.stringify(w.rows)
    const again = await releaseHeldEvents(w.c, { reasons: [BOOKING_HOLD, CANCEL_HOLD] })
    expect(again).toMatchObject({ released: 0, event_ids: [] })
    expect(JSON.stringify(w.rows)).toBe(snapshot)
    expect(new Set(w.rows.map((r) => r.event_id)).size).toBe(w.rows.length)
  })

  it("nothing is released unless called: building and storing held rows is inert (no job, subscriber or hook calls the release)", () => {
    const root = path.join(__dirname, "..", "..", "..")
    const hits: string[] = []
    const walk = (d: string) => { for (const f of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, f.name)
      if (f.isDirectory()) { if (f.name !== "__tests__" && f.name !== "node_modules") walk(p) } else if (/\.ts$/.test(f.name) && /release-held/.test(fs.readFileSync(p, "utf8")) && !/erp[\\/]release-held\.ts$/.test(p)) hits.push(path.relative(root, p))
    } }
    walk(root)
    expect(hits).toEqual(["lib/foulad/capabilities/accounting.ts"])
  })
})

// ---------------------------------------------------------------------------------------------------------------------------------
// Inventory rows (#384 shapes, synthetic): releasable flag, no-event rows, explicit rebuild of pre-#384 rows, reversal after its original.
// ---------------------------------------------------------------------------------------------------------------------------------
import { heldInventoryRow } from "../erp/inventory-wire"
const NOT_DEPLOYED = "erp_not_deployed"
const NO_EVENT = "erp_no_event_for_movement"
const mv = (id: string, o: any = {}) => ({ movement_id: id, tenant_id: T1, type: "adjustment", reason: "correction", source_ref: "adj_syn_1", sku: "SYN-WIDGET", quantity: 3, stock_after: 10, effective_at: new Date("2026-12-01T10:00:00Z"), reverses: null, ...o })
const invRow = (m: any, o: any = {}) => {
  const h = heldInventoryRow(m)
  return { event_id: m.movement_id, tenant_id: m.tenant_id, type: h.type ?? "inventory.movement", status: "held", last_error_reason: h.last_error_reason,
    payload: h.payload ?? { event_id: m.movement_id, type: "inventory.movement", source_id: m.source_ref, held: h.last_error_reason },
    meta: { provisional_wire: !h.releasable, releasable: h.releasable, inventory_movement: { movement_id: m.movement_id } }, ...o }
}
const legacyRow = (m: any, o: any = {}) => ({ event_id: m.movement_id, tenant_id: m.tenant_id, type: "inventory.movement", status: "held", last_error_reason: "wire_unconfirmed",
  payload: { event_id: m.movement_id, type: "inventory.movement", source_id: m.source_ref, held: "wire_unconfirmed" }, meta: { provisional_wire: true, inventory_movement: { movement_id: m.movement_id } }, ...o })
const M1 = mv("mov_syn_00000001")
const MREV = mv("mov_syn_00000002", { reverses: M1.movement_id, source_ref: "rev_syn_1", quantity: -3 })
const MSALE = mv("mov_syn_00000003", { type: "sale", reason: "fulfilment" })

describe("inventory rows (synthetic)", () => {
  it("releases a releasable erp_not_deployed row (exact payload kept); dry run changes nothing", async () => {
    const w = world([invRow(M1)])
    const before = JSON.stringify(w.rows)
    expect((await releaseHeldEvents(w.c, { reasons: [NOT_DEPLOYED], dryRun: true })).event_ids).toEqual([M1.movement_id])
    expect(JSON.stringify(w.rows)).toBe(before)
    const r = await releaseHeldEvents(w.c, { reasons: [NOT_DEPLOYED] })
    expect(r.event_ids).toEqual([M1.movement_id])
    expect(w.rows[0]).toMatchObject({ status: "pending", last_error_reason: null })
    expect(w.rows[0].payload).toMatchObject({ type: "inventory.adjusted", event_id: M1.movement_id, sku: "SYN-WIDGET" })
  })

  it("never releases erp_no_event_for_movement rows: dry run reports them blocked, a real run records release_blocked", async () => {
    const w = world([invRow(MSALE)])
    expect(w.rows[0].last_error_reason).toBe(NO_EVENT)
    const dry = await releaseHeldEvents(w.c, { reasons: [NO_EVENT, NOT_DEPLOYED], dryRun: true })
    expect(dry.released).toBe(0)
    expect(dry.by_reason[NO_EVENT]).toMatchObject({ held: 1, released: 0, blocked_not_releasable: 1 })
    expect(w.rows[0].meta.release_blocked).toBeUndefined()
    const r = await releaseHeldEvents(w.c, { reasons: [NO_EVENT, NOT_DEPLOYED] })
    expect(r.released).toBe(0)
    expect(w.rows[0]).toMatchObject({ status: "held", last_error_reason: NO_EVENT })
    expect(w.rows[0].meta.release_blocked.detail).toBe(NO_EVENT)
  })

  it("an erp_not_deployed row whose meta.releasable is not true is rebuilt from the ledger, never shipped as is", async () => {
    const w = world([invRow(M1, { meta: { releasable: false, inventory_movement: {} } })])   // no ledger row: cannot be rebuilt
    const r = await releaseHeldEvents(w.c, { reasons: [NOT_DEPLOYED] })
    expect(r.released).toBe(0)
    expect(w.rows[0].status).toBe("held")
    expect(w.rows[0].meta.release_blocked.detail).toBe("ledger_movement_missing")
  })

  it("pre-#384 rows (wire_unconfirmed, stub payload) are rebuilt from the ledger inside the release, re-validated, then released", async () => {
    const w = world([legacyRow(M1)], [M1])
    const dry = await releaseHeldEvents(w.c, { reasons: ["wire_unconfirmed"], dryRun: true })
    expect(dry.event_ids).toEqual([M1.movement_id])
    expect(w.rows[0]).toMatchObject({ last_error_reason: "wire_unconfirmed", type: "inventory.movement" })   // dry run wrote nothing
    const r = await releaseHeldEvents(w.c, { reasons: ["wire_unconfirmed"], by: "usr_platform" })
    expect(r.event_ids).toEqual([M1.movement_id])
    expect(r.by_reason.wire_unconfirmed).toMatchObject({ held: 1, released: 1 })
    expect(w.rows[0]).toMatchObject({ status: "pending", type: "inventory.adjusted", last_error_reason: null })
    expect(w.rows[0].payload).toMatchObject({ type: "inventory.adjusted", sku: "SYN-WIDGET", quantity: 3 })
    expect(w.rows[0].meta).toMatchObject({ provisional_wire: false, releasable: true })
  })

  it("a legacy row whose movement the ERP has no event for is rebuilt to erp_no_event_for_movement and not released; a missing or foreign-tenant ledger row blocks", async () => {
    const w = world([legacyRow(MSALE), legacyRow(M1), legacyRow(MREV, { tenant_id: T2 })], [MSALE, M1, MREV])
    const r = await releaseHeldEvents(w.c, { reasons: ["wire_unconfirmed"] })
    expect(r.event_ids).toEqual([M1.movement_id])
    expect(w.by(MSALE.movement_id)).toMatchObject({ status: "held", last_error_reason: NO_EVENT })
    expect(w.by(MSALE.movement_id).meta.release_blocked.detail).toBe(NO_EVENT)
    expect(w.by(MREV.movement_id).status).toBe("held")   // ledger row belongs to tenant 1: never read for tenant 2
    expect(w.by(MREV.movement_id).meta.release_blocked.detail).toBe("ledger_movement_missing")
  })

  it("a reversal is released only after its original: held original released first in the same call, in order", async () => {
    const w = world([invRow(MREV, { depends_on: [] }), invRow(M1)])
    const r = await releaseHeldEvents(w.c, { reasons: [NOT_DEPLOYED] })
    expect(r.event_ids).toEqual([M1.movement_id, MREV.movement_id])
  })

  it("a reversal stays held (original_not_released) when its original is missing, not releasable, not named, failed or in another tenant", async () => {
    const cases: [string, any[]][] = [
      ["missing", []],
      ["no event", [invRow(M1, { last_error_reason: NO_EVENT, meta: { releasable: false, inventory_movement: {} } })]],
      ["other tenant", [invRow({ ...M1, tenant_id: T2 }, { status: "applied", last_error_reason: null })]],
      ["failed", [invRow(M1, { status: "failed", last_error_reason: "x" })]],
    ]
    for (const [, orig] of cases) {
      const w = world([invRow(MREV), ...orig])
      const r = await releaseHeldEvents(w.c, { reasons: [NOT_DEPLOYED], tenantId: T1 })
      expect(r.event_ids).toEqual([])
      expect(w.by(MREV.movement_id)).toMatchObject({ status: "held" })
      expect(w.by(MREV.movement_id).meta.release_blocked.detail).toBe("original_not_released")
      expect(r.blocked.map((b) => b.detail)).toContain("original_not_released")
    }
  })

  it("a reversal is released when its original is already pending or applied", async () => {
    for (const st of ["pending", "applied"]) {
      const w = world([invRow(MREV), invRow(M1, { status: st, last_error_reason: null })])
      expect((await releaseHeldEvents(w.c, { reasons: [NOT_DEPLOYED] })).event_ids).toEqual([MREV.movement_id])
    }
  })

  it("a reversal whose original is held but whose reason was not named stays held", async () => {
    const w = world([invRow(MREV), invRow(M1, { last_error_reason: "wire_unconfirmed" })], [M1])
    const r = await releaseHeldEvents(w.c, { reasons: [NOT_DEPLOYED] })
    expect(r.released).toBe(0)
    expect(w.by(MREV.movement_id).meta.release_blocked.detail).toBe("original_not_released")
  })

  it("tenant isolation and concurrency for inventory rows: tenant 2 untouched, two simultaneous calls release once", async () => {
    const other = mv("mov_syn_0000000b", { tenant_id: T2 })
    const w = world([invRow(M1), invRow(MREV), invRow(other)])
    const before2 = JSON.stringify(w.rows.filter((r) => r.tenant_id === T2))
    const input = { reasons: [NOT_DEPLOYED], tenantId: T1 }
    const [a, b] = await Promise.all([releaseHeldEvents(w.c, input), releaseHeldEvents(w.c, input)])
    const all = [...a.event_ids, ...b.event_ids]
    expect(all.sort()).toEqual([M1.movement_id, MREV.movement_id].sort())
    expect(JSON.stringify(w.rows.filter((r) => r.tenant_id === T2))).toBe(before2)
    expect((await releaseHeldEvents(w.c, input)).released).toBe(0)
    expect(w.rows).toHaveLength(3)
  })
})
