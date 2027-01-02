// SYNTHETIC data only (no provider, no real merchant). Regression for the release path of #400 (approval-gated, allowlisted, digest-bound,
// revalidated at release) over the two hold shapes, through the REAL code:
//  - booking lifecycle rows of #390 (reason erp_booking_unconfirmed) and the amount-bearing cancellation of #389 (a normal `held` row,
//    reason erp_amount_cancel_unconfirmed, exact event in payload), built by the real emitters (emitBookingFinancials, emitOrderCancelled),
//    stored by the real enqueueErpEvent, released only by the real releaseHeldEvents (allowlist, rowRefusal, contract validator, dependency
//    order, revalidation, digest, guarded update).
// ERP readiness is simulated ONLY by loading the module graph with a test-local view of CANCEL_AMOUNT_WIRE_CONFIRMED (jest.doMock of the
// constant's module; the source constant stays false and the real release logic is not bypassed). The in-memory world below is only the
// database/query layer (the real PostgreSQL run is integration-tests/http/erp-release-revalidate.spec.ts and erp-cancel-held-release.spec.ts).
// Skipped rows (pre_ledger, reconciliation_required, closed_period, the old #389 stub shape) are never releasable here.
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

const afterOf = (sql: string, a: any[]) => (sql.includes("(created_at, id) >") ? { at: new Date(a[a.length - 2]).getTime(), id: String(a[a.length - 1]) } : null)
const laterHeld = (r: any, after: { at: number; id: string } | null) => !!after && r.status === "held" && (new Date(r.created_at).getTime() > after.at || (new Date(r.created_at).getTime() === after.at && r.id > after.id))

/** In-memory database/query layer only (rows, unique event_id, the SQL the emitters and the release issue; transactions are serialised like row locks). */
function makeWorld() {
  const rows: any[] = []
  const biz: any[] = [{ id: "erpb_1", tenant_id: TEN, erp_business_id: "sbsyn", state: "ready", books_start_at: new Date("2026-01-01T00:00:00Z") }]
  let seq = 0
  const match = (r: any, f: any) => r.deleted_at == null && Object.entries(f).every(([k, v]) => (Array.isArray(v) ? v.includes(r[k]) : r[k] === v))
  const erp = {
    listErpBusinesses: async (f: any) => biz.filter((b) => Object.entries(f).every(([k, v]) => b[k] === v)),
    createErpBusinesses: async (b: any) => { biz.push({ id: `erpb_${biz.length + 1}`, ...b }); return biz[biz.length - 1] },
    listErpOutboxEvents: async (f: any, o: any) => { await Promise.resolve(); return rows.filter((r) => match(r, f)).sort((a, b) => a.created_at - b.created_at || a.seq - b.seq).slice(o?.skip ?? 0, (o?.skip ?? 0) + (o?.take ?? 1000)).map((r) => structuredClone(r)) },   // copies, as a database returns
    createErpOutboxEvents: async (r: any) => {
      if (rows.some((x) => x.event_id === r.event_id)) throw new Error("unique event_id")
      const row = { id: `erpo_${++seq}`, seq, deleted_at: null, created_at: new Date(2026, 11, 5, 0, 0, seq), ...r }
      rows.push(row); return structuredClone(row)
    },
    updateErpOutboxEvents: async (u: any) => { for (const x of Array.isArray(u) ? u : [u]) Object.assign(rows.find((r) => r.id === x.id)!, x) },
  }
  const tenant = { id: TEN, handle: "syn", status: "active", timezone: "Asia/Bahrain", default_currency_code: "bhd", settings: { test_business: true } }
  const unexpected: string[] = []
  const sqls: string[] = []
  const raw = async (sql: string, a: any[] = []) => {
    await Promise.resolve()
    sqls.push(sql)
    // #409 order credit lock (order-credit-lock.ts), taken on the handler's transaction: the owners of the bound rows, then the lock statements.
    if (sql.includes("select current_setting('lock_timeout')")) return { rows: [{ v: "0" }] }
    if (sql.includes("set_config('lock_timeout'") || sql.includes("pg_advisory_xact_lock")) return { rows: [] }
    if (sql.includes("select distinct payload->>'order_id' as order_id")) return { rows: [...new Set(rows.filter((r) => r.tenant_id === a[0] && a.slice(1).includes(r.event_id)).map((r) => r.payload?.order_id ?? null))].map((order_id) => ({ order_id })) }
    if (/for update/.test(sql)) return { rows: [] }
    if (sql.includes("update foulad_erp_outbox set status = 'pending'")) {   // the guard of releaseHeldEvents' single statement
      const [now, , meta, id, tenant_id, reason, type, payload] = a
      const r = rows.find((x) => x.id === id && x.tenant_id === tenant_id && x.status === "held" && x.last_error_reason === reason && x.type === type && JSON.stringify(x.payload) === payload && x.deleted_at == null)
      if (!r) return { rows: [] }
      Object.assign(r, { status: "pending", attempts: 0, next_attempt_at: now, last_error_reason: null, meta: JSON.parse(meta) })   // never the payload
      return { rows: [{ event_id: r.event_id }] }
    }
    if (sql.includes("jsonb_exists(payload, 'date')")) {   // return-cap: a stored FULL cancellation credit note (no credit_amount, built event with a date)
      const after = afterOf(sql, a)
      const [t, orderId, ...exclude] = after ? a.slice(0, -2) : a
      return { rows: rows.filter((r) => r.tenant_id === t && r.payload?.order_id === orderId && r.type === "order.cancelled" && !["failed_permanent", "skipped"].includes(r.status) && r.last_error_reason !== "cancel_remainder_uncredited"
        && r.payload.credit_amount === undefined && r.payload.date !== undefined && !exclude.includes(r.event_id) && !laterHeld(r, after)).map(() => ({ "?column?": 1 })) }
    }
    if (sql.includes("payload->>'order_id' = ?") && sql.includes("order.returned")) {   // priorCredits
      const after = afterOf(sql, a)
      const [t, orderId, ...exclude] = after ? a.slice(0, -2) : a
      return { rows: rows.filter((r) => r.tenant_id === t && r.payload?.order_id === orderId && !["failed_permanent", "skipped"].includes(r.status) && !exclude.includes(r.event_id) && !laterHeld(r, after)
        && (r.type === "order.returned" || (r.type === "payment.refunded" && r.payload.invoice_ref !== undefined) || (r.type === "order.cancelled" && r.payload.credit_amount !== undefined))).map((r) => ({ type: r.type, event_id: r.event_id, payload: r.payload })) }
    }
    if (sql.includes("select status from foulad_erp_outbox where tenant_id = ? and event_id = ?")) { const r = rows.find((x) => x.tenant_id === a[0] && x.event_id === a[1]); return { rows: r ? [{ status: r.status }] : [] } }   // revalidation: the order's invoice row
    if (sql.includes("vat.period_closed")) return { rows: [] }
    if (sql.includes("from order_shipping where order_id = ?")) return { rows: [] }   // return-cap: no return shipping method on these orders
    if (sql.includes("expected_invoice_total")) return { rows: [] }   // return-cap: the invoice row carries no total, the order's own lines are the basis
    if (sql.includes("from foulad_booking b")) return { rows: [booking()] }
    if (sql.includes("from foulad_booking_event")) return { rows: [{ created_at: booking().updated_at }] }   // the booking's own status transition (#412: accounting dates come from it, never from "now")
    if (sql.includes("from foulad_payment_record r")) return { rows: records() }
    if (sql.includes("from order_shipping")) return { rows: [] } // no return shipping method on these synthetic orders
    unexpected.push(sql.slice(0, 80)); return { rows: [] }
  }
  let chain: Promise<unknown> = Promise.resolve()
  const pg = { raw, transaction: (fn: any) => { const run = chain.then(() => fn({ raw })); chain = run.catch(() => undefined); return run } }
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
  return { rows, container, unexpected, audit, sqls }
}

/** Fresh module graph. `confirmed` is the ONLY thing simulated: the value the contract mirror and the release gate see for CANCEL_AMOUNT_WIRE_CONFIRMED. */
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

const snapshot = (rows: any[]) => JSON.stringify(rows.map((r) => [r.event_id, r.status, r.last_error_reason, r.payload, r.depends_on, r.meta]))
const PAIR = `${CANCEL_HOLD}:order.cancelled`


describe("release of the held booking rows and the held amount-bearing cancellation through #400's release path (synthetic, real emitters and real release)", () => {
  const envOf = (allow?: string): NodeJS.ProcessEnv => ({ ...(allow ? { SEDRA_ERP_RELEASE_HELD_ALLOWLIST: allow } : {}) })   // erp_sync is on unless SEDRA_DISABLE_ERP_SYNC is set; no flag is changed
  const EMIT = {} as NodeJS.ProcessEnv
  afterEach(() => { jest.dontMock("../erp/cancel-correction"); jest.dontMock("../scope"); jest.dontMock("../external-refunds"); jest.dontMock("@medusajs/medusa/core-flows") })

  /** Hold both shapes with the real emitters while ERP has not confirmed (constant false). */
  async function held() {
    const w = makeWorld()
    const m0 = load(false)
    await seedCredits(m0, w.container)
    expect((await m0.emit.emitOrderCancelled(w.container, ORDER_ID, null, EMIT)).status).toBe("created")
    expect((await m0.bookingEmit.emitBookingFinancials(w.container, "bkg_syn_1", null, EMIT)).map((r: any) => r.status)).toEqual(["created", "created", "created"])
    return w
  }
  /** The two real steps of the capability: preview (dry run, discovery) then the execution bound to exactly its ids and digest. */
  const preview = (m: any, w: any, o: any = {}) => m.release.releaseHeldEvents(w.container, { tenantId: TEN, reasons: [CANCEL_HOLD], dryRun: true, env: envOf(PAIR), ...o })
  const execute = (m: any, w: any, pv: any, o: any = {}) => m.release.releaseHeldEvents(w.container, { tenantId: TEN, reasons: [CANCEL_HOLD], eventIds: pv.event_ids, digest: pv.digest, env: envOf(PAIR), by: "user_platform", ...o })

  it("the source constant stays false", () => {
    expect(require("../erp/cancel-correction").CANCEL_AMOUNT_WIRE_CONFIRMED).toBe(false)
  })

  it("both shapes are stored `held` with the full event in payload (no stub, no skipped row, no side copy); nothing is deliverable", async () => {
    const w = await held()
    const cancel = w.rows.find((r) => r.event_id === CANCEL_ID)
    expect(cancel).toMatchObject({ status: "held", last_error_reason: CANCEL_HOLD, type: "order.cancelled", depends_on: [INVOICE_ID] })
    expect(cancel.payload).toMatchObject({ type: "order.cancelled", event_id: CANCEL_ID, order_id: ORDER_ID, credit_amount: "13.200" })
    expect(cancel.payload.tax_lines).toBeDefined()
    expect(JSON.stringify(cancel.meta ?? {})).not.toMatch(/held_event/)
    const bookingRows = w.rows.filter((r) => r.last_error_reason === BOOKING_HOLD)
    expect(bookingRows.map((r) => r.type)).toEqual(["order.invoiced", "payment.captured", "payment.reversed"])
    expect(bookingRows.every((r) => r.status === "held" && r.payload?.event_id === r.event_id)).toBe(true)
    expect(w.rows.some((r) => r.status === "skipped")).toBe(false)
    // The delivery job picks only pending: the two seeded credits; nothing held.
    expect(w.rows.filter((x) => x.status === "pending").map((x) => x.type).sort()).toEqual(["order.invoiced", "payment.refunded"])
    expect(w.unexpected).toEqual([])
  })

  it("OFF by default: allowlist unset -> the preview and the handler refuse (release_allowlist_empty) for BOTH shapes; no row changes", async () => {
    const w = await held()
    const m = load(true)   // even with ERP readiness simulated
    const before = snapshot(w.rows)
    for (const reasons of [[CANCEL_HOLD], [BOOKING_HOLD], [CANCEL_HOLD, BOOKING_HOLD]]) {
      await expect(m.release.releaseHeldEvents(w.container, { tenantId: TEN, reasons, dryRun: true, env: envOf() })).rejects.toMatchObject({ details: { reason: "release_allowlist_empty" } })
      await expect(m.release.releaseHeldEvents(w.container, { tenantId: TEN, reasons, eventIds: [CANCEL_ID], digest: "a".repeat(64), env: envOf() })).rejects.toMatchObject({ details: { reason: "release_allowlist_empty" } })
    }
    // Naming the reason alone (no type) allowlists nothing, and an unknown reason is dropped.
    await expect(m.release.releaseHeldEvents(w.container, { tenantId: TEN, reasons: [CANCEL_HOLD], dryRun: true, env: envOf(CANCEL_HOLD) })).rejects.toMatchObject({ details: { reason: "release_allowlist_empty" } })
    expect(snapshot(w.rows)).toBe(before)
  })

  it("while the wire constant is false the allowlisted cancellation stays held with a clear reason (cancel_amount_wire_unconfirmed): never released, never rewritten", async () => {
    const w = await held()
    const m = load(false)
    const before = snapshot(w.rows)
    const pv = await preview(m, w)
    expect(pv.event_ids).toEqual([])
    expect(pv.blocked).toEqual([{ event_id: CANCEL_ID, reason: CANCEL_HOLD, detail: "cancel_amount_wire_unconfirmed" }])
    // Binding the id explicitly changes nothing: the release set is empty, so the call is refused as drift.
    await expect(execute(m, w, { event_ids: [CANCEL_ID], digest: pv.digest })).rejects.toMatchObject({ details: { reason: "release_set_changed" } })
    expect(snapshot(w.rows)).toBe(before)
  })

  it("booking rows (#390) are not released by a cancellation release: an allowlist that does not name their reason leaves them held, and they are never part of the cancellation's set", async () => {
    const w = await held()
    const m = load(true)
    const before = snapshot(w.rows)
    await expect(m.release.releaseHeldEvents(w.container, { tenantId: TEN, reasons: [BOOKING_HOLD], dryRun: true, env: envOf(PAIR) })).rejects.toMatchObject({ details: { reason: "release_not_allowlisted" } })
    const pv = await preview(m, w)
    expect(pv.event_ids).toEqual([CANCEL_ID])                                   // the cancellation only
    const out = await execute(m, w, pv)
    expect(out.event_ids).toEqual([CANCEL_ID])
    for (const r of w.rows.filter((x) => x.last_error_reason === BOOKING_HOLD)) expect(r.status).toBe("held")
    // Rows of the booking reason that an explicit id tries to smuggle in are refused (not allowlisted): the set is no longer the approved one.
    const bookingId = w.rows.find((r) => r.last_error_reason === BOOKING_HOLD)!.event_id
    await expect(m.release.releaseHeldEvents(w.container, { tenantId: TEN, reasons: [CANCEL_HOLD], eventIds: [CANCEL_ID, bookingId], digest: pv.digest, env: envOf(PAIR) })).rejects.toMatchObject({ details: { reason: "release_set_changed" } })
    void before
    expect(w.unexpected).toEqual([])
  })

  it("after readiness is simulated (constant only) and the pair is allowlisted: preview + digest + execute releases the held cancellation to pending once, whole, with its stored event, id and depends_on", async () => {
    const w = await held()
    const heldEvent = JSON.parse(JSON.stringify(w.rows.find((r) => r.event_id === CANCEL_ID).payload))
    const countBefore = w.rows.length
    const m = load(true)   // ERP readiness simulated: the validator accepts credit_amount/tax_lines (same real validator code)
    expect(m.events.erpContractViolation(heldEvent)).toBeNull()
    const before = snapshot(w.rows)
    const pv = await preview(m, w)
    expect(pv).toMatchObject({ released: 1, event_ids: [CANCEL_ID], dry_run: true })
    expect(pv.revalidation).toEqual([expect.objectContaining({ event_id: CANCEL_ID, ok: true, stored: "13.200", outstanding: "13.200" })])
    expect(snapshot(w.rows)).toBe(before)                                      // a dry run writes nothing
    const out = await execute(m, w, pv)
    expect(out).toMatchObject({ released: 1, event_ids: [CANCEL_ID] })
    const row = w.rows.find((x) => x.event_id === CANCEL_ID)
    expect(row).toMatchObject({ status: "pending", last_error_reason: null, type: "order.cancelled", depends_on: [INVOICE_ID], event_id: CANCEL_ID })
    expect(row.payload).toEqual(heldEvent)                                      // payload never rewritten
    expect(m.events.erpContractViolation(row.payload)).toBeNull()
    expect(row.meta.released).toMatchObject({ from: CANCEL_HOLD, from_status: "held", by: "user_platform", digest: pv.digest })
    expect(w.rows.length).toBe(countBefore)
    expect(w.rows.filter((r) => r.type === "order.cancelled")).toHaveLength(1)
    // The booking rows were not part of it.
    expect(w.rows.filter((r) => r.last_error_reason === BOOKING_HOLD).every((r) => r.status === "held")).toBe(true)
    expect(w.unexpected).toEqual([])
  })

  it("no duplicate posting: replay of the approval, concurrent executions and a re-fire of the emitter produce no second row or second release", async () => {
    const w = await held()
    const m = load(true)
    const pv = await preview(m, w)
    const res = await Promise.allSettled([1, 2, 3].map(() => execute(m, w, pv)).map((p) => p))
    expect(res.filter((x) => x.status === "fulfilled")).toHaveLength(1)
    for (const r of res) if (r.status === "rejected") expect((r.reason as any).details.reason).toBe("release_set_changed")
    const after = snapshot(w.rows)
    await expect(execute(m, w, pv)).rejects.toMatchObject({ details: { reason: "release_set_changed" } })   // replay
    const again = await m.emit.emitOrderCancelled(w.container, ORDER_ID, null, EMIT)
    expect(again.status).toBe("exists")
    expect(again.row.id).toBe(w.rows.find((r) => r.event_id === CANCEL_ID).id)
    const bookAgain = await m.bookingEmit.emitBookingFinancials(w.container, "bkg_syn_1", null, EMIT)
    expect(bookAgain.map((x: any) => x.status)).toEqual(["exists", "exists", "exists"])
    expect(snapshot(w.rows)).toBe(after)
    expect(w.rows.filter((r) => r.type === "order.cancelled")).toHaveLength(1)
    expect(new Set(w.rows.map((x) => x.event_id)).size).toBe(w.rows.length)
    expect((await preview(m, w)).event_ids).toEqual([])                          // nothing left to release
  })

  it("skipped rows stay unreleasable: closed_period / pre_ledger stubs and the old skipped amount-cancel shape are never selected, even when named and bound", async () => {
    const w = await held()
    const stub = (id: string, reason: string, extra: any = {}) => ({ id: `erpo_stub_${id}`, seq: 99, deleted_at: null, created_at: new Date(2026, 11, 6), tenant_id: TEN, event_id: id, type: "order.cancelled", source_id: ORDER_ID, status: "skipped", attempts: 0, last_error_reason: reason, depends_on: [], payload: { event_id: id, type: "order.cancelled", source_id: ORDER_ID, skipped: reason }, meta: { [reason]: { synthetic: true } }, ...extra })
    w.rows.push(stub("ord_x1:cancelled", "closed_period"), stub("ord_x2:cancelled", "pre_ledger"), stub("ord_x3:cancelled", CANCEL_HOLD, { meta: { held_event: { ...w.rows.find((r) => r.event_id === CANCEL_ID).payload, event_id: "ord_x3:cancelled" } } }))
    const m = load(true)
    const skippedIds = ["ord_x1:cancelled", "ord_x2:cancelled", "ord_x3:cancelled"]
    const before = snapshot(w.rows.filter((r) => r.status === "skipped"))
    const pv = await preview(m, w)
    expect(pv.event_ids).toEqual([CANCEL_ID])                                    // only the real held row
    expect(pv.blocked.map((b: any) => b.event_id)).not.toEqual(expect.arrayContaining(skippedIds.slice(0, 2)))
    // Named explicitly: refused as not held; the approved set cannot include them.
    await expect(m.release.releaseHeldEvents(w.container, { tenantId: TEN, reasons: [CANCEL_HOLD], eventIds: [CANCEL_ID, ...skippedIds], digest: pv.digest, env: envOf(PAIR) })).rejects.toMatchObject({ details: { reason: "release_set_changed" } })
    await expect(m.release.releaseHeldEvents(w.container, { tenantId: TEN, reasons: [CANCEL_HOLD], eventIds: skippedIds, digest: pv.digest, env: envOf(PAIR) })).rejects.toMatchObject({ details: { reason: "release_set_changed" } })
    // closed_period / pre_ledger are not reasons the catalogue can release at all.
    await expect(m.release.releaseHeldEvents(w.container, { tenantId: TEN, reasons: ["closed_period"], dryRun: true, env: envOf(PAIR) })).rejects.toMatchObject({ details: { reason: "release_not_allowlisted" } })
    await execute(m, w, pv)
    expect(snapshot(w.rows.filter((r) => r.status === "skipped"))).toBe(before)   // the skipped rows are exactly as they were
    expect(w.rows.filter((r) => skippedIds.includes(r.event_id)).every((r) => r.status === "skipped")).toBe(true)
  })

  it("revalidation inside the release: a credit recorded after the hold blocks the cancellation (credit_exceeds_outstanding), the row stays exactly as stored, and an approval bound before it is void", async () => {
    const w = await held()
    const m = load(true)
    const pv = await preview(m, w)
    expect(pv.event_ids).toEqual([CANCEL_ID])
    // A return recorded after the hold (it would credit the invoice a second time): an ordinary pending row.
    w.rows.push({ id: "erpo_late", seq: 98, deleted_at: null, created_at: new Date(2026, 11, 7), tenant_id: TEN, event_id: "ret_syn_late:returned", type: "order.returned", source_id: "ret_syn_late", status: "pending", attempts: 0, last_error_reason: null, depends_on: [INVOICE_ID], meta: null,
      payload: { type: "order.returned", event_id: "ret_syn_late:returned", order_id: ORDER_ID, date: "2026-12-07", lines: [{ sku: "SYN-GADGET", qty: 1 }] } })
    const before = snapshot(w.rows)
    await expect(execute(m, w, pv)).rejects.toMatchObject({ details: { reason: "release_set_changed" } })   // digest and set no longer hold
    const now = await preview(m, w)
    expect(now.event_ids).toEqual([])
    expect(now.by_reason[CANCEL_HOLD]).toMatchObject({ blocked_revalidation: 1, released: 0 })
    expect(now.revalidation[0]).toMatchObject({ event_id: CANCEL_ID, ok: false, reason: "credit_exceeds_outstanding", stored: "13.200" })
    expect(snapshot(w.rows)).toBe(before)                                         // payload, depends_on, event id, status, reason, meta: untouched
  })

  it("later refunds and returns cannot double-credit: the held, and then the released, cancellation counts as prior credit", async () => {
    const w = await held()
    const m = load(true)
    const o = order()
    const gadgetReturn = [{ sku: "SYN-GADGET", qty: 1 }]
    // 4.400 refunded + 13.200 held cancellation = the whole 17.600 invoice: any further return would credit it a second time.
    expect(await m.emit.creditHeld(w.container, TEN, o, gadgetReturn, "ret_syn_new:returned")).toBe(true)
    await execute(m, w, await preview(m, w))
    expect(w.rows.find((r) => r.event_id === CANCEL_ID).status).toBe("pending")
    expect(await m.emit.creditHeld(w.container, TEN, o, gadgetReturn, "ret_syn_new:returned")).toBe(true)   // still counted once released
    // Control: the cancellation itself excluded, the same return fits (4.400 + 5.500 <= 17.600).
    expect(await m.emit.creditHeld(w.container, TEN, o, gadgetReturn, CANCEL_ID)).toBe(false)
    const ext = require("../erp/external-refund-event")
    const refund = ext.refundTaxLines(o, "11.000", D).tax_lines
    expect(ext.creditWithinInvoice(o, D, { standaloneRefunded: "11.000", earlierReturns: [], thisReturn: [{ sku: "SYN-WIDGET", qty: 2 }] }).ok).toBe(false)
    expect(m.cc.remainingCancelCorrection(o, D, { standaloneTaxLines: [refund], returns: [[{ sku: "SYN-WIDGET", qty: 2 }]] })).toEqual({ kind: "none" })
  })
})
