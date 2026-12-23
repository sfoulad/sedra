/**
 * Purchase orders and goods receipts (purchase_order.create / updated / opened / cancelled / received): Core's mirror of
 * sedra-erp events.py `_po_event` (erp-procurement.md) and the capability flows against an in-memory outbox stand-in.
 * Procurement is HELD by default: rows are stored with status held and reason erp_procurement_unconfirmed, nothing is sent.
 */
const G: any = globalThis
G.__rows = new Map<string, any>()
jest.mock("../erp/outbox", () => ({
  actorFrom: (by: string, cid: string | null) => ({ created_by: by, correlation_id: cid }),
  erpEligible: async () => ({ ok: true, tenant: {} }),
  findByEventId: async (_c: any, id: string) => (globalThis as any).__rows.get(id) ?? null,
  enqueueErpEvent: async (_c: any, i: any) => {
    const rows: Map<string, any> = (globalThis as any).__rows
    const ex = rows.get(i.eventId)
    if (ex) return { status: "exists", row: ex }
    const row = { event_id: i.eventId, tenant_id: i.tenantId, type: i.type, status: i.hold ? "held" : "pending", last_error_reason: i.hold ?? null, payload: i.event, depends_on: i.dependsOn ?? [], meta: i.meta ?? null, attempts: 0, created_at: `2026-12-16T10:00:0${rows.size}Z` }
    rows.set(i.eventId, row)
    return { status: "enqueued", row }
  },
}))
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { erpContractViolation } from "../erp/events"
import { exact3, buildInvoiceEvent, buildPurchaseOrderEvent, buildPurchaseOrderReceivedEvent, buildPurchaseOrderRefEvent, buildPurchaseOrderUpdateEvent, eventIdFor, previewPurchasing, recordPurchasing, shapeRow } from "../erp/purchasing"
import { HELD_PROCUREMENT_UNCONFIRMED, PROCUREMENT_ENV, procurementEnabled } from "../erp/purchase-order-contract"
import { getCapability } from "../registry"
import "../capabilities/purchasing"

const rows = (): Map<string, any> => G.__rows
const actor = { type: "user", id: "user_1" }
const pg = {
  raw: async (q: string, p: any[]) => {
    if (/payload->>'po_id' = \?/.test(q)) {
      const hits = [...rows().values()].filter((r) => r.tenant_id === p[0] && r.type === p[1] && r.status !== "failed_permanent" && r.payload.po_id === p[2])
        .sort((a, b) => (b.payload.version ?? 0) - (a.payload.version ?? 0))
      return { rows: hits.slice(0, 1).map((r) => ({ event_id: r.event_id, version: r.payload.version ?? 0 })) }
    }
    return { rows: [] }
  },
  transaction: async (fn: any) => fn(pg),
}
const c: any = { resolve: (k: string) => (k === ContainerRegistrationKeys.PG_CONNECTION ? pg : undefined) }
const ctx = (key: string, tenantId = "ten_1"): any => ({ container: c, actor, tenantId, requestId: "req_1", idempotencyKey: key })
const order = { date: "2026-12-10", required_by: "2026-12-20", supplier_id: "sup_1", supplier_name: "Gulf", lines: [{ sku: "A", qty: "6", price: "2.500" }] }
const ON = { [PROCUREMENT_ENV]: "1" } as any

beforeEach(() => rows().clear())

describe("purchase_order.* events", () => {
  it("create builds exact decimals ERP accepts and refuses what ERP refuses", () => {
    const ev: any = buildPurchaseOrderEvent(eventIdFor("purchase_order.create", "ten_1", actor, "key-12345678"), order)
    expect(ev).toMatchObject({ type: "purchase_order.create", required_by: "2026-12-20", lines: [{ sku: "A", qty: "6.000", price: "2.500" }] })
    expect(erpContractViolation(ev)).toBeNull()
    expect(erpContractViolation({ ...ev, lines: [{ sku: "A", qty: 6, price: 2.5 }] })).toBeNull()          // the mirror accepts numbers as well as strings
    expect(erpContractViolation({ ...ev, lines: [{ sku: "A", qty: "6.0005", price: "2.500" }] })).toMatch(/qty/)
    expect(erpContractViolation({ ...ev, lines: [{ sku: "A", qty: "6", price: "-1" }] })).toMatch(/price/)
    expect(erpContractViolation({ ...ev, lines: [{ sku: "A", qty: "6", price: "1e3" }] })).toMatch(/price/)
    const v = (o: any) => { try { buildPurchaseOrderEvent("po_0123456789abcdef01234567:create", { ...order, ...o }) } catch (e: any) { return e.details?.violation } return null }
    expect(v({ required_by: "2026-12-01" })).toMatch(/required_by/)
    expect(v({ lines: [] })).toMatch(/lines/)
    expect(v({ lines: [order.lines[0], order.lines[0]] })).toMatch(/duplicate sku/)
    expect(v({ lines: [{ sku: "A", qty: "0", price: "1" }] })).toMatch(/qty/)
    expect(v({ lines: [{ sku: "A", qty: "1", price: "1.2345" }] })).toMatch(/price/)
    expect(v({ supplier_id: "bad id" })).toMatch(/supplier_id/)
    expect(v({ date: "2026-02-30" })).toMatch(/date/)
    expect(erpContractViolation({ ...ev, total: 1 })).toMatch(/total: unknown field/)
  })
  it("a price of zero is allowed; 201 lines are refused", () => {
    expect(buildPurchaseOrderEvent("po_0123456789abcdef01234567:create", { ...order, lines: [{ sku: "A", qty: "1", price: "0" }] })).toBeTruthy()
    expect(erpContractViolation({ ...buildPurchaseOrderEvent("po_0123456789abcdef01234567:create", order), lines: Array.from({ length: 201 }, (_, i) => ({ sku: `S${i}`, qty: 1, price: 1 })) })).toMatch(/lines/)
  })
  it("update needs a version and at least one change, supplier_name needs supplier_id", () => {
    const po = "po_0123456789abcdef01234567:create"
    const ev: any = buildPurchaseOrderUpdateEvent("pou_0123456789abcdef01234567:updated", 2, { po_id: po, required_by: "2026-12-30" })
    expect(ev).toMatchObject({ type: "purchase_order.updated", po_id: po, version: 2, required_by: "2026-12-30" })
    expect(erpContractViolation(ev)).toBeNull()
    const v = (o: any) => { try { buildPurchaseOrderUpdateEvent("pou_0123456789abcdef01234567:updated", 1, { po_id: po, ...o }) } catch (e: any) { return e.details?.violation } return null }
    expect(v({})).toMatch(/nothing to update/)
    expect(v({ supplier_name: "X", date: "2026-12-11" })).toMatch(/needs supplier_id/)
    expect(erpContractViolation({ ...ev, version: 0 })).toMatch(/version/)
    expect(erpContractViolation({ ...ev, version: true })).toMatch(/version/)
  })
  it("opened and cancelled carry only the po_id; received is quantities with one received_at", () => {
    const po = "po_0123456789abcdef01234567:create"
    expect(buildPurchaseOrderRefEvent("purchase_order.opened", "poo_0123456789abcdef01234567:opened", { po_id: po })).toEqual({ type: "purchase_order.opened", event_id: "poo_0123456789abcdef01234567:opened", po_id: po })
    expect(erpContractViolation({ type: "purchase_order.cancelled", event_id: "poc_0123456789abcdef01234567:cancelled", po_id: po, lines: [] })).toMatch(/lines: unknown field/)
    const rc: any = buildPurchaseOrderReceivedEvent("por_0123456789abcdef01234567:received", { po_id: po, received_at: "2026-12-12T14:30:00Z", lines: [{ sku: "A", quantity: "4" }, { sku: "B", quantity: "1.250" }] })
    expect(rc.lines).toEqual([{ sku: "A", quantity: "4.000", received_at: "2026-12-12T14:30:00Z" }, { sku: "B", quantity: "1.250", received_at: "2026-12-12T14:30:00Z" }])
    expect(erpContractViolation(rc)).toBeNull()
    expect(erpContractViolation({ ...rc, lines: [rc.lines[0], { ...rc.lines[1], received_at: "2026-12-13" }] })).toMatch(/one received_at/)
    expect(erpContractViolation({ ...rc, lines: [{ ...rc.lines[0], price: 1 }] })).toMatch(/invalid/)
    expect(erpContractViolation({ ...rc, lines: [rc.lines[0], rc.lines[0]] })).toMatch(/duplicate sku/)
    expect(erpContractViolation({ ...rc, lines: [{ ...rc.lines[0], received_at: "12/12/2026" }] })).toMatch(/received_at/)
    expect(erpContractViolation({ ...rc, lines: [{ ...rc.lines[0], quantity: 0 }] })).toMatch(/quantity/)
  })
  it("a supplier bill may name its purchase order", () => {
    const bill = { date: "2026-12-12", supplier_id: "sup_1", bill_no: "B-1", lines: [{ sku: "A", qty: "6", price: "2.5" }], purchase_order_event_id: "po_0123456789abcdef01234567:create" }
    expect(buildInvoiceEvent("pur_0123456789abcdef01234567:invoiced", bill)).toMatchObject({ purchase_order_event_id: "po_0123456789abcdef01234567:create" })
    expect(() => buildInvoiceEvent("pur_0123456789abcdef01234567:invoiced", { ...bill, purchase_order_event_id: "x" })).toThrow()
    expect(buildInvoiceEvent("pur_0123456789abcdef01234567:invoiced", { ...bill, purchase_order_event_id: undefined })).not.toHaveProperty("purchase_order_event_id")
  })
})

describe("held by default", () => {
  it("the flag is off unless the environment says so", () => {
    expect(procurementEnabled({})).toBe(false)
    expect(procurementEnabled({ [PROCUREMENT_ENV]: "0" } as any)).toBe(false)
    expect(procurementEnabled(ON)).toBe(true)
  })
  it("a purchase order is stored held (never pending) while the flag is off, and pending once on", async () => {
    const a: any = await recordPurchasing(ctx("key-aaaaaaaa"), "purchase_order.create", order, {})
    expect(rows().get(a.event_id)).toMatchObject({ status: "held", last_error_reason: HELD_PROCUREMENT_UNCONFIRMED })
    expect(a).toMatchObject({ state: "pending", retry_reason: HELD_PROCUREMENT_UNCONFIRMED, beta: true })
    const b: any = await recordPurchasing(ctx("key-bbbbbbbb"), "purchase_order.create", order, ON)
    expect(rows().get(b.event_id)).toMatchObject({ status: "pending", last_error_reason: null })
  })
  it("money and quantities are exact 3-decimal strings on the wire, never floats", async () => {
    const a: any = await recordPurchasing(ctx("key-aaaaaaaa"), "purchase_order.create", { ...order, lines: [{ sku: "A", qty: "6", price: "2.5" }, { sku: "B", qty: 1.1, price: 0 }, { sku: "C", qty: "0.001", price: "1234567.125" }] }, ON)
    expect(rows().get(a.event_id).payload.lines).toEqual([{ sku: "A", qty: "6.000", price: "2.500" }, { sku: "B", qty: "1.100", price: "0.000" }, { sku: "C", qty: "0.001", price: "1234567.125" }])
    expect(exact3("007.5", "x")).toBe("7.500")
    expect(() => exact3("1.2345", "x")).toThrow()
    expect(() => exact3(NaN, "x")).toThrow()
  })
  it("a supplier bill without an order is not held by the procurement flag", async () => {
    const r: any = await recordPurchasing(ctx("key-aaaaaaaa"), "purchase.invoiced", { date: "2026-12-12", supplier_id: "sup_1", bill_no: "B-1", lines: [{ sku: "A", qty: "1", price: "1" }] }, {})
    expect(rows().get(r.event_id).status).toBe("pending")
  })
  it("a dry run shows the event and what it waits for, and stores nothing", async () => {
    const p: any = await previewPurchasing(ctx("key-aaaaaaaa"), "purchase_order.create", order, {})
    expect(p.would_enqueue).toMatchObject({ type: "purchase_order.create", waits_for: [] })
    expect(rows().size).toBe(0)
  })
})

describe("order lifecycle flows", () => {
  it("open, update, receive and cancel wait for the order and are numbered and chained", async () => {
    const po: any = await recordPurchasing(ctx("key-aaaaaaaa"), "purchase_order.create", order, ON)
    const u1: any = await recordPurchasing(ctx("key-bbbbbbbb"), "purchase_order.updated", { po_id: po.event_id, required_by: "2026-12-25" }, ON)
    const u2: any = await recordPurchasing(ctx("key-cccccccc"), "purchase_order.updated", { po_id: po.event_id, lines: [{ sku: "A", qty: "8", price: "2.5" }] }, ON)
    expect(rows().get(u1.event_id).payload.version).toBe(1)
    expect(rows().get(u2.event_id).payload.version).toBe(2)
    expect(u2.waits_for).toEqual([po.event_id, u1.event_id])
    const op: any = await recordPurchasing(ctx("key-dddddddd"), "purchase_order.opened", { po_id: po.event_id }, ON)
    expect(op.waits_for).toEqual([po.event_id])
    const rc: any = await recordPurchasing(ctx("key-eeeeeeee"), "purchase_order.received", { po_id: po.event_id, received_at: "2026-12-12", lines: [{ sku: "A", quantity: "4" }] }, ON)
    expect(rc).toMatchObject({ type: "purchase_order.received", waits_for: [po.event_id, op.event_id], received_at: "2026-12-12", lines: 1 })
    const cn: any = await recordPurchasing(ctx("key-ffffffff"), "purchase_order.cancelled", { po_id: po.event_id }, ON)
    expect(cn.type).toBe("purchase_order.cancelled")
  })
  it("receiving needs an open in Core's records", async () => {
    const po: any = await recordPurchasing(ctx("key-aaaaaaaa"), "purchase_order.create", order, ON)
    await expect(recordPurchasing(ctx("key-bbbbbbbb"), "purchase_order.received", { po_id: po.event_id, received_at: "2026-12-12", lines: [{ sku: "A", quantity: "1" }] }, ON)).rejects.toMatchObject({ details: { reason: "purchase_order_not_open" } })
  })
  it("refuses another business's order, a failed order and a wrong-type id", async () => {
    const po: any = await recordPurchasing(ctx("key-aaaaaaaa"), "purchase_order.create", order, ON)
    await expect(recordPurchasing(ctx("key-bbbbbbbb", "ten_2"), "purchase_order.opened", { po_id: po.event_id }, ON)).rejects.toMatchObject({ details: { reason: "purchase_order_not_found" } })
    rows().get(po.event_id).status = "failed_permanent"
    await expect(recordPurchasing(ctx("key-cccccccc"), "purchase_order.opened", { po_id: po.event_id }, ON)).rejects.toMatchObject({ details: { reason: "purchase_order_failed" } })
    const bill: any = await recordPurchasing(ctx("key-dddddddd"), "purchase.invoiced", { date: "2026-12-12", supplier_id: "sup_1", bill_no: "B-9", lines: [{ sku: "A", qty: "1", price: "1" }] }, ON)
    await expect(recordPurchasing(ctx("key-eeeeeeee"), "purchase_order.cancelled", { po_id: bill.event_id }, ON)).rejects.toMatchObject({ details: { reason: "purchase_order_not_found" } })
  })
  it("a bill that names an order waits for its create and its latest open; a foreign order is refused", async () => {
    const po: any = await recordPurchasing(ctx("key-aaaaaaaa"), "purchase_order.create", order, ON)
    const op: any = await recordPurchasing(ctx("key-dddddddd"), "purchase_order.opened", { po_id: po.event_id }, ON)
    const bill = { date: "2026-12-12", supplier_id: "sup_1", bill_no: "B-1", lines: [{ sku: "A", qty: "6", price: "2.5" }], purchase_order_event_id: po.event_id }
    const r: any = await recordPurchasing(ctx("key-bbbbbbbb"), "purchase.invoiced", bill, ON)
    expect(r.waits_for).toEqual([po.event_id, op.event_id])
    await expect(recordPurchasing(ctx("key-cccccccc", "ten_2"), "purchase.invoiced", { ...bill, bill_no: "B-2" }, ON)).rejects.toMatchObject({ details: { reason: "purchase_order_not_found" } })
  })
  it("bill before open: a linked bill is refused (409 purchase_order_not_open) until the order is opened, and never for a cancelled order", async () => {
    const po: any = await recordPurchasing(ctx("key-aaaaaaaa"), "purchase_order.create", order, ON)
    const bill = { date: "2026-12-12", supplier_id: "sup_1", bill_no: "B-1", lines: [{ sku: "A", qty: "6", price: "2.5" }], purchase_order_event_id: po.event_id }
    await expect(recordPurchasing(ctx("key-bbbbbbbb"), "purchase.invoiced", bill, ON)).rejects.toMatchObject({ code: "conflict", details: { reason: "purchase_order_not_open" } })
    await expect(previewPurchasing(ctx("key-bbbbbbbb"), "purchase.invoiced", bill, ON)).rejects.toMatchObject({ details: { reason: "purchase_order_not_open" } })
    expect([...rows().values()].filter((r) => r.type === "purchase.invoiced")).toHaveLength(0)
    await recordPurchasing(ctx("key-cccccccc"), "purchase_order.opened", { po_id: po.event_id }, ON)
    await recordPurchasing(ctx("key-dddddddd"), "purchase_order.cancelled", { po_id: po.event_id }, ON)
    await expect(recordPurchasing(ctx("key-eeeeeeee"), "purchase.invoiced", { ...bill, bill_no: "B-2" }, ON)).rejects.toMatchObject({ code: "conflict", details: { reason: "purchase_order_cancelled" } })
    for (const [k, i] of [["purchase_order.opened", {}], ["purchase_order.updated", { required_by: "2026-12-30" }], ["purchase_order.received", { received_at: "2026-12-12", lines: [{ sku: "A", quantity: "1" }] }], ["purchase_order.cancelled", {}]] as const)
      await expect(recordPurchasing(ctx(`key-${k.slice(15, 19)}zzzz`), k, { po_id: po.event_id, ...i }, ON)).rejects.toMatchObject({ details: { reason: "purchase_order_cancelled" } })
  })
  it("replaying a key is the same event; the same key with other content is an idempotency conflict", async () => {
    const a: any = await recordPurchasing(ctx("key-aaaaaaaa"), "purchase_order.create", order, ON)
    const b: any = await recordPurchasing(ctx("key-aaaaaaaa"), "purchase_order.create", order, ON)
    expect(b).toMatchObject({ event_id: a.event_id, duplicate: true })
    await expect(recordPurchasing(ctx("key-aaaaaaaa"), "purchase_order.create", { ...order, supplier_id: "sup_2" }, ON)).rejects.toMatchObject({ code: "idempotency_conflict" })
  })
  it("status rows summarise them", () => {
    expect(shapeRow({ event_id: "e", type: "purchase_order.create", status: "held", last_error_reason: HELD_PROCUREMENT_UNCONFIRMED, payload: { date: "2026-12-10", required_by: "2026-12-20", supplier_id: "s", lines: [{}] } })).toMatchObject({ supplier_id: "s", lines: 1, state: "pending", retry_reason: HELD_PROCUREMENT_UNCONFIRMED })
    expect(shapeRow({ event_id: "e", type: "purchase_order.received", status: "applied", payload: { po_id: "p", lines: [{ received_at: "2026-12-12" }, {}] } })).toMatchObject({ po_id: "p", received_at: "2026-12-12", lines: 2 })
  })
})

describe("capabilities", () => {
  const names = ["create", "update", "open", "cancel", "receive"].map((n) => `finance.purchase_orders.${n}`)
  it("are purchasing writes that an AI assistant can only propose", () => {
    for (const n of names) expect(getCapability(n)).toMatchObject({ action: "write", scope: "orders:write", permission: "purchasing.manage", tenantScoped: true, humanApproval: true, minRole: "viewer" })
  })
  it("validate strictly", () => {
    const p = (n: string, i: any) => getCapability(n)!.input.safeParse(i).success
    const po = "po_0123456789abcdef01234567:create"
    expect(p(names[0], { date: "2026-12-10", supplier_id: "s", lines: [{ sku: "A", qty: "1", price: "1" }] })).toBe(true)
    expect(p(names[0], { date: "2026-12-10", supplier_id: "s", lines: [] })).toBe(false)
    expect(p(names[0], { date: "2026-12-10", supplier_id: "s", lines: [{ sku: "A", qty: "1", price: "1" }], total: "5" })).toBe(false)
    expect(p(names[1], { po_id: po, version: 3 })).toBe(false)
    expect(p(names[2], { po_id: po })).toBe(true)
    expect(p(names[3], { po_id: "x" })).toBe(false)
    expect(p(names[4], { po_id: po, received_at: "2026-12-12", lines: [{ sku: "A", quantity: "2" }] })).toBe(true)
    expect(p(names[4], { po_id: po, received_at: "2026-12-12", lines: [{ sku: "A", quantity: "2", received_at: "2026-12-13" }] })).toBe(false)
    expect(p("finance.purchases.invoice", { date: "2026-12-10", supplier_id: "s", bill_no: "B", lines: [], purchase_order_event_id: po })).toBe(true)
  })
  it("a proposal is validated like a direct call (dry run refuses what ERP refuses)", async () => {
    await expect(getCapability(names[0])!.preview!(ctx("key-aaaaaaaa"), { ...order, required_by: "2026-01-01" } as any)).rejects.toMatchObject({ details: { reason: "erp_contract_violation" } })
  })
})

describe("held chain: release path support and no stranded dependents", () => {
  const bill = (po: string, n = 1) => ({ date: "2026-12-12", supplier_id: "sup_1", bill_no: `B-${n}`, lines: [{ sku: "A", qty: "6", price: "2.5" }], purchase_order_event_id: po })
  /** No pending or sent row may wait for a held row: delivery waits for every dependency to be applied, so that row would never move. */
  const orphans = () => [...rows().values()].filter((r) => ["pending", "sent"].includes(r.status) && (r.depends_on ?? []).some((d: string) => rows().get(d)?.status === "held"))
  const chain = async (env: any, k: string) => {
    const po: any = await recordPurchasing(ctx(`${k}-create-1`), "purchase_order.create", order, env)
    const op: any = await recordPurchasing(ctx(`${k}-open-123`), "purchase_order.opened", { po_id: po.event_id }, env)
    return { po, op }
  }
  it("while the flag is off the whole chain is held, including a linked bill, with a procurement marker and no payload change on replay", async () => {
    const { po, op } = await chain({}, "off")
    const u: any = await recordPurchasing(ctx("off-update-1"), "purchase_order.updated", { po_id: po.event_id, required_by: "2026-12-25" }, {})
    const rc: any = await recordPurchasing(ctx("off-recv-123"), "purchase_order.received", { po_id: po.event_id, received_at: "2026-12-12", lines: [{ sku: "A", quantity: "1" }] }, {})
    const b: any = await recordPurchasing(ctx("off-bill-123"), "purchase.invoiced", bill(po.event_id), {})
    for (const r of [po, op, u, rc, b]) expect(rows().get(r.event_id)).toMatchObject({ status: "held", last_error_reason: HELD_PROCUREMENT_UNCONFIRMED, meta: { procurement: { kind: rows().get(r.event_id).type } } })
    expect(rows().get(b.event_id).depends_on).toEqual([po.event_id, op.event_id])
    expect(orphans()).toEqual([])
    const before = JSON.stringify(rows().get(po.event_id))
    const again: any = await recordPurchasing(ctx("off-create-1"), "purchase_order.create", order, ON)        // same key, flag now on
    expect(again).toMatchObject({ event_id: po.event_id, duplicate: true })
    expect(JSON.stringify(rows().get(po.event_id))).toBe(before)                                                  // still held, payload byte-identical
    await expect(recordPurchasing(ctx("off-create-1"), "purchase_order.create", { ...order, supplier_id: "sup_2" }, ON)).rejects.toMatchObject({ code: "idempotency_conflict" })
    expect(JSON.stringify(rows().get(po.event_id))).toBe(before)
  })
  it("flipping the flag on never leaves a pending dependant behind a held create: every step that waits for a held record is refused", async () => {
    const { po, op } = await chain({}, "hold")
    const attempts: [string, any][] = [
      ["purchase_order.opened", { po_id: po.event_id }],
      ["purchase_order.updated", { po_id: po.event_id, required_by: "2026-12-25" }],
      ["purchase_order.received", { po_id: po.event_id, received_at: "2026-12-12", lines: [{ sku: "A", quantity: "1" }] }],
      ["purchase_order.cancelled", { po_id: po.event_id }],
      ["purchase.invoiced", bill(po.event_id)],
    ]
    let n = 0
    for (const [k, i] of attempts) {
      const key = `on-${++n}-abcdefgh`
      await expect(recordPurchasing(ctx(key), k as any, i, ON)).rejects.toMatchObject({ code: "conflict", details: { reason: "purchase_order_dependency_held" } })
      await expect(previewPurchasing(ctx(key), k as any, i, ON)).rejects.toMatchObject({ details: { reason: "purchase_order_dependency_held" } })
      expect(orphans()).toEqual([])
    }
    expect(rows().size).toBe(2)                                           // nothing was stored by the refused calls
    // Releasing the two held rows (what accounting.release_held does: status only) makes the dependants recordable, in order.
    for (const r of [po, op]) Object.assign(rows().get(r.event_id), { status: "pending", last_error_reason: null })
    const b: any = await recordPurchasing(ctx("on-bill-abcdefgh"), "purchase.invoiced", bill(po.event_id), ON)
    expect(rows().get(b.event_id).status).toBe("pending")
    expect(orphans()).toEqual([])
    // A dead-lettered dependency is refused as well (it would never be applied).
    rows().get(op.event_id).status = "failed_permanent"
    await expect(recordPurchasing(ctx("on-recv-abcdefgh"), "purchase_order.received", { po_id: po.event_id, received_at: "2026-12-12", lines: [{ sku: "A", quantity: "1" }] }, ON)).rejects.toMatchObject({ details: { reason: "purchase_order_not_open" } })
  })
  it("a new order recorded after the flip is not affected by older held orders", async () => {
    await chain({}, "old")
    const fresh: any = await recordPurchasing(ctx("new-create-12"), "purchase_order.create", order, ON)
    const o: any = await recordPurchasing(ctx("new-open-1234"), "purchase_order.opened", { po_id: fresh.event_id }, ON)
    expect(o.waits_for).toEqual([fresh.event_id])
    expect(orphans()).toEqual([])
  })
  it("the dry run of a held step says it is held", async () => {
    const p: any = await previewPurchasing(ctx("prev-1234567"), "purchase_order.create", order, {})
    expect(p.would_enqueue.held).toBe(HELD_PROCUREMENT_UNCONFIRMED)
    expect((await previewPurchasing(ctx("prev-1234568"), "purchase_order.create", order, ON) as any).would_enqueue).not.toHaveProperty("held")
  })
})
