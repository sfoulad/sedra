import { erpContractViolation } from "../erp/events"
import { getCapability } from "../registry"
import "../capabilities/purchasing"
import { duplicateBillOf, buildClearEvent, buildInvoiceEvent, buildPaymentEvent, decimalOf, eventIdFor, shapeRow, stateOf } from "../erp/purchasing"

/** Purchasing and bank clearing events: the Core mirror of ERP's events.py rules (purchase.invoiced, purchase.paid, bank.cleared). */
const bill = { date: "2026-12-05", supplier_id: "sup_1", supplier_name: "Gulf Supplies WLL", bill_no: "INV-77", lines: [{ sku: "SYN-WIDGET", qty: "2", price: "1.250" }] }
const id = (t: any, k = "key-12345678") => eventIdFor(t, "tenant_1", { type: "user", id: "user_1" }, k)
const violation = (fn: () => unknown) => { try { fn() } catch (e: any) { return { code: e.code, reason: e.details?.reason, v: e.details?.violation } } return null }

describe("purchasing event ids", () => {
  it("are deterministic per business, actor and key, and valid for ERP", () => {
    expect(id("purchase.invoiced")).toBe(id("purchase.invoiced"))
    expect(id("purchase.invoiced")).not.toBe(id("purchase.invoiced", "key-87654321"))
    expect(eventIdFor("purchase.invoiced", "tenant_2", { type: "user", id: "user_1" }, "key-12345678")).not.toBe(id("purchase.invoiced"))
    expect(eventIdFor("purchase.invoiced", "tenant_1", { type: "user", id: "user_2" }, "key-12345678")).not.toBe(id("purchase.invoiced"))
    expect(id("purchase.invoiced")).toMatch(/^pur_[0-9a-f]{24}:invoiced$/)
    expect(id("purchase.paid")).toMatch(/^ppay_[0-9a-f]{24}:paid$/)
    expect(id("bank.cleared")).toMatch(/^bnk_[0-9a-f]{24}:cleared$/)
  })
})

describe("decimalOf", () => {
  it("takes decimal strings and numbers with at most 3 places", () => {
    expect(decimalOf("12.345", "x")).toBe(12.345)
    expect(decimalOf(5, "x")).toBe(5)
    for (const bad of ["1.2345", "-1", "abc", "", "1e3", NaN, null, undefined, "12345678901"]) expect(violation(() => decimalOf(bad, "amount"))).toMatchObject({ code: "unprocessable", reason: "erp_contract_violation" })
  })
})

describe("purchase.invoiced", () => {
  it("builds an event ERP's contract accepts", () => {
    const ev: any = buildInvoiceEvent(id("purchase.invoiced"), bill as any)
    expect(ev).toMatchObject({ type: "purchase.invoiced", supplier_id: "sup_1", bill_no: "INV-77", vat: true, lines: [{ sku: "SYN-WIDGET", qty: 2, price: 1.25 }] })
    expect(erpContractViolation(ev)).toBeNull()
    expect((buildInvoiceEvent(id("purchase.invoiced"), { ...bill, vat: false } as any) as any).vat).toBe(false)
  })
  it("fails fast with 422 on what ERP would refuse", () => {
    const f = (over: any) => violation(() => buildInvoiceEvent(id("purchase.invoiced"), { ...bill, ...over } as any))
    expect(f({ date: "2026-02-30" })).toMatchObject({ code: "unprocessable", v: expect.stringMatching(/^date/) })
    expect(f({ date: "05/12/2026" })).toMatchObject({ code: "unprocessable" })
    expect(f({ supplier_id: "bad id" })).toMatchObject({ v: expect.stringMatching(/^supplier_id/) })
    expect(f({ bill_no: "" })).toMatchObject({ v: expect.stringMatching(/^bill_no/) })
    expect(f({ supplier_name: "x".repeat(141) })).toMatchObject({ v: expect.stringMatching(/^supplier_name/) })
    expect(f({ vat: "yes" })).toMatchObject({ v: expect.stringMatching(/^vat/) })
    expect(f({ lines: [] })).toMatchObject({ v: expect.stringMatching(/^lines/) })
    expect(f({ lines: Array.from({ length: 201 }, () => bill.lines[0]) })).toMatchObject({ v: expect.stringMatching(/^lines/) })
    expect(f({ lines: [{ sku: "A", qty: "0", price: "1" }] })).toMatchObject({ code: "unprocessable" })
    expect(f({ lines: [{ sku: "A", qty: "1", price: "1.2345" }] })).toMatchObject({ code: "unprocessable" })
    expect(f({ lines: [{ sku: "", qty: "1", price: "1" }] })).toMatchObject({ v: expect.stringMatching(/^lines\[0\]/) })
    expect(f({ lines: [{ sku: "A", qty: "1000001", price: "1" }] })).toMatchObject({ v: expect.stringMatching(/qty/) })
  })
  it("allows a zero price line (ERP does)", () => {
    expect(violation(() => buildInvoiceEvent(id("purchase.invoiced"), { ...bill, lines: [{ sku: "A", qty: "1", price: "0" }] } as any))).toBeNull()
  })
})

describe("purchase.paid", () => {
  const pay = { date: "2026-12-06", purchase_event_id: "pur_0123456789abcdef01234567:invoiced", amount: "1.250" }
  it("builds an accepted event, bank by default", () => {
    const ev: any = buildPaymentEvent(id("purchase.paid"), pay)
    expect(ev).toMatchObject({ type: "purchase.paid", amount: 1.25, paid_from: "bank", purchase_event_id: pay.purchase_event_id })
    expect(erpContractViolation(ev)).toBeNull()
    expect((buildPaymentEvent(id("purchase.paid"), { ...pay, paid_from: "cash" }) as any).paid_from).toBe("cash")
  })
  it("refuses bad input", () => {
    const f = (over: any) => violation(() => buildPaymentEvent(id("purchase.paid"), { ...pay, ...over }))
    expect(f({ amount: "0" })).toMatchObject({ code: "unprocessable" })
    expect(f({ amount: "-5" })).toMatchObject({ code: "unprocessable" })
    expect(f({ paid_from: "card" })).toMatchObject({ v: expect.stringMatching(/^paid_from/) })
    expect(f({ purchase_event_id: "short" })).toMatchObject({ v: expect.stringMatching(/^purchase_event_id/) })
    expect(f({ date: "2026-13-01" })).toMatchObject({ code: "unprocessable" })
  })
})

describe("bank.cleared", () => {
  const ids = ["ppay_0123456789abcdef01234567:paid", "pay_order_1:captured"]
  it("builds an accepted event", () => {
    const ev: any = buildClearEvent(id("bank.cleared"), { date: "2026-12-07", items: ids })
    expect(ev).toEqual({ type: "bank.cleared", event_id: id("bank.cleared"), date: "2026-12-07", items: ids })
    expect(erpContractViolation(ev)).toBeNull()
  })
  it("refuses empty, duplicate, too many and malformed items", () => {
    const f = (items: any) => violation(() => buildClearEvent(id("bank.cleared"), { date: "2026-12-07", items }))
    expect(f([])).toMatchObject({ v: expect.stringMatching(/^items/) })
    expect(f([ids[0], ids[0]])).toMatchObject({ v: expect.stringMatching(/^items/) })
    expect(f(["short"])).toMatchObject({ v: expect.stringMatching(/^items/) })
    expect(f(Array.from({ length: 201 }, (_, i) => `pay_order_${String(i).padStart(4, "0")}:captured`))).toMatchObject({ v: expect.stringMatching(/^items/) })
    expect(f("x")).toMatchObject({ v: expect.stringMatching(/^items/) })
  })
})

describe("status shape", () => {
  it("maps outbox rows to pending, applied and failed with a reason", () => {
    expect(stateOf({ status: "pending" })).toBe("pending")
    expect(stateOf({ status: "sent" })).toBe("pending")
    expect(stateOf({ status: "applied" })).toBe("applied")
    expect(stateOf({ status: "failed_permanent" })).toBe("failed")
    const failed = shapeRow({ event_id: "ppay_x:paid", type: "purchase.paid", status: "failed_permanent", last_error_reason: "http_422", attempts: 1, depends_on: ["pur_y:invoiced"], payload: { date: "2026-12-06", amount: 1.25, paid_from: "bank", purchase_event_id: "pur_y:invoiced" } })
    expect(failed).toMatchObject({ state: "failed", failure_reason: "http_422", retry_reason: null, amount: "1.250", waits_for: ["pur_y:invoiced"] })
    expect(shapeRow({ event_id: "pur_x:invoiced", type: "purchase.invoiced", status: "pending", last_error_reason: "http_503", payload: { lines: [{}, {}], bill_no: "B1", supplier_id: "s" } })).toMatchObject({ state: "pending", failure_reason: null, retry_reason: "http_503", lines: 2, erp_document: null })
    expect(shapeRow({ event_id: "bnk_x:cleared", type: "bank.cleared", status: "applied", erp_document: "ACC-PAY-1", payload: { items: ["a", "b", "c"] } })).toMatchObject({ state: "applied", erp_document: "ACC-PAY-1", items: 3 })
  })
})

describe("duplicate bill lookup", () => {
  it("looks for a live bill of this business with the same supplier and bill number, other than the event itself", async () => {
    const seen: any[] = []
    const db = (rows: any[]) => ({ raw: async (q: string, p: any[]) => { seen.push({ q, p }); return { rows } } })
    expect(await duplicateBillOf(null, "ten_1", "sup_1", "INV-77", "pur_me:invoiced", db([{ event_id: "pur_other:invoiced" }]))).toBe("pur_other:invoiced")
    expect(await duplicateBillOf(null, "ten_1", "sup_1", "INV-77", "pur_me:invoiced", db([]))).toBeNull()
    expect(seen[0].p).toEqual(["ten_1", "sup_1", "INV-77", "pur_me:invoiced"])
    expect(seen[0].q).toMatch(/status <> 'failed_permanent'/)
    expect(seen[0].q).toMatch(/tenant_id = \?/)
  })
})

describe("schema limits match the contract (200 lines, 200 items)", () => {
  const parse = (name: string, input: any) => getCapability(name)!.input.safeParse(input).success
  const line = { sku: "A", qty: "1", price: "1" }
  const id = (i: number) => `pay_order_${String(i).padStart(4, "0")}:captured`
  it("accepts 200 and refuses 201 at the schema", () => {
    const inv = (n: number) => ({ date: "2026-12-05", supplier_id: "s", bill_no: "b", lines: Array.from({ length: n }, () => line) })
    expect(parse("finance.purchases.invoice", inv(200))).toBe(true)
    expect(parse("finance.purchases.invoice", inv(201))).toBe(false)
    expect(parse("finance.bank.clear", { date: "2026-12-07", items: Array.from({ length: 200 }, (_, i) => id(i)) })).toBe(true)
    expect(parse("finance.bank.clear", { date: "2026-12-07", items: Array.from({ length: 201 }, (_, i) => id(i)) })).toBe(false)
  })
})
