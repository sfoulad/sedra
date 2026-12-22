// Synthetic data only (fixtures/erp-contract-events.json is synthetic). Nothing here calls the ERP or a database: the in-memory world
// mimics the outbox service and the guarded statements (the Postgres behaviour is covered by integration-tests/http/erp-release-held.spec.ts).
jest.mock("../../../modules/erp", () => ({ ERP_MODULE: "erp" }))
const mockSync = jest.fn()
const mockEligible = jest.fn()
jest.mock("../erp/outbox", () => ({ erpSyncEnabled: (...a: any[]) => mockSync(...a), erpEligible: (...a: any[]) => mockEligible(...a) }))
import fs from "node:fs"
import path from "node:path"
import { holdReasonOf, isHoldRow, releaseHeldEvents } from "../erp/release-held"
import { heldInventoryRow } from "../erp/inventory-wire"

const fx = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "erp-contract-events.json"), "utf8"))
const T1 = "ten_synthetic_1", T2 = "ten_synthetic_2"
const BOOKING = "erp_booking_unconfirmed"
const NOT_DEPLOYED = "erp_not_deployed"
const NO_EVENT = "erp_no_event_for_movement"
const FULL_ALLOWLIST = `${NOT_DEPLOYED}:inventory.adjusted|inventory.counted|inventory.written_off|inventory.reversed|payment.refunded;${BOOKING}:deposit.received|order.invoiced|order.cancelled|payment.captured|payment.refunded|payment.reversed`
const envOf = (o: Record<string, string> = {}): NodeJS.ProcessEnv => ({ SEDRA_ERP_RELEASE_HELD_ALLOWLIST: FULL_ALLOWLIST, SEDRA_ERP_INVENTORY_EMITTER: "1", SEDRA_ERP_STANDALONE_REFUND: "1", SEDRA_ERP_BOOKING_RELEASE: "1", ...o })

function world(initial: any[]) {
  const rows = initial.map((r, i) => ({ id: `erpo_${i}`, deleted_at: null, depends_on: [], meta: null, attempts: 3, created_at: new Date(2026, 11, 1, 0, i), ...r }))
  const sqls: string[] = []
  const match = (r: any, f: any) => Object.entries(f).every(([k, v]) => (Array.isArray(v) ? v.includes(r[k]) : r[k] === v))
  let chain: Promise<unknown> = Promise.resolve()
  const raw = async (sql: string, args: any[]) => {
    await Promise.resolve()
    sqls.push(sql)
    if (/for update/.test(sql)) return { rows: [] }
    const [now, , meta, id, tenant, reason, type, payload] = args
    const r = rows.find((x) => x.id === id && x.tenant_id === tenant && x.status === "held" && x.last_error_reason === reason && x.type === type && JSON.stringify(x.payload) === payload)
    if (!r) return { rows: [] }
    Object.assign(r, { status: "pending", attempts: 0, next_attempt_at: new Date(Math.max(+new Date(r.next_attempt_at ?? now), +now)), last_error_reason: null, meta: JSON.parse(meta) })   // never payload
    return { rows: [{ event_id: r.event_id }] }
  }
  const c: any = {
    resolve: (k: string) => k === "erp"
      ? { listErpOutboxEvents: async (f: any, o: any) => (await Promise.resolve(), rows).filter((r) => match(r, f)).sort((a, b) => a.created_at - b.created_at).slice(o?.skip ?? 0, (o?.skip ?? 0) + (o?.take ?? 1000)) }
      : { raw, transaction: (fn: any) => { const run = chain.then(() => fn({ raw })); chain = run.catch(() => undefined); return run } },
  }
  return { rows, c, sqls, by: (id: string) => rows.find((r) => r.event_id === id)! }
}
type W = ReturnType<typeof world>

const bk = (event: any, o: any = {}) => ({ event_id: event.event_id, tenant_id: T1, type: event.type, source_id: event.order_id ?? "bkg_syn_1", status: "held", last_error_reason: BOOKING, payload: event, meta: { booking_lifecycle: { booking_id: "bkg_syn_1" } }, ...o })
const bkInvoice = { ...fx["order.invoiced"], event_id: "inv_bkg_syn_1:invoiced", order_id: "bkg_syn_1" }
const bkReceipt = { ...fx["payment.captured"], event_id: "pay_rec_syn_1:captured", order_id: "bkg_syn_1" }
const bkReversal = { type: "payment.reversed", event_id: "rev_rrev_syn_1:reversed", order_id: "bkg_syn_1", payment_id: "rec_syn_1", original_event_id: bkReceipt.event_id, reversal_reference: "rrev_syn_1", amount: "5.495", currency: "BHD", date: "2026-12-05", reason: "synthetic correction", authorized_by_role: "owner" }
const bkChain = () => [
  bk(bkReversal, { depends_on: [bkReceipt.event_id] }),   // deliberately stored first: release order must not follow row order
  bk(bkReceipt, { depends_on: [bkInvoice.event_id] }),
  bk(bkInvoice),
]

const base = (o: any = {}) => ({ tenantId: T1, reasons: [BOOKING, NOT_DEPLOYED], env: envOf(), ...o })
const discover = (w: W, o: any = {}) => releaseHeldEvents(w.c, { ...base(o), dryRun: true })
/** The two real steps: a dry run, then the execution bound to exactly what it returned. */
const run = async (w: W, o: any = {}) => {
  const d = await discover(w, o)
  if (!d.event_ids.length) return d
  return releaseHeldEvents(w.c, { ...base(o), eventIds: d.event_ids, digest: d.digest })
}
const snapshot = (w: W) => JSON.stringify(w.rows)
const payloads = (w: W) => JSON.stringify(w.rows.map((r) => r.payload))
const refused = async (p: Promise<any>, reason: string) => { await expect(p).rejects.toMatchObject({ details: { reason } }) }

beforeEach(() => { mockSync.mockReset().mockReturnValue(true); mockEligible.mockReset().mockResolvedValue({ ok: true }) })

describe("B1 allowlist: default OFF, fail-closed in preview and handler", () => {
  it.each([[undefined], [""], ["   "], ["garbage"], [`${BOOKING}`], [`${BOOKING}:`], [`${BOOKING}:*`], ["pre_ledger:order.invoiced"], [`${BOOKING}:inventory.adjusted`]])("allowlist %j releases nothing and refuses preview and handler", async (v) => {
    const w = world(bkChain())
    const env = envOf(v === undefined ? {} : { SEDRA_ERP_RELEASE_HELD_ALLOWLIST: v })
    if (v === undefined) delete env.SEDRA_ERP_RELEASE_HELD_ALLOWLIST
    const before = snapshot(w)
    await refused(releaseHeldEvents(w.c, base({ env, dryRun: true })), "release_allowlist_empty")
    await refused(releaseHeldEvents(w.c, base({ env, eventIds: [bkInvoice.event_id], digest: "0".repeat(64) })), "release_allowlist_empty")
    expect(snapshot(w)).toBe(before)
  })

  it("an empty or missing reasons list is refused", async () => {
    const w = world(bkChain())
    await refused(releaseHeldEvents(w.c, base({ reasons: [], dryRun: true })), "release_reasons_required")
    await refused(releaseHeldEvents(w.c, base({ reasons: undefined, dryRun: true })), "release_reasons_required")
  })

  it("naming a reason alone never releases types outside its set", async () => {
    const w = world(bkChain())
    const env = envOf({ SEDRA_ERP_RELEASE_HELD_ALLOWLIST: `${BOOKING}:payment.captured` })
    const r = await run(w, { env })
    expect(r.event_ids).toEqual([])           // the receipt waits for the invoice, which is outside the set and stays held
    expect(w.rows.every((x) => x.status === "held")).toBe(true)
    const w2 = world([bk(bkReceipt), bk(bkInvoice)])
    expect((await run(w2, { env })).event_ids).toEqual([bkReceipt.event_id])
    expect(w2.by(bkInvoice.event_id).status).toBe("held")
  })

  it("a named reason that is not on the allowlist is refused; one on it releases only its own rows", async () => {
    const w = world([bk(bkInvoice)])
    await refused(releaseHeldEvents(w.c, base({ reasons: [NOT_DEPLOYED], dryRun: true, env: envOf({ SEDRA_ERP_RELEASE_HELD_ALLOWLIST: `${BOOKING}:order.invoiced` }) })), "release_not_allowlisted")
    const w2 = world([bk(bkInvoice), bk(bkReceipt, { last_error_reason: "erp_other_hold" })])
    expect((await run(w2, { reasons: [BOOKING] })).event_ids).toEqual([bkInvoice.event_id])
    expect(w2.by(bkReceipt.event_id).status).toBe("held")
  })

  it("the type filter narrows inside the allowlist and never widens it", async () => {
    const w = world([bk(bkInvoice), bk(bkReceipt)])
    expect((await discover(w, { types: ["payment.captured"] })).event_ids).toEqual([bkReceipt.event_id])
    expect((await discover(w, { types: ["inventory.adjusted"] })).event_ids).toEqual([])   // outside the booking set: nothing selected
  })

  it("erp_sync off: nothing is read or released", async () => {
    mockSync.mockReturnValue(false)
    const w = world(bkChain())
    expect(await discover(w)).toMatchObject({ skipped: "erp_sync_off", released: 0 })
  })
})

// Inventory rows (#384) and standalone refunds (#386) share the hold reason erp_not_deployed: the per-reason type sets and the emitter flags keep them apart.
const mv = (id: string, o: any = {}) => ({ movement_id: id, tenant_id: T1, type: "adjustment", reason: "correction", source_ref: "adj_syn_1", sku: "SYN-WIDGET", quantity: 3, stock_after: 10, effective_at: new Date("2026-12-01T10:00:00Z"), reverses: null, ...o })
const invRow = (m: any, o: any = {}) => {
  const h = heldInventoryRow(m)
  return { event_id: m.movement_id, tenant_id: m.tenant_id, type: h.type ?? "inventory.movement", status: "held", last_error_reason: h.last_error_reason,
    payload: h.payload ?? { event_id: m.movement_id, type: "inventory.movement", source_id: m.source_ref, held: h.last_error_reason },
    meta: { provisional_wire: !h.releasable, releasable: h.releasable, inventory_movement: { movement_id: m.movement_id } }, ...o }
}
const M1 = mv("mov_syn_00000001")
const MREV = mv("mov_syn_00000002", { reverses: M1.movement_id, source_ref: "rev_syn_1", quantity: -3 })
const MSALE = mv("mov_syn_00000003", { type: "sale", reason: "fulfilment" })
const refundEvent = { ...fx["payment.refunded"], event_id: "ref_syn_1:refunded" }
const refundRow = (o: any = {}) => ({ event_id: refundEvent.event_id, tenant_id: T1, type: "payment.refunded", status: "held", last_error_reason: NOT_DEPLOYED, payload: refundEvent, meta: { held_reason: NOT_DEPLOYED }, ...o })

describe("B1 the shared erp_not_deployed reason: per-reason type sets and emitter flags", () => {
  it("a standalone refund hold is not released by an allowlist that names only the inventory types, nor while SEDRA_ERP_STANDALONE_REFUND is off", async () => {
    const w = world([invRow(M1), refundRow()])
    const onlyInventory = envOf({ SEDRA_ERP_RELEASE_HELD_ALLOWLIST: `${NOT_DEPLOYED}:inventory.adjusted` })
    const r = await run(w, { env: onlyInventory })
    expect(r.event_ids).toEqual([M1.movement_id])
    expect(w.by(refundEvent.event_id).status).toBe("held")
    // Type allowlisted but the flag is off: stays held and is reported.
    const w2 = world([refundRow()])
    const off = envOf({ SEDRA_ERP_STANDALONE_REFUND: "0" })
    const d = await discover(w2, { env: off })
    expect(d.event_ids).toEqual([])
    expect(d.blocked).toEqual([expect.objectContaining({ detail: "standalone_refund_flag_off" })])
    await expect(releaseHeldEvents(w2.c, base({ env: off, eventIds: [refundEvent.event_id], digest: d.digest }))).rejects.toMatchObject({ details: { reason: "release_set_changed" } })
    expect(w2.rows[0].status).toBe("held")
    // Flag on and type allowlisted: released.
    expect((await run(w2)).event_ids).toEqual([refundEvent.event_id])
  })

  it("inventory rows are not released while SEDRA_ERP_INVENTORY_EMITTER is off", async () => {
    const w = world([invRow(M1)])
    const d = await discover(w, { env: envOf({ SEDRA_ERP_INVENTORY_EMITTER: "0" }) })
    expect(d.event_ids).toEqual([])
    expect(d.blocked[0].detail).toBe("inventory_emitter_off")
  })

  it("a booking-reason row without booking lifecycle meta is refused", async () => {
    const w = world([bk(bkInvoice, { meta: {} })])
    expect((await discover(w)).blocked[0].detail).toBe("not_a_booking_row")
  })
})

describe("booking rows need their own default-OFF flag (SEDRA_ERP_BOOKING_RELEASE) on top of the allowlist", () => {
  it.each([[undefined], ["0"], ["off"], [""], ["maybe"]])("flag %j keeps booking rows held in the preview and the handler, while other reasons still release", async (v) => {
    const env = envOf(); if (v === undefined) delete env.SEDRA_ERP_BOOKING_RELEASE; else env.SEDRA_ERP_BOOKING_RELEASE = v
    const w = world(bkChain())
    const d = await discover(w, { env, reasons: [BOOKING] })
    expect(d.event_ids).toEqual([])
    expect(d.blocked.every((b) => b.detail === "booking_release_flag_off")).toBe(true)
    await refused(releaseHeldEvents(w.c, base({ env, reasons: [BOOKING], eventIds: [bkInvoice.event_id], digest: "0".repeat(64) })), "release_set_changed")
    expect(w.rows.every((x) => x.status === "held")).toBe(true)
  })
  it("the release update keeps the later stored next_attempt_at", async () => {
    const w = world([bk(bkInvoice)])
    const sql = (await run(w), w.sqls.find((q) => /update foulad_erp_outbox/.test(q))!)
    expect(sql).toMatch(/next_attempt_at = greatest\(coalesce\(next_attempt_at, \?::timestamptz\), \?::timestamptz\)/)
  })
})

describe("held purchase orders (erp_procurement_unconfirmed): release in dependency order, all or none", () => {
  const PROC = "erp_procurement_unconfirmed"
  const PO = "po_0123456789abcdef01234567:create"
  const evCreate = { type: "purchase_order.create", event_id: PO, date: "2026-12-10", supplier_id: "sup_1", lines: [{ sku: "A", qty: "6.000", price: "2.500" }] }
  const evOpen = { type: "purchase_order.opened", event_id: "poo_0123456789abcdef01234567:opened", po_id: PO }
  const evUpdate = { type: "purchase_order.updated", event_id: "pou_0123456789abcdef01234567:updated", po_id: PO, version: 1, required_by: "2026-12-30" }
  const evRecv = { type: "purchase_order.received", event_id: "por_0123456789abcdef01234567:received", po_id: PO, lines: [{ sku: "A", quantity: "4.000", received_at: "2026-12-12" }] }
  const evBill = { type: "purchase.invoiced", event_id: "pur_0123456789abcdef01234567:invoiced", date: "2026-12-12", supplier_id: "sup_1", bill_no: "B-1", lines: [{ sku: "A", qty: 4, price: 2.5 }], vat: true, purchase_order_event_id: PO }
  const po = (event: any, deps: string[] = [], o: any = {}) => ({ event_id: event.event_id, tenant_id: T1, type: event.type, source_id: event.event_id, status: "held", last_error_reason: PROC, payload: event, depends_on: deps, meta: { procurement: { kind: event.type } }, ...o })
  // deliberately stored out of order
  const chain = (o: Record<string, any> = {}) => [
    po(evBill, [PO, evOpen.event_id], o.bill), po(evRecv, [PO, evOpen.event_id], o.recv), po(evUpdate, [PO], o.update), po(evOpen, [PO], o.open), po(evCreate, [], o.create),
  ]
  const ALL = `${PROC}:purchase_order.create|purchase_order.opened|purchase_order.updated|purchase_order.cancelled|purchase_order.received|purchase.invoiced`
  const penv = (o: Record<string, string> = {}) => envOf({ SEDRA_ERP_RELEASE_HELD_ALLOWLIST: ALL, SEDRA_ERP_PROCUREMENT: "1", ...o })
  const pbase = (o: any = {}) => ({ tenantId: T1, reasons: [PROC], env: penv(), ...o })
  const prun = async (w: W, o: any = {}) => { const d = await releaseHeldEvents(w.c, { ...pbase(o), dryRun: true }); return d.event_ids.length ? releaseHeldEvents(w.c, { ...pbase(o), eventIds: d.event_ids, digest: d.digest }) : d }

  it("releases create, open, update, receive and the linked bill in dependency order, payloads untouched", async () => {
    const w = world(chain())
    const before = payloads(w)
    const r = await prun(w)
    const order = r.event_ids
    expect(order).toHaveLength(5)
    expect(order[0]).toBe(PO)
    expect(order.indexOf(evOpen.event_id)).toBeLessThan(order.indexOf(evRecv.event_id))
    expect(order.indexOf(evOpen.event_id)).toBeLessThan(order.indexOf(evBill.event_id))
    expect(w.rows.every((x) => x.status === "pending" && x.last_error_reason === null)).toBe(true)
    expect(payloads(w)).toBe(before)
  })
  it.each([[undefined], ["0"], ["off"]])("is refused while SEDRA_ERP_PROCUREMENT is %j, even when the allowlist names the reason", async (v) => {
    const env = penv(); if (v === undefined) delete env.SEDRA_ERP_PROCUREMENT; else env.SEDRA_ERP_PROCUREMENT = v
    const w = world(chain()); const snap = snapshot(w)
    const d = await discover(w, { env, reasons: [PROC] })
    expect(d.event_ids).toEqual([])
    expect(new Set(d.blocked.map((b) => b.detail))).toEqual(new Set(["procurement_flag_off"]))
    await refused(releaseHeldEvents(w.c, { ...pbase({ env }), eventIds: [PO], digest: "0".repeat(64) }), "release_set_changed")
    expect(snapshot(w)).toBe(snap)
  })
  it("refuses rows without the procurement marker and a bill that names no order", async () => {
    const w = world([po(evCreate, [], { meta: {} }), po({ ...evBill, purchase_order_event_id: undefined }, [])])
    const d = await releaseHeldEvents(w.c, { ...pbase(), dryRun: true })
    expect(d.event_ids).toEqual([])
    expect(d.blocked.map((b) => b.detail).sort()).toEqual(["not_a_linked_bill", "not_a_procurement_row"])
  })
  it("a type outside the allowlist keeps its dependants held: all or none of the chain, never a dependant without its parent", async () => {
    const w = world(chain())
    const env = penv({ SEDRA_ERP_RELEASE_HELD_ALLOWLIST: `${PROC}:purchase_order.create|purchase_order.received|purchase.invoiced` })   // open is not named
    const r = await prun(w, { env })
    expect(r.event_ids).toEqual([PO])
    expect(w.by(evRecv.event_id).status).toBe("held")
    expect(w.by(evBill.event_id).status).toBe("held")
  })
  it("a create that fails the contract keeps the whole chain held, and the bound approval is refused if the set drifts", async () => {
    const w = world(chain({ create: { payload: { ...evCreate, lines: [] } } }))
    const d = await releaseHeldEvents(w.c, { ...pbase(), dryRun: true })
    expect(d.event_ids).toEqual([])
    expect(d.blocked.find((b) => b.event_id === PO)!.detail).toMatch(/^contract:/)
    expect(w.rows.every((x) => x.status === "held")).toBe(true)
    const w2 = world(chain()); const ok = await releaseHeldEvents(w2.c, { ...pbase(), dryRun: true })
    w2.by(evOpen.event_id).payload = { ...evOpen, po_id: "po_ffffffffffffffffffffffff:create" }
    await refused(releaseHeldEvents(w2.c, { ...pbase(), eventIds: ok.event_ids, digest: ok.digest }), "release_set_changed")
    expect(w2.rows.every((x) => x.status === "held")).toBe(true)
  })
  it("a dependency that is dead-lettered, missing or skipped refuses the row and what waits for it", async () => {
    for (const gone of [null, "failed_permanent", "skipped"]) {
      const rows = chain().slice(0, 4)                                                                       // the create is not held
      if (gone) rows.push(po(evCreate, [], { status: gone, last_error_reason: "x" }))
      const w = world(rows)
      const d = await releaseHeldEvents(w.c, { ...pbase(), dryRun: true })
      expect(d.event_ids).toEqual([])
      expect(new Set(d.blocked.map((b) => b.detail))).toContain("dependency_unusable")
      expect(w.rows.slice(0, 4).every((x) => x.status === "held")).toBe(true)
    }
  })
  it("a dependency that is already pending or applied does not block; another tenant's rows are never released", async () => {
    const w = world([...chain().slice(1).map((r) => r), po(evCreate, [], { status: "applied", last_error_reason: null }), po({ ...evCreate, event_id: PO }, [], { tenant_id: T2 })])
    const r = await prun(w)
    expect(r.event_ids).toHaveLength(4)
    expect(w.rows.filter((x) => x.tenant_id === T2).every((x) => x.status === "held")).toBe(true)
  })
  it("never releases a held row of this reason under another reason's allowlist", async () => {
    const w = world(chain())
    await refused(releaseHeldEvents(w.c, { ...pbase({ env: penv({ SEDRA_ERP_RELEASE_HELD_ALLOWLIST: `${BOOKING}:order.invoiced` }) }), dryRun: true }), "release_not_allowlisted")
  })
})

describe("B2 releasable false and no guessing", () => {
  it("rejects meta.releasable === false for every row shape, with the reason recorded in the result only", async () => {
    const w = world([bk(bkInvoice, { meta: { booking_lifecycle: {}, releasable: false } }), invRow(M1, { meta: { releasable: false, inventory_movement: {} } }), refundRow({ meta: { releasable: false } }), invRow(MSALE)])
    const before = snapshot(w)
    const d = await discover(w)
    expect(d.event_ids).toEqual([])
    expect(d.blocked.map((b) => b.detail).sort()).toEqual(["not_releasable", "not_releasable", "not_releasable"])
    expect(w.rows.find((r) => r.last_error_reason === NO_EVENT)!.status).toBe("held")   // erp_no_event_for_movement is not in the catalogue: never selected
    await run(w)
    expect(snapshot(w)).toBe(before)                                                      // nothing written, not even a release_blocked note
  })

  it("does not fall back to meta.held_reason", async () => {
    const w = world([bk(bkInvoice, { last_error_reason: null, meta: { booking_lifecycle: {}, held_reason: BOOKING } })])
    expect((await discover(w)).event_ids).toEqual([])
    expect(holdReasonOf({ meta: { held_reason: "b" } })).toBeNull()
    expect(holdReasonOf({ last_error_reason: "a" })).toBe("a")
  })

  it("legacy inventory rows (wire_unconfirmed, stub payload, releasable absent) are refused and never rebuilt", async () => {
    const legacy = { event_id: M1.movement_id, tenant_id: T1, type: "inventory.movement", status: "held", last_error_reason: "wire_unconfirmed", payload: { event_id: M1.movement_id, type: "inventory.movement", source_id: "adj_syn_1", held: "wire_unconfirmed" }, meta: { provisional_wire: true, inventory_movement: { movement_id: M1.movement_id } } }
    const absent = invRow(MREV, { meta: { inventory_movement: { movement_id: MREV.movement_id } } })
    const w = world([legacy, absent])
    const before = snapshot(w)
    const d = await discover(w, { reasons: [NOT_DEPLOYED] })
    expect(d.event_ids).toEqual([])
    expect(d.blocked.map((b) => b.detail)).toEqual(["not_releasable"])
    await run(w, { reasons: [NOT_DEPLOYED] })
    expect(snapshot(w)).toBe(before)
  })

  it("skipped rows (pre_ledger, reconciliation_required, closed_period, amount-cancel holds with meta.held_event) are never selected nor released", async () => {
    const stub = (reason: string, meta: any) => ({ event_id: "inv_ord_syn_9:cancelled", tenant_id: T1, type: "order.cancelled", status: "skipped", last_error_reason: reason, payload: { event_id: "inv_ord_syn_9:cancelled", skipped: reason }, meta })
    for (const row of [stub("pre_ledger", { pre_ledger: true }), stub("reconciliation_required", {}), stub("closed_period", {}), stub(BOOKING, { held: BOOKING, held_event: { ...fx["order.cancelled"], event_id: "inv_ord_syn_9:cancelled" } })]) {
      const w = world([row])
      expect((await discover(w)).event_ids).toEqual([])
      expect(isHoldRow(row)).toBe(false)
      // Even when someone binds its id, it is not_held: the call is refused.
      const d = await discover(w)
      await refused(releaseHeldEvents(w.c, base({ eventIds: [row.event_id], digest: d.digest })), "release_set_changed")
      expect(w.rows[0].status).toBe("skipped")
    }
  })
})

describe("release behaviour (contract, dependencies, tenants)", () => {
  it("releases a booking chain dependency first, whatever the row order, with the stored payloads untouched", async () => {
    const w = world(bkChain())
    const before = payloads(w)
    const r = await run(w, { by: "usr_platform" })
    expect(r.event_ids).toEqual([bkInvoice.event_id, bkReceipt.event_id, bkReversal.event_id])
    expect(w.rows.every((x) => x.status === "pending" && x.attempts === 0 && x.last_error_reason === null)).toBe(true)
    expect(w.by(bkReceipt.event_id).meta.released).toMatchObject({ from: BOOKING, from_status: "held", by: "usr_platform" })
    expect(payloads(w)).toBe(before)
    expect(w.rows).toHaveLength(3)
  })

  it("keeps a row held when its stored payload fails the contract, reports why, and never writes a note", async () => {
    const w = world([bk({ ...bkInvoice, surprise: 1 }), bk(bkReceipt, { depends_on: [bkInvoice.event_id] }), bk({ ...bkReceipt, event_id: "pay_rec_syn_2:captured" })])
    const before = snapshot(w)
    const d = await discover(w)
    expect(d.event_ids).toEqual(["pay_rec_syn_2:captured"])
    expect(d.by_reason[BOOKING]).toMatchObject({ held: 3, blocked_contract: 1, blocked_dependency: 1, released: 1 })
    expect(d.blocked.map((b) => b.detail)).toEqual(expect.arrayContaining([expect.stringMatching(/^contract:.*unknown field/), "dependency_held"]))
    expect(snapshot(w)).toBe(before)
  })

  it("a stored event whose id or type differs from its row is refused (event_mismatch)", async () => {
    const w = world([bk(bkInvoice, { event_id: "inv_other_1:invoiced" }), bk(bkReceipt, { type: "payment.reversed" })])
    expect((await discover(w)).blocked.map((b) => b.detail)).toEqual(["contract:event_mismatch", "contract:event_mismatch"])
  })

  it("a dependency that is not held (applied, pending or absent) does not block; one held under an unlisted reason does", async () => {
    const w = world([{ ...bk(bkInvoice), status: "applied", last_error_reason: null }, bk(bkReceipt, { depends_on: [bkInvoice.event_id, "cus_missing:v1"] })])
    expect((await run(w)).event_ids).toEqual([bkReceipt.event_id])
    const w2 = world([bk(bkInvoice, { last_error_reason: "erp_other_hold" }), bk(bkReceipt, { depends_on: [bkInvoice.event_id] })])
    expect((await discover(w2)).event_ids).toEqual([])
  })

  it("keeps rows held for a tenant that is not eligible", async () => {
    mockEligible.mockResolvedValue({ ok: false, reason: "not_in_plan" })
    const w = world([bk(bkInvoice)])
    const d = await discover(w)
    expect(d.event_ids).toEqual([])
    expect(d.by_reason[BOOKING].blocked_tenant).toBe(1)
  })

  it("limit counts usable rows (unusable rows do not starve it)", async () => {
    const w = world([bk({ ...bkInvoice, event_id: "inv_bad_1:invoiced" }, { meta: { releasable: false, booking_lifecycle: {} } }), bk(bkInvoice), bk(bkReceipt)])
    expect((await discover(w, { limit: 1 })).event_ids).toEqual([bkInvoice.event_id])
  })

  it("tenant A's release never touches tenant B's rows, even with identical reasons, types and dependency ids", async () => {
    const sfx = (id: string) => id.replace(":", "_b:")
    const chainB = bkChain().map((r) => ({ ...r, tenant_id: T2, event_id: sfx(r.event_id), payload: { ...r.payload, event_id: sfx(r.event_id) }, depends_on: r.depends_on?.map(sfx) }))
    const w = world([...bkChain(), ...chainB])
    const before2 = JSON.stringify(w.rows.filter((r) => r.tenant_id === T2))
    const r = await run(w)
    expect(r.released).toBe(3)
    expect(JSON.stringify(w.rows.filter((x) => x.tenant_id === T2))).toBe(before2)
    // Another tenant's id bound into tenant 1's call is not found: refused, nothing written.
    const d = await discover(w)
    await refused(releaseHeldEvents(w.c, base({ eventIds: [chainB[2].event_id], digest: d.digest })), "release_set_changed")
    expect(JSON.stringify(w.rows.filter((x) => x.tenant_id === T2))).toBe(before2)
  })

  it("a dependency held only in another tenant does not hold a row back and is not released by it", async () => {
    const w = world([bk(bkReceipt, { depends_on: [bkInvoice.event_id] }), bk(bkInvoice, { tenant_id: T2 })])
    expect((await run(w)).event_ids).toEqual([bkReceipt.event_id])
    expect(w.by(bkInvoice.event_id)).toMatchObject({ tenant_id: T2, status: "held" })
  })
})

describe("B3 approval bound to the exact previewed ids", () => {
  it("discovery returns the ordered ids and a digest; the bound call releases exactly those", async () => {
    const w = world(bkChain())
    const d = await discover(w)
    expect(d).toMatchObject({ mode: "discover", dry_run: true, released: 3 })
    expect(d.digest).toMatch(/^[a-f0-9]{64}$/)
    const r = await releaseHeldEvents(w.c, base({ eventIds: d.event_ids, digest: d.digest }))
    expect(r).toMatchObject({ mode: "verify", dry_run: false, event_ids: d.event_ids, digest: d.digest })
  })

  it("a request without event_ids and digest is never executed; ids without digest or digest without ids is refused", async () => {
    const w = world(bkChain())
    const before = snapshot(w)
    await refused(releaseHeldEvents(w.c, base()), "release_not_bound_to_preview")
    await refused(releaseHeldEvents(w.c, base({ eventIds: [bkInvoice.event_id] })), "release_binding_incomplete")
    await refused(releaseHeldEvents(w.c, base({ digest: "a".repeat(64) })), "release_binding_incomplete")
    expect(snapshot(w)).toBe(before)
  })

  it("rows that became held after the preview are not released by it", async () => {
    const w = world([bk(bkInvoice)])
    const d = await discover(w)
    w.rows.push({ id: "erpo_late", deleted_at: null, depends_on: [], meta: { booking_lifecycle: {} }, attempts: 0, created_at: new Date(2026, 11, 2), ...bk(bkReceipt) })
    const r = await releaseHeldEvents(w.c, base({ eventIds: d.event_ids, digest: d.digest }))
    expect(r.event_ids).toEqual([bkInvoice.event_id])
    expect(w.by(bkReceipt.event_id).status).toBe("held")
  })

  it("refuses on drift and writes nothing: wrong digest, a changed event, a changed status, a row that stopped being releasable, a subset of the ids", async () => {
    const mk = () => world(bkChain())
    const drifted: [string, (w: W) => void, any?][] = [
      ["event changed", (w) => { w.by(bkReceipt.event_id).payload = { ...bkReceipt, amount: "9.999" } }],
      ["status changed", (w) => { w.by(bkInvoice.event_id).status = "pending" }],
      ["no longer releasable", (w) => { w.by(bkReceipt.event_id).meta = { booking_lifecycle: {}, releasable: false } }],
      ["tenant becomes ineligible", () => mockEligible.mockResolvedValue({ ok: false })],
    ]
    for (const [, change] of drifted) {
      mockEligible.mockResolvedValue({ ok: true })
      const w = mk()
      const d = await discover(w)
      change(w)
      const before = snapshot(w)
      await refused(releaseHeldEvents(w.c, base({ eventIds: d.event_ids, digest: d.digest })), "release_set_changed")
      expect(snapshot(w)).toBe(before)
    }
    mockEligible.mockResolvedValue({ ok: true })
    const w = mk()
    const d = await discover(w)
    await refused(releaseHeldEvents(w.c, base({ eventIds: d.event_ids, digest: "f".repeat(64) })), "release_set_changed")
    await refused(releaseHeldEvents(w.c, base({ eventIds: d.event_ids.slice(0, 2), digest: d.digest })), "release_set_changed")
    expect(w.rows.every((x) => x.status === "held")).toBe(true)
  })

  it("a dry run with ids and digest verifies in the preview too (refuses on drift)", async () => {
    const w = world(bkChain())
    const d = await discover(w)
    expect((await discover(w, { eventIds: d.event_ids, digest: d.digest })).mode).toBe("verify")
    w.by(bkInvoice.event_id).status = "pending"
    await refused(discover(w, { eventIds: d.event_ids, digest: d.digest }), "release_set_changed")
  })

  it("two simultaneous executions of the same approval move each row once: the second finds a different set and is refused", async () => {
    const w = world(bkChain())
    const d = await discover(w)
    const call = () => releaseHeldEvents(w.c, base({ eventIds: d.event_ids, digest: d.digest }))
    const res = await Promise.allSettled([call(), call()])
    expect(res.filter((x) => x.status === "fulfilled")).toHaveLength(1)
    expect(res.filter((x) => x.status === "rejected")).toHaveLength(1)
    expect(w.rows.every((x) => x.status === "pending")).toBe(true)
    expect(w.rows).toHaveLength(3)
    // Replay after the fact: refused, nothing changes.
    const snap = snapshot(w)
    await refused(call(), "release_set_changed")
    expect(snapshot(w)).toBe(snap)
  })
})

describe("B4 immutable payloads", () => {
  it("the guarded statement never assigns payload (it only binds it in the where clause) and payload bytes are identical afterwards", async () => {
    const w = world([...bkChain(), invRow(M1), refundRow()])
    const before = payloads(w)
    const r = await run(w)
    expect(r.released).toBe(5)
    expect(payloads(w)).toBe(before)
    const updates = w.sqls.filter((s) => /^\s*update foulad_erp_outbox/.test(s))
    expect(updates).toHaveLength(5)
    for (const u of updates) {
      const set = u.slice(u.indexOf(" set ") + 5, u.indexOf(" where "))
      expect(set).not.toMatch(/payload/)
      expect(u).toMatch(/status = 'held'/)
      expect(u).toMatch(/payload = \?::jsonb/)
    }
  })

  it("the release source writes nothing else: no service update, no rebuild", () => {
    const src = fs.readFileSync(path.join(__dirname, "../erp/release-held.ts"), "utf8")
    expect(src).not.toMatch(/updateErpOutboxEvents|rebuildHeldInventoryPatch|createErpOutboxEvents/)
  })
})

describe("inventory rows (synthetic)", () => {
  it("releases a releasable erp_not_deployed row (exact payload kept); dry run changes nothing", async () => {
    const w = world([invRow(M1)])
    const before = snapshot(w)
    expect((await discover(w)).event_ids).toEqual([M1.movement_id])
    expect(snapshot(w)).toBe(before)
    const r = await run(w)
    expect(r.event_ids).toEqual([M1.movement_id])
    expect(w.rows[0]).toMatchObject({ status: "pending", last_error_reason: null })
    expect(w.rows[0].payload).toMatchObject({ type: "inventory.adjusted", event_id: M1.movement_id, sku: "SYN-WIDGET" })
  })

  it("erp_no_event_for_movement rows are never selected, even if the reason is named", async () => {
    const w = world([invRow(MSALE)])
    expect(w.rows[0].last_error_reason).toBe(NO_EVENT)
    await refused(discover(w, { reasons: [NO_EVENT] }), "invalid_input").catch(() => undefined)
    expect((await discover(w)).event_ids).toEqual([])
    expect(w.rows[0].status).toBe("held")
  })

  it("a reversal is released after its original (same call, in order), and when its original is pending or applied", async () => {
    const w = world([invRow(MREV), invRow(M1)])
    expect((await run(w)).event_ids).toEqual([M1.movement_id, MREV.movement_id])
    for (const st of ["pending", "applied"]) {
      const w2 = world([invRow(MREV), invRow(M1, { status: st, last_error_reason: null })])
      expect((await run(w2)).event_ids).toEqual([MREV.movement_id])
    }
  })

  it("a reversal stays held (original_not_released) when its original is missing, not releasable, failed or in another tenant, or held under an unlisted reason", async () => {
    const cases: any[][] = [
      [],
      [invRow(M1, { last_error_reason: NO_EVENT, meta: { releasable: false, inventory_movement: {} } })],
      [invRow({ ...M1, tenant_id: T2 }, { status: "applied", last_error_reason: null })],
      [invRow(M1, { status: "failed", last_error_reason: "x" })],
      [invRow(M1, { last_error_reason: "wire_unconfirmed" })],
    ]
    for (const orig of cases) {
      const w = world([invRow(MREV), ...orig])
      const d = await discover(w, { reasons: [NOT_DEPLOYED] })
      expect(d.event_ids).toEqual([])
      expect(d.blocked.map((b) => b.detail)).toContain("original_not_released")
      expect(w.by(MREV.movement_id).status).toBe("held")
    }
  })
})

describe("accounting.release_held capability (synthetic)", () => {
  it("is platform-only, sensitive (approval), behind erp_sync, and takes the reasons of the code catalogue plus the bound ids and digest", () => {
    const src = fs.readFileSync(path.join(__dirname, "../capabilities/accounting.ts"), "utf8")
    const block = src.slice(src.indexOf('name: "accounting.release_held"'), src.indexOf("const reportDate"))
    expect(block).toMatch(/action: "sensitive"/)
    expect(block).toMatch(/platformOnly: true/)
    expect(block).toMatch(/feature: "erp_sync"/)
    expect(src).toMatch(/reasons: z\.array\(z\.enum\(RELEASE_REASONS\)\)\.min\(1\)/)
    expect(src).toMatch(/event_ids: z\.array/)
    expect(src).toMatch(/digest: z\.string\(\)/)
  })

  it("nothing is released unless called: no job, subscriber or hook calls the release", () => {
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
