/**
 * Supplier master (supplier.upserted), supplier credit notes (purchase.returned) and their refunds (purchase.refunded):
 * Core's mirror of sedra-erp events.py / purchasing_events.py (ERP main, docs/core-contracts/erp-expenses.md and
 * erp-purchasing-banking.md) and the capability flows against an in-memory outbox stand-in (no ERP is contacted).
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
    const row = { event_id: i.eventId, tenant_id: i.tenantId, type: i.type, status: "pending", payload: i.event, depends_on: i.dependsOn ?? [], meta: i.meta ?? null, attempts: 0, created_at: `2026-12-16T10:00:0${rows.size}Z` }
    rows.set(i.eventId, row)
    return { status: "enqueued", row }
  },
}))
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { erpContractViolation } from "../erp/events"
import { buildAdvanceEvent, buildAllocationEvent, buildInvoiceEvent, buildRefundEvent, buildReturnEvent, buildSupplierEvent, eventIdFor, listSuppliers, previewPurchasing, recordPurchasing, shapeRow } from "../erp/purchasing"
import { getCapability } from "../registry"
import "../capabilities/purchasing"

const rows = (): Map<string, any> => G.__rows
const actor = { type: "user", id: "user_1" }
const pg = {
  raw: async (q: string, p: any[]) => {
    if (/select event_id, payload, \(payload->>'version'\)::int/.test(q)) {
      const hits = [...rows().values()].filter((r) => r.tenant_id === p[0] && r.type === "supplier.upserted" && r.status !== "failed_permanent" && r.payload.supplier_id === p[1]).sort((a, b) => b.payload.version - a.payload.version)
      return { rows: hits.slice(0, 1).map((r) => ({ event_id: r.event_id, version: r.payload.version, payload: r.payload })) }
    }
    return { rows: [] }
  },
  transaction: async (fn: any) => fn(pg),
}
const c: any = { resolve: (k: string) => (k === ContainerRegistrationKeys.PG_CONNECTION ? pg : undefined) }
const ctx = (key: string, tenantId = "ten_1"): any => ({ container: c, actor, tenantId, requestId: "req_1", idempotencyKey: key })
const seedBill = (tenant = "ten_1", status = "applied", id = "pur_0123456789abcdef01234567:invoiced") => { rows().set(id, { event_id: id, tenant_id: tenant, type: "purchase.invoiced", status, payload: {} }); return id }

beforeEach(() => rows().clear())

describe("supplier.upserted", () => {
  const sup = { supplier_id: "sup_1", name_en: "Gulf Supplies WLL", name_ar: "الخليج", vat_number: "200012345600003", email: "Ap@Gulf.example", phone: "+973 1700 0000", commercial_registration: "CR-123", billing_address: { line1: "Road 1", city: "Manama" } }
  it("builds an event ERP accepts (dateless, versioned, email lowercased)", () => {
    const ev: any = buildSupplierEvent(eventIdFor("supplier.upserted", "ten_1", actor, "key-12345678"), 1, sup)
    expect(ev).toMatchObject({ type: "supplier.upserted", version: 1, email: "ap@gulf.example", billing_address: { line1: "Road 1", city: "Manama" } })
    expect(ev.date).toBeUndefined()
    expect(erpContractViolation(ev)).toBeNull()
  })
  it("fails fast on what ERP refuses", () => {
    const v = (o: any) => { try { buildSupplierEvent("sup_0123456789abcdef01234567:upserted", 1, { ...sup, ...o }) } catch (e: any) { return e.details?.violation } return null }
    expect(v({ name_en: "" })).toMatch(/name_en/)
    expect(v({ supplier_id: "bad id" })).toMatch(/supplier_id/)
    expect(v({ vat_number: "12" })).toMatch(/vat_number/)
    expect(v({ email: "nope" })).toMatch(/email/)
    expect(v({ phone: "abc" })).toMatch(/phone/)
    expect(v({ commercial_registration: "!" })).toMatch(/commercial_registration/)
    expect(v({ billing_address: { line1: "x" } })).toMatch(/billing_address/)
    expect(getCapability("finance.purchases.suppliers.upsert")!.input.safeParse({ supplier_id: "s", name_en: "A", billing_address: { line1: "x", city: "y", zip: "1" } }).success).toBe(false)
  })
  it("numbers versions per supplier and chains each save after the previous one", async () => {
    const a: any = await recordPurchasing(ctx("key-aaaaaaaa"), "supplier.upserted", sup, {})
    const b: any = await recordPurchasing(ctx("key-bbbbbbbb"), "supplier.upserted", { ...sup, name_en: "Gulf Supplies Co" }, {})
    const other: any = await recordPurchasing(ctx("key-cccccccc"), "supplier.upserted", { ...sup, supplier_id: "sup_2" }, {})
    expect(rows().get(a.event_id).payload.version).toBe(1)
    expect(rows().get(b.event_id).payload.version).toBe(2)
    expect(b.waits_for).toEqual([a.event_id])
    expect(rows().get(other.event_id).payload.version).toBe(1)
    expect(other.waits_for).toEqual([])
  })
  it("a save that omits fields keeps what is stored; null clears one; the preview shows the complete record", async () => {
    const full = { supplier_id: "sup_m", name_en: "Merge Co", email: "ap@merge.example", vat_number: "200012345600003", phone: "+973 1700 0000", billing_address: { line1: "Road 1", city: "Manama" } }
    await recordPurchasing(ctx("key-merge-001"), "supplier.upserted", full, {})
    const prev: any = await previewPurchasing(ctx("key-merge-002"), "supplier.upserted", { supplier_id: "sup_m", name_en: "Merge Co 2" }, {})
    expect(prev.would_enqueue.event).toMatchObject({ version: 2, name_en: "Merge Co 2", email: "ap@merge.example", vat_number: "200012345600003", phone: "+973 1700 0000", billing_address: { line1: "Road 1", city: "Manama" } })
    const kept: any = await recordPurchasing(ctx("key-merge-002"), "supplier.upserted", { supplier_id: "sup_m", name_en: "Merge Co 2" }, {})
    expect(rows().get(kept.event_id).payload).toMatchObject({ email: "ap@merge.example", vat_number: "200012345600003", billing_address: { city: "Manama" } })
    const cleared: any = await recordPurchasing(ctx("key-merge-003"), "supplier.upserted", { supplier_id: "sup_m", name_en: "Merge Co 2", email: null, billing_address: null }, {})
    const p = rows().get(cleared.event_id).payload
    expect(p.version).toBe(3)
    expect(p.email).toBeUndefined()
    expect(p.billing_address).toBeUndefined()
    expect(p.vat_number).toBe("200012345600003")
    expect(erpContractViolation(p)).toBeNull()
  })
  it("a reused key with different content is idempotency_conflict, the same content a replay", async () => {
    await recordPurchasing(ctx("key-reuse-001"), "supplier.upserted", sup, {})
    await expect(recordPurchasing(ctx("key-reuse-001"), "supplier.upserted", { ...sup, name_en: "Someone Else" }, {})).rejects.toMatchObject({ code: "idempotency_conflict" })
    expect(await recordPurchasing(ctx("key-reuse-001"), "supplier.upserted", { ...sup }, {})).toMatchObject({ duplicate: true })
    expect(rows().size).toBe(1)
  })
  it("a replay with the same key returns the same event and adds no version", async () => {
    const a: any = await recordPurchasing(ctx("key-aaaaaaaa"), "supplier.upserted", sup, {})
    const again: any = await recordPurchasing(ctx("key-aaaaaaaa"), "supplier.upserted", sup, {})
    expect(again).toMatchObject({ event_id: a.event_id, duplicate: true })
    expect(rows().size).toBe(1)
  })
  it("another business's version history is not seen", async () => {
    await recordPurchasing(ctx("key-aaaaaaaa", "ten_1"), "supplier.upserted", sup, {})
    const o: any = await recordPurchasing(ctx("key-aaaaaaaa", "ten_2"), "supplier.upserted", sup, {})
    expect(rows().get(o.event_id).payload.version).toBe(1)
  })
})

describe("purchase.returned (supplier credit note)", () => {
  const ret = (bill: string, over: any = {}) => ({ date: "2026-12-10", purchase_event_id: bill, lines: [{ sku: "SYN-WIDGET", qty: "1" }], reason: "damaged", ...over })
  it("builds an accepted event: ERP key set, no prices, distinct skus, id within 90 chars", () => {
    const id = eventIdFor("purchase.returned", "ten_1", actor, "key-12345678")
    expect(id.length).toBeLessThanOrEqual(90)
    const ev: any = buildReturnEvent(id, ret("pur_0123456789abcdef01234567:invoiced"))
    expect(ev).toEqual({ type: "purchase.returned", event_id: id, date: "2026-12-10", purchase_event_id: "pur_0123456789abcdef01234567:invoiced", lines: [{ sku: "SYN-WIDGET", qty: 1 }], reason: "damaged" })
    expect(erpContractViolation(ev)).toBeNull()
    expect(erpContractViolation({ ...ev, lines: [{ sku: "A", qty: 1 }, { sku: "A", qty: 1 }] })).toMatch(/duplicate sku/)
    expect(erpContractViolation({ ...ev, lines: [{ sku: "A", qty: 1, price: 2 }] })).toMatch(/lines\[0\]/)
    expect(erpContractViolation({ ...ev, event_id: "x".repeat(91) })).toMatch(/90/)
    expect(erpContractViolation({ ...ev, extra: 1 })).toMatch(/unknown field/)
  })
  it("fails fast on bad quantities and dates", () => {
    const f = (o: any) => { try { buildReturnEvent("pret_0123456789abcdef01234567:returned", ret("pur_0123456789abcdef01234567:invoiced", o)) } catch (e: any) { return e.code } return null }
    expect(f({ lines: [{ sku: "A", qty: "0" }] })).toBe("unprocessable")
    expect(f({ lines: [] })).toBe("unprocessable")
    expect(f({ date: "2026-02-30" })).toBe("unprocessable")
  })
  it("waits for the bill and refuses a bill of another business, an unknown id and a failed bill", async () => {
    const bill = seedBill()
    const r: any = await recordPurchasing(ctx("key-aaaaaaaa"), "purchase.returned", ret(bill), {})
    expect(r).toMatchObject({ type: "purchase.returned", waits_for: [bill], lines: 1, reason: "damaged" })
    const other = seedBill("ten_2", "applied", "pur_ffffffffffffffffffffffff:invoiced")
    await expect(recordPurchasing(ctx("key-bbbbbbbb"), "purchase.returned", ret(other), {})).rejects.toMatchObject({ details: { reason: "bill_not_found" } })
    await expect(recordPurchasing(ctx("key-cccccccc"), "purchase.returned", ret("pur_unknown0000000000000000:invoiced"), {})).rejects.toMatchObject({ details: { reason: "bill_not_found" } })
    const failed = seedBill("ten_1", "failed_permanent", "pur_eeeeeeeeeeeeeeeeeeeeeeee:invoiced")
    await expect(recordPurchasing(ctx("key-dddddddd"), "purchase.returned", ret(failed), {})).rejects.toMatchObject({ details: { reason: "bill_failed" } })
    expect(rows().size).toBe(4) // the 3 seeded bills and the one accepted return
  })
  it("a payment id is not a bill", async () => {
    rows().set("ppay_0123456789abcdef01234567:paid", { event_id: "ppay_0123456789abcdef01234567:paid", tenant_id: "ten_1", type: "purchase.paid", status: "applied", payload: {} })
    await expect(recordPurchasing(ctx("key-aaaaaaaa"), "purchase.returned", ret("ppay_0123456789abcdef01234567:paid"), {})).rejects.toMatchObject({ details: { reason: "bill_not_found" } })
  })
  it("a dry run enqueues nothing", async () => {
    const bill = seedBill()
    const p: any = await previewPurchasing(ctx("key-aaaaaaaa"), "purchase.returned", ret(bill), {})
    expect(p.would_enqueue).toMatchObject({ type: "purchase.returned", waits_for: [bill] })
    expect(rows().size).toBe(1)
  })
})

describe("purchase.refunded", () => {
  const retRow = (status = "applied", tenant = "ten_1", id = "pret_0123456789abcdef01234567:returned") => { rows().set(id, { event_id: id, tenant_id: tenant, type: "purchase.returned", status, payload: {} }); return id }
  it("builds an accepted event, bank by default", () => {
    const id = eventIdFor("purchase.refunded", "ten_1", actor, "key-12345678")
    const ev: any = buildRefundEvent(id, { date: "2026-12-11", purchase_return_event_id: "pret_0123456789abcdef01234567:returned", amount: "2.750" })
    expect(ev).toMatchObject({ type: "purchase.refunded", amount: 2.75, paid_to: "bank" })
    expect(erpContractViolation(ev)).toBeNull()
    expect(erpContractViolation({ ...ev, paid_to: "card" })).toMatch(/paid_to/)
    expect(erpContractViolation({ ...ev, amount: 0 })).toMatch(/amount/)
    expect(erpContractViolation({ ...ev, paid_from: "bank" })).toMatch(/unknown field/)
  })
  it("waits for the return and refuses a bill id, another business's return and a failed return", async () => {
    const ret = retRow()
    const r: any = await recordPurchasing(ctx("key-aaaaaaaa"), "purchase.refunded", { date: "2026-12-11", purchase_return_event_id: ret, amount: "1.000", paid_to: "cash" }, {})
    expect(r).toMatchObject({ type: "purchase.refunded", waits_for: [ret], amount: "1.000", paid_to: "cash" })
    const bill = seedBill()
    await expect(recordPurchasing(ctx("key-bbbbbbbb"), "purchase.refunded", { date: "2026-12-11", purchase_return_event_id: bill, amount: "1" }, {})).rejects.toMatchObject({ details: { reason: "return_not_found" } })
    const other = retRow("applied", "ten_2", "pret_ffffffffffffffffffffffff:returned")
    await expect(recordPurchasing(ctx("key-cccccccc"), "purchase.refunded", { date: "2026-12-11", purchase_return_event_id: other, amount: "1" }, {})).rejects.toMatchObject({ details: { reason: "return_not_found" } })
    const failed = retRow("failed_permanent", "ten_1", "pret_eeeeeeeeeeeeeeeeeeeeeeee:returned")
    await expect(recordPurchasing(ctx("key-dddddddd"), "purchase.refunded", { date: "2026-12-11", purchase_return_event_id: failed, amount: "1" }, {})).rejects.toMatchObject({ details: { reason: "return_failed" } })
  })
})

describe("supplier advances", () => {
  const advRow = (supplier = "sup_1", status = "applied", tenant = "ten_1", id = "sadv_0123456789abcdef01234567:paid") => { rows().set(id, { event_id: id, tenant_id: tenant, type: "supplier.advance_paid", status, payload: { supplier_id: supplier } }); return id }
  const billRow = (supplier = "sup_1", id = "pur_0123456789abcdef01234567:invoiced") => { rows().set(id, { event_id: id, tenant_id: "ten_1", type: "purchase.invoiced", status: "applied", payload: { supplier_id: supplier } }); return id }
  it("builds events ERP accepts: bank by default, exact amounts, no unknown fields", () => {
    const a: any = buildAdvanceEvent(eventIdFor("supplier.advance_paid", "ten_1", actor, "key-12345678"), { date: "2026-12-10", supplier_id: "sup_1", supplier_name: "Gulf", amount: "10.250", reference: "R-1" })
    expect(a).toMatchObject({ type: "supplier.advance_paid", amount: 10.25, paid_from: "bank", reference: "R-1" })
    expect(erpContractViolation(a)).toBeNull()
    expect(erpContractViolation({ ...a, paid_from: "card" })).toMatch(/paid_from/)
    expect(erpContractViolation({ ...a, amount: 0 })).toMatch(/amount/)
    expect(erpContractViolation({ ...a, currency: "BHD" })).toMatch(/unknown field/)
    expect(() => buildAdvanceEvent("sadv_0123456789abcdef01234567:paid", { date: "2026-12-10", supplier_id: "sup_1", amount: "1.2345" })).toThrow()
    const al: any = buildAllocationEvent(eventIdFor("supplier.advance_allocated", "ten_1", actor, "key-12345678"), { date: "2026-12-10", advance_event_id: "sadv_0123456789abcdef01234567:paid", purchase_event_id: "pur_0123456789abcdef01234567:invoiced", amount: "4.000" })
    expect(al).toMatchObject({ type: "supplier.advance_allocated", amount: 4 })
    expect(erpContractViolation(al)).toBeNull()
    expect(erpContractViolation({ ...al, advance_event_id: "x" })).toMatch(/advance_event_id/)
    expect(erpContractViolation({ ...al, supplier_id: "s" })).toMatch(/unknown field/)
  })
  it("advances on a bill follow the ERP contract: 1 to 20, each once, positive exact amounts", () => {
    const base = { date: "2026-12-10", supplier_id: "sup_1", bill_no: "B-1", lines: [{ sku: "A", qty: "1", price: "2" }] }
    const adv = "sadv_0123456789abcdef01234567:paid"
    const ev: any = buildInvoiceEvent("pur_0123456789abcdef01234567:invoiced", { ...base, advances: [{ advance_event_id: adv, amount: "1.500" }] })
    expect(ev.advances).toEqual([{ advance_event_id: adv, amount: 1.5 }])
    expect(erpContractViolation(ev)).toBeNull()
    expect(buildInvoiceEvent("pur_0123456789abcdef01234567:invoiced", base).advances).toBeUndefined()
    expect(erpContractViolation({ ...ev, advances: [] })).toMatch(/advances/)
    expect(erpContractViolation({ ...ev, advances: [ev.advances[0], ev.advances[0]] })).toMatch(/duplicate/)
    expect(erpContractViolation({ ...ev, advances: [{ advance_event_id: adv, amount: 1, note: "x" }] })).toMatch(/advances/)
    expect(erpContractViolation({ ...ev, advances: Array.from({ length: 21 }, (_, i) => ({ advance_event_id: `sadv_${String(i).padStart(10, "0")}`, amount: 1 })) })).toMatch(/advances/)
  })
  it("an allocation waits for its advance and its bill, and refuses foreign, failed, wrong-type and other-supplier ones", async () => {
    const adv = advRow(), bill = billRow()
    const r: any = await recordPurchasing(ctx("key-aaaaaaaa"), "supplier.advance_allocated", { date: "2026-12-11", advance_event_id: adv, purchase_event_id: bill, amount: "2.000" }, {})
    expect(r).toMatchObject({ type: "supplier.advance_allocated", waits_for: [adv, bill], amount: "2.000" })
    const run = (a: string, b: string, key: string) => recordPurchasing(ctx(key), "supplier.advance_allocated", { date: "2026-12-11", advance_event_id: a, purchase_event_id: b, amount: "1" }, {})
    await expect(run(bill, bill, "key-bbbbbbbb")).rejects.toMatchObject({ details: { reason: "advance_not_found" } })
    await expect(run(advRow("sup_1", "applied", "ten_2", "sadv_ffffffffffffffffffffffff:paid"), bill, "key-cccccccc")).rejects.toMatchObject({ details: { reason: "advance_not_found" } })
    await expect(run(advRow("sup_1", "failed_permanent", "ten_1", "sadv_eeeeeeeeeeeeeeeeeeeeeeee:paid"), bill, "key-dddddddd")).rejects.toMatchObject({ details: { reason: "advance_failed" } })
    await expect(run(adv, adv, "key-eeeeeeee")).rejects.toMatchObject({ details: { reason: "bill_not_found" } })
    await expect(run(adv, billRow("sup_2", "pur_aaaaaaaaaaaaaaaaaaaaaaaa:invoiced"), "key-ffffffff")).rejects.toMatchObject({ details: { reason: "advance_supplier_mismatch" } })
  })
  it("a bill that names advances waits for them and refuses an advance of another supplier", async () => {
    const adv = advRow()
    const bill = { date: "2026-12-11", bill_no: "B-9", lines: [{ sku: "A", qty: "1", price: "2" }], advances: [{ advance_event_id: adv, amount: "1" }] }
    const r: any = await recordPurchasing(ctx("key-aaaaaaaa"), "purchase.invoiced", { ...bill, supplier_id: "sup_1" }, {})
    expect(r.waits_for).toEqual([adv])
    await expect(recordPurchasing(ctx("key-bbbbbbbb"), "purchase.invoiced", { ...bill, supplier_id: "sup_2", bill_no: "B-10" }, {})).rejects.toMatchObject({ details: { reason: "advance_supplier_mismatch" } })
    await expect(recordPurchasing(ctx("key-cccccccc"), "purchase.invoiced", { ...bill, supplier_id: "sup_1", bill_no: "B-11", advances: [{ advance_event_id: "sadv_9999999999999999:paid", amount: "1" }] }, {})).rejects.toMatchObject({ details: { reason: "advance_not_found" } })
  })
  it("status rows summarise them", () => {
    expect(shapeRow({ event_id: "e", type: "supplier.advance_paid", status: "applied", payload: { date: "2026-12-10", supplier_id: "s", amount: 2, paid_from: "cash" } })).toMatchObject({ supplier_id: "s", amount: "2.000", paid_from: "cash" })
    expect(shapeRow({ event_id: "e", type: "supplier.advance_allocated", status: "failed_permanent", last_error_reason: "advance_not_available", payload: { amount: 1, advance_event_id: "a", purchase_event_id: "b" } })).toMatchObject({ amount: "1.000", state: "failed", failure_reason: "advance_not_available" })
  })
})

describe("capabilities", () => {
  it("are manager-level purchasing writes that an AI assistant can only propose", () => {
    for (const n of ["finance.purchases.suppliers.upsert", "finance.purchases.return", "finance.purchases.refund", "finance.purchases.advance", "finance.purchases.advance_allocate"]) {
      expect(getCapability(n)).toMatchObject({ action: "write", scope: "orders:write", permission: "purchasing.manage", tenantScoped: true, humanApproval: true })
    }
  })
  it("validate strictly", () => {
    const p = (n: string, i: any) => getCapability(n)!.input.safeParse(i).success
    expect(p("finance.purchases.suppliers.upsert", { supplier_id: "s", name_en: "A" })).toBe(true)
    expect(p("finance.purchases.suppliers.upsert", { supplier_id: "s", name_en: "A", version: 3 })).toBe(false)
    expect(p("finance.purchases.return", { date: "2026-12-10", purchase_event_id: "pur_0123456789abcdef01234567:invoiced", lines: [{ sku: "A", qty: "1" }] })).toBe(true)
    expect(p("finance.purchases.return", { date: "2026-12-10", purchase_event_id: "pur_0123456789abcdef01234567:invoiced", lines: [{ sku: "A", qty: "1", price: "2" }] })).toBe(false)
    expect(p("finance.purchases.refund", { date: "2026-12-10", purchase_return_event_id: "pret_0123456789abcdef01234567:returned", amount: "1", paid_to: "card" })).toBe(false)
    expect(getCapability("finance.purchases.status")!.input.safeParse({ type: "purchase.returned" }).success).toBe(true)
  })
})

describe("status rows and the supplier list", () => {
  it("summarise the new types without leaking anything beyond the event", () => {
    expect(shapeRow({ event_id: "e", type: "supplier.upserted", status: "applied", payload: { supplier_id: "s", version: 2, name_en: "A", email: "x@y.example" } })).toMatchObject({ supplier_id: "s", version: 2, name_en: "A" })
    expect(JSON.stringify(shapeRow({ event_id: "e", type: "supplier.upserted", status: "applied", payload: { supplier_id: "s", version: 2, name_en: "A", email: "x@y.example" } }))).not.toContain("x@y.example")
    expect(shapeRow({ event_id: "e", type: "purchase.returned", status: "pending", payload: { date: "2026-12-10", purchase_event_id: "p", lines: [{}, {}] } })).toMatchObject({ lines: 2, state: "pending" })
    expect(shapeRow({ event_id: "e", type: "purchase.refunded", status: "failed_permanent", last_error_reason: "refund_exceeds_debit_note", payload: { amount: 1, paid_to: "bank" } })).toMatchObject({ amount: "1.000", paid_to: "bank", state: "failed", failure_reason: "refund_exceeds_debit_note" })
  })
  it("lists a supplier known only from its master record, scoped to the tenant", async () => {
    const seen: any[] = []
    const db = { raw: async (q: string, p: any[]) => { seen.push({ q, p }); return { rows: [{ supplier_id: "sup_9", name: "Master Only", bills: 0, last_bill_date: null, master: { name_ar: "م", email: "a@b.example", version: 3 } }] } } }
    const out: any = await listSuppliers({}, "ten_1", { q: "mas" }, db)
    expect(out.suppliers[0]).toMatchObject({ supplier_id: "sup_9", name: "Master Only", bills: 0, email: "a@b.example", master_version: 3 })
    expect(seen[0].p.slice(0, 2)).toEqual(["ten_1", "ten_1"])
    expect(seen[0].q).toMatch(/type = 'supplier.upserted'/)
    expect(seen[0].q).toMatch(/status <> 'failed_permanent'/)
  })
})
