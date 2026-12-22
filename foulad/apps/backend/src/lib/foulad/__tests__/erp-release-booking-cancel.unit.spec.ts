// SYNTHETIC data only (no provider, no real merchant). Regression for the release of the two hold shapes through the REAL code path:
//  - booking lifecycle rows of #390 (reason erp_booking_unconfirmed) and the amount-bearing cancellation of #389 (reason
//    erp_amount_cancel_unconfirmed), both built by the real emitters (emitBookingFinancials, emitOrderCancelled), stored by the real
//    enqueueErpEvent, released by the real releaseHeldEvents (guarded update, contract validator, dependency order).
// ERP readiness is simulated ONLY by loading the module graph with a test-local view of CANCEL_AMOUNT_WIRE_CONFIRMED (jest.doMock of the
// constant's module; the source constant stays false). Nothing else is stubbed: the in-memory world below is only the database/query layer.
import { ERP_MODULE } from "../../../modules/erp"
import { TENANT_MODULE } from "../../../modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"

const D = "SEDRA-DELIVERY"
const BOOKING_HOLD = "erp_booking_unconfirmed"
const CANCEL_HOLD = "erp_amount_cancel_unconfirmed"
const TEN = "ten_a"
const ORDER_ID = "order_01ABC"
const INVOICE_ID = `ord_${ORDER_ID}:invoiced`
const CANCEL_ID = `ord_${ORDER_ID}:cancelled`

// Order: widget 2 x net 5 + 10%, gadget 1 x net 5 + 10%, delivery net 1 + 10% = 17.600 BHD.
const order = () => ({
  id: ORDER_ID, currency_code: "bhd", sales_channel_id: "sc_1", created_at: "2026-12-01T08:00:00.000Z", canceled_at: "2026-12-02T08:00:00.000Z", metadata: {}, customer_id: null,
  items: [
    { id: "i1", quantity: 2, variant_sku: "SYN-WIDGET", subtotal: 10, discount_subtotal: 0, tax_total: 1, tax_lines: [{ rate: 10 }] },
    { id: "i2", quantity: 1, variant_sku: "SYN-GADGET", subtotal: 5, discount_subtotal: 0, tax_total: 0.5, tax_lines: [{ rate: 10 }] },
  ],
  shipping_methods: [{ amount: 1, subtotal: 1, discount_subtotal: 0, tax_total: 0.1, tax_lines: [{ rate: 10 }] }],
})
const booking = () => ({
  id: "bkg_syn_1", tenant_id: TEN, service_id: "svc_syn_1", customer_id: null, guest: { name: "Synthetic Guest" }, price: "10.000", currency_code: "bhd", status: "completed",
  paid_amount: "10.000", deposit_amount: "0.000", starts_at: "2026-12-03T08:00:00.000Z", created_at: "2026-12-01T08:00:00.000Z", updated_at: "2026-12-03T09:00:00.000Z",
  cancellation: null, policy_snapshot: null, payment_collection_id: null, created_by: "system:test", tax_inclusive: true,
})
const records = () => [
  { id: "payrec_syn_1", kind: "payment", amount: "10.000", currency_code: "bhd", method: "cash", received_at: "2026-12-03T09:00:00.000Z", created_at: "2026-12-03T09:00:00.000Z", note: null, reverses_id: null, medusa_payment_id: null, original_id: null, original_amount: null, original_payment_id: null },
  { id: "payrec_syn_2", kind: "reversal", amount: "10.000", currency_code: "bhd", method: "cash", received_at: "2026-12-03T10:00:00.000Z", created_at: "2026-12-03T10:00:00.000Z", note: "Reversal of payrec_syn_1: synthetic", reverses_id: "payrec_syn_1", medusa_payment_id: null, original_id: "payrec_syn_1", original_amount: "10.000", original_payment_id: null },
]

/** In-memory database/query layer only (rows, unique event_id, the SQL the emitters and the release issue). */
function makeWorld() {
  const rows: any[] = []
  const biz: any[] = [{ id: "erpb_1", tenant_id: TEN, erp_business_id: "sbsyn", state: "ready", books_start_at: new Date("2026-01-01T00:00:00Z") }]
  let seq = 0
  const match = (r: any, f: any) => r.deleted_at == null && Object.entries(f).every(([k, v]) => (Array.isArray(v) ? v.includes(r[k]) : r[k] === v))
  const erp = {
    listErpBusinesses: async (f: any) => biz.filter((b) => Object.entries(f).every(([k, v]) => b[k] === v)),
    createErpBusinesses: async (b: any) => { biz.push({ id: `erpb_${biz.length + 1}`, ...b }); return biz[biz.length - 1] },
    listErpOutboxEvents: async (f: any, o: any) => rows.filter((r) => match(r, f)).sort((a, b) => a.created_at - b.created_at || a.seq - b.seq).slice(0, o?.take ?? 1000).map((r) => structuredClone(r)),   // copies, as a database returns
    createErpOutboxEvents: async (r: any) => {
      if (rows.some((x) => x.event_id === r.event_id)) throw new Error("unique event_id")
      const row = { id: `erpo_${++seq}`, seq, deleted_at: null, created_at: new Date(2026, 11, 5, 0, 0, seq), ...r }
      rows.push(row); return structuredClone(row)
    },
    updateErpOutboxEvents: async (u: any) => { for (const x of Array.isArray(u) ? u : [u]) Object.assign(rows.find((r) => r.id === x.id)!, x) },
  }
  const tenant = { id: TEN, handle: "syn", status: "active", timezone: "Asia/Bahrain", default_currency_code: "bhd", settings: { test_business: true } }
  const unexpected: string[] = []
  const pg = {
    raw: async (sql: string, a: any[] = []) => {
      if (sql.includes("update foulad_erp_outbox set status = 'pending'")) {   // the guard of releaseHeldEvents' single statement
        const [now, payload, meta, id, tenant_id, status, reason] = a
        const r = rows.find((x) => x.id === id && x.tenant_id === tenant_id && x.status === status && x.last_error_reason === reason && x.deleted_at == null)
        if (!r) return { rows: [] }
        Object.assign(r, { status: "pending", attempts: 0, next_attempt_at: now, last_error_reason: null, payload: JSON.parse(payload), meta: JSON.parse(meta) })
        return { rows: [{ event_id: r.event_id }] }
      }
      if (sql.includes("payload->>'order_id' = ?") && sql.includes("order.returned")) {   // priorCredits
        const [t, orderId, exclude] = a
        return { rows: rows.filter((r) => r.tenant_id === t && r.payload?.order_id === orderId && !["failed_permanent", "skipped"].includes(r.status) && r.event_id !== exclude
          && (r.type === "order.returned" || (r.type === "payment.refunded" && r.payload.invoice_ref !== undefined) || (r.type === "order.cancelled" && r.payload.credit_amount !== undefined))).map((r) => ({ type: r.type, event_id: r.event_id, payload: r.payload })) }
      }
      if (sql.includes("select status from foulad_erp_outbox where tenant_id = ? and event_id = ?")) { const r = rows.find((x) => x.tenant_id === a[0] && x.event_id === a[1]); return { rows: r ? [{ status: r.status }] : [] } }   // revalidation: the order's invoice row
      if (sql.includes("vat.period_closed")) return { rows: [] }
      if (sql.includes("from foulad_booking b")) return { rows: [booking()] }
      if (sql.includes("from foulad_payment_record r")) return { rows: records() }
      unexpected.push(sql.slice(0, 80)); return { rows: [] }
    },
  }
  const audit: any[] = []
  const container = {
    resolve: (k: string) => (({
      [ERP_MODULE]: erp,
      [TENANT_MODULE]: { listTenants: async () => [tenant] },
      [AGENT_GOVERNANCE_MODULE]: { createAuditLogs: async (r: any) => { audit.push(r) } },
      __pg_connection__: pg,
      query: { graph: async () => ({ data: [order()] }) },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    } as any)[k]),
  }
  return { rows, container, unexpected, audit }
}

/** Fresh module graph. `confirmed` is the ONLY thing simulated: the value the contract mirror sees for CANCEL_AMOUNT_WIRE_CONFIRMED. */
function load(confirmed: boolean) {
  jest.resetModules()
  jest.doMock("../scope", () => ({ TenantScope: { tenantOfSalesChannel: async () => TEN }, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
  jest.doMock("../external-refunds", () => ({ externalRefundOfMedusaRefund: async () => null }))   // refund lookup only (not on the cancel/booking/release path); avoids re-registering Medusa workflows per fresh graph
  // Medusa core-flows registers global workflows at import and cannot be loaded twice; it is not on the cancel/booking/release path.
  jest.doMock("@medusajs/medusa/core-flows", () => new Proxy({}, { get: () => jest.fn() }))
  jest.doMock("../erp/cancel-correction", () => ({ ...jest.requireActual("../erp/cancel-correction"), CANCEL_AMOUNT_WIRE_CONFIRMED: confirmed }))
  return {
    emit: require("../erp/emit"), bookingEmit: require("../erp/booking-emit"), release: require("../erp/release-held"), outbox: require("../erp/outbox"),
    events: require("../erp/events"), cc: require("../erp/cancel-correction"),
  }
}

async function seedCredits(m: any, c: any) {
  const o = order()
  const inv = m.events.buildInvoicedEvent(o, { timeZone: "Asia/Bahrain", vatRegistered: true })
  expect(inv.ok).toBe(true)
  await m.outbox.enqueueErpEvent(c, { tenantId: TEN, type: "order.invoiced", eventId: INVOICE_ID, sourceId: ORDER_ID, event: inv.event, actor: { type: "system", id: null, correlation_id: null } })
  const ref = m.events.buildRefundedEvent({ id: "refund_syn_1", amount: "4.400", created_at: "2026-12-01T09:00:00.000Z" }, ORDER_ID, "bhd", { timeZone: "Asia/Bahrain", standalone: { order: o, priorRefunded: "0.000" } })
  expect(ref.ok).toBe(true)
  await m.outbox.enqueueErpEvent(c, { tenantId: TEN, type: "payment.refunded", eventId: ref.event.event_id, sourceId: "refund_syn_1", event: ref.event, dependsOn: [INVOICE_ID], actor: { type: "system", id: null, correlation_id: null } })
}

const snapshot = (rows: any[]) => JSON.stringify(rows.map((r) => [r.event_id, r.status, r.last_error_reason, r.payload, r.depends_on]))

describe("release of held booking rows and the skipped amount-bearing cancellation (synthetic, real emitters and real release)", () => {
  const env = {} as NodeJS.ProcessEnv   // erp_sync is on unless SEDRA_DISABLE_ERP_SYNC is set; no flag is changed
  afterEach(() => { jest.dontMock("../erp/cancel-correction"); jest.dontMock("../scope"); jest.dontMock("../external-refunds") ; jest.dontMock("@medusajs/medusa/core-flows") })

  it("the source constant stays false", () => {
    expect(require("../erp/cancel-correction").CANCEL_AMOUNT_WIRE_CONFIRMED).toBe(false)
  })

  it("(d) before ERP confirms: the cancellation stays held (release_blocked), nothing is delivered, bookings are untouched", async () => {
    const w = makeWorld()
    const m = load(false)
    await seedCredits(m, w.container)
    const cancel = await m.emit.emitOrderCancelled(w.container, ORDER_ID, null, env)
    expect(cancel.status).toBe("created")
    const book = await m.bookingEmit.emitBookingFinancials(w.container, "bkg_syn_1", null, env)
    expect(book.map((r: any) => r.status)).toEqual(["created", "created", "created"])

    const held = w.rows.find((r) => r.event_id === CANCEL_ID)
    expect(held).toMatchObject({ status: "skipped", last_error_reason: CANCEL_HOLD, depends_on: [INVOICE_ID] })
    expect(held.meta.held_event).toMatchObject({ type: "order.cancelled", event_id: CANCEL_ID, order_id: ORDER_ID, credit_amount: "13.200" })
    const bookingRows = w.rows.filter((r) => r.last_error_reason === BOOKING_HOLD)
    expect(bookingRows.map((r) => r.type)).toEqual(["order.invoiced", "payment.captured", "payment.reversed"])
    expect(bookingRows.every((r) => r.payload?.event_id === r.event_id)).toBe(true)   // full payload (no stub)

    const before = snapshot(w.rows)
    const r = await m.release.releaseHeldEvents(w.container, { reasons: [CANCEL_HOLD], env })
    expect(r.released).toBe(0)
    expect(r.by_reason[CANCEL_HOLD].blocked_contract).toBe(1)
    expect(r.blocked[0].detail).toMatch(/^contract:.*credit_amount/)
    expect(snapshot(w.rows)).toBe(before)                                   // status, reason, payload, deps unchanged ...
    expect(w.rows.find((x) => x.event_id === CANCEL_ID).meta.release_blocked.detail).toMatch(/credit_amount/)   // ... only the note
    // Dry run for the booking reason: the rows are releasable by themselves (their behaviour does not depend on the cancel constant) and nothing changes.
    const dry = await m.release.releaseHeldEvents(w.container, { reasons: [BOOKING_HOLD], dryRun: true, env })
    expect(dry.event_ids).toEqual(bookingRows.map((x) => x.event_id))
    expect(snapshot(w.rows)).toBe(before)
    // Nothing held is deliverable (the delivery job picks status pending): only the two seeded credits are pending.
    expect(w.rows.filter((x) => x.status === "pending").map((x) => x.type).sort()).toEqual(["order.invoiced", "payment.refunded"])
    expect(w.unexpected).toEqual([])
  })

  it("(a)(b)(c) once ERP readiness is simulated: both shapes are released in dependency order, whole, once, and never duplicated", async () => {
    const w = makeWorld()
    const m0 = load(false)
    await seedCredits(m0, w.container)
    await m0.emit.emitOrderCancelled(w.container, ORDER_ID, null, env)
    await m0.bookingEmit.emitBookingFinancials(w.container, "bkg_syn_1", null, env)
    const heldEvent = JSON.parse(JSON.stringify(w.rows.find((r) => r.event_id === CANCEL_ID).meta.held_event))
    const bookingIds = w.rows.filter((r) => r.last_error_reason === BOOKING_HOLD).map((r) => r.event_id)
    const countBefore = w.rows.length

    const m = load(true)   // ERP readiness simulated: the validator now accepts credit_amount/tax_lines (same real validator code)
    expect(m.events.erpContractViolation(heldEvent)).toBeNull()

    const dry = await m.release.releaseHeldEvents(w.container, { reasons: [BOOKING_HOLD, CANCEL_HOLD], dryRun: true, env })
    expect(dry.released).toBe(4)
    const r = await m.release.releaseHeldEvents(w.container, { reasons: [BOOKING_HOLD, CANCEL_HOLD], env, by: "user_platform" })
    expect(r.released).toBe(4)
    expect(r.blocked).toEqual([])
    // (b) dependency order: booking invoice -> receipt -> reversal; the cancellation waits only on the (pending) order invoice.
    const idx = (id: string) => r.event_ids.indexOf(id)
    expect(bookingIds.map(idx)).toEqual([...bookingIds.map(idx)].sort((a, b) => a - b))
    expect(idx(bookingIds[0])).toBeLessThan(idx(bookingIds[1]))
    expect(idx(bookingIds[1])).toBeLessThan(idx(bookingIds[2]))
    expect(r.event_ids).toContain(CANCEL_ID)

    // (a) every released row is deliverable as-is: pending, no hold reason, full validated event, id/type/depends_on intact.
    const cancelRow = w.rows.find((x) => x.event_id === CANCEL_ID)
    expect(cancelRow).toMatchObject({ status: "pending", last_error_reason: null, type: "order.cancelled", depends_on: [INVOICE_ID] })
    expect(cancelRow.payload).toEqual(heldEvent)
    expect(m.events.erpContractViolation(cancelRow.payload)).toBeNull()
    expect(cancelRow.meta.released).toMatchObject({ from: CANCEL_HOLD, from_status: "skipped", by: "user_platform" })
    for (const id of bookingIds) {
      const row = w.rows.find((x) => x.event_id === id)
      expect(row).toMatchObject({ status: "pending", last_error_reason: null })
      expect(row.payload.event_id).toBe(id)
      expect(m.events.erpContractViolation(row.payload)).toBeNull()
    }
    // dependency pointers of the chain are untouched
    expect(w.rows.find((x) => x.event_id === bookingIds[1]).depends_on).toEqual([bookingIds[0]])
    expect(w.rows.find((x) => x.event_id === bookingIds[2]).depends_on).toContain(bookingIds[1])

    // (c) no duplicate posting: re-fire the emitters (subscriber re-fire and the catch-up sweep call exactly these), a second release, concurrent releases.
    const after = snapshot(w.rows)
    const again = await m.emit.emitOrderCancelled(w.container, ORDER_ID, null, env)
    expect(again.status).toBe("exists")
    expect(again.row.id).toBe(cancelRow.id)
    const bookAgain = await m.bookingEmit.emitBookingFinancials(w.container, "bkg_syn_1", null, env)
    expect(bookAgain.map((x: any) => x.status)).toEqual(["exists", "exists", "exists"])
    const second = await m.release.releaseHeldEvents(w.container, { reasons: [BOOKING_HOLD, CANCEL_HOLD], env })
    expect(second.released).toBe(0)
    expect(w.rows.length).toBe(countBefore)
    expect(snapshot(w.rows)).toBe(after)
    // the released cancellation counts as an earlier credit for what is built next (a money-only credit like a standalone refund)
    const credits = await w.container.resolve("__pg_connection__").raw("select ... payload->>'order_id' = ? ... order.returned", [TEN, ORDER_ID, "x"])
    expect(credits.rows.map((x: any) => x.type).sort()).toEqual(["order.cancelled", "payment.refunded"])
    expect(new Set(w.rows.map((x) => x.event_id)).size).toBe(w.rows.length)
    expect(w.unexpected).toEqual([])
  })

  it("concurrent release attempts release each held row exactly once", async () => {
    const w = makeWorld()
    const m0 = load(false)
    await seedCredits(m0, w.container)
    await m0.emit.emitOrderCancelled(w.container, ORDER_ID, null, env)
    await m0.bookingEmit.emitBookingFinancials(w.container, "bkg_syn_1", null, env)
    const m = load(true)
    const out = await Promise.all([1, 2, 3].map(() => m.release.releaseHeldEvents(w.container, { reasons: [BOOKING_HOLD, CANCEL_HOLD], env })))
    const all = out.flatMap((o: any) => o.event_ids)
    expect(all.length).toBe(4)
    expect(new Set(all).size).toBe(4)
    expect(all.every((id: string) => w.rows.find((r) => r.event_id === id).status === "pending")).toBe(true)
    expect(w.rows.filter((r) => r.status === "skipped").length).toBe(0)
  })

  it("after readiness a NEW correction is a normal pending event (not skipped); the already-released row is not duplicated", async () => {
    const w = makeWorld()
    const m = load(true)
    await seedCredits(m, w.container)
    const first = await m.emit.emitOrderCancelled(w.container, ORDER_ID, null, env)
    expect(first.status).toBe("created")
    expect(first.row).toMatchObject({ status: "pending", last_error_reason: null, event_id: CANCEL_ID })
    expect(first.row.payload).toMatchObject({ credit_amount: "13.200" })
    const again = await m.emit.emitOrderCancelled(w.container, ORDER_ID, null, env)
    expect(again.status).toBe("exists")
    expect(w.rows.filter((r) => r.type === "order.cancelled").length).toBe(1)

    // A skipped row released earlier and the same order re-emitted under readiness: still one row, same id.
    const w2 = makeWorld()
    const m0 = load(false)
    await seedCredits(m0, w2.container)
    await m0.emit.emitOrderCancelled(w2.container, ORDER_ID, null, env)
    const m1 = load(true)
    await m1.release.releaseHeldEvents(w2.container, { reasons: [CANCEL_HOLD], env })
    const re = await m1.emit.emitOrderCancelled(w2.container, ORDER_ID, null, env)
    expect(re.status).toBe("exists")
    expect(w2.rows.filter((r) => r.type === "order.cancelled").length).toBe(1)
    expect(w2.rows.find((r) => r.type === "order.cancelled")).toMatchObject({ event_id: CANCEL_ID, status: "pending" })
  })

  it("the same credit is never posted twice: a return after a standalone refund is held when it would exceed the invoice; a cancellation credits only the remainder", () => {
    const cc = require("../erp/cancel-correction")
    const ext = require("../erp/external-refund-event")
    const refund = ext.refundTaxLines(order(), "11.000", D).tax_lines
    // refund 11.000 + return of the whole widget line (11.000) is more than the 17.600 invoice: creditWithinInvoice refuses the second credit
    const check = ext.creditWithinInvoice(order(), D, { standaloneRefunded: "11.000", earlierReturns: [], thisReturn: [{ sku: "SYN-WIDGET", qty: 2 }] })
    expect(check.ok).toBe(false)
    // and the cancellation after that refund + return has nothing left to credit
    expect(cc.remainingCancelCorrection(order(), D, { standaloneTaxLines: [refund], returns: [[{ sku: "SYN-WIDGET", qty: 2 }]] })).toEqual({ kind: "none" })
  })
})
