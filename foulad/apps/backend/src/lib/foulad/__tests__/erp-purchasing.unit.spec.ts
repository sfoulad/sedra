import { erpContractViolation } from "../erp/events"
import { getCapability } from "../registry"
import "../capabilities/purchasing"
import { CLEARABLE_TYPES, duplicateBillOf, closedPeriodOverlapping, buildClearEvent, buildInvoiceEvent, buildPaymentEvent, decimalOf, eventIdFor, shapeRow, stateOf, listClearableItems, shapeClearable, encodeClearableCursor, decodeClearableCursor } from "../erp/purchasing"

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

describe("finance.bank.clearable", () => {
  const cap = () => getCapability("finance.bank.clearable")!
  const parse = (input: any) => cap().input.safeParse(input)
  it("is a tenant-scoped read for managers over reports:read that returns untrusted content", () => {
    expect(cap()).toMatchObject({ action: "read", scope: "reports:read", minRole: "manager", tenantScoped: true, returnsUntrustedContent: true })
    expect(cap().minRole).toBe(getCapability("finance.purchases.status")!.minRole)
    expect(cap().humanApproval).toBeFalsy()
  })
  it("validates filters strictly: cleared boolean, ISO dates, limit up to 200", () => {
    expect(parse({}).success).toBe(true)
    expect(parse({ cleared: true, from: "2026-12-01", to: "2026-12-31", limit: 200, cursor: "abc" }).success).toBe(true)
    for (const bad of [{ limit: 201 }, { limit: 0 }, { from: "01/12/2026" }, { to: "2026-12-1" }, { cleared: "maybe" }, { tenant_id: "x" }, { cursor: "x".repeat(300) }]) expect(parse(bad).success).toBe(false)
  })
  it("cursors round-trip and anything else is refused", () => {
    const c = encodeClearableCursor("2026-12-05 10:00:00.123456+00", "erpo_01")
    expect(decodeClearableCursor(c)).toEqual({ at: "2026-12-05 10:00:00.123456+00", id: "erpo_01" })
    for (const bad of ["not-a-cursor", "", Buffer.from("{}").toString("base64url"), Buffer.from("x|y").toString("base64url")]) expect(() => decodeClearableCursor(bad)).toThrow()
  })
  const row = (over: any = {}) => ({ event_id: "pay_1:captured", type: "payment.captured", status: "pending", payload: { date: "2026-12-01", amount: 12.5, customer_name: "Aisha" }, cleared_by_event_id: null, cleared_on: null, ...over })
  it("a payment.reversed journal is clearable and shows its exact decimal amount", () => {
    expect(CLEARABLE_TYPES).toContain("payment.reversed")
    expect(shapeClearable({ ...row(), event_id: "rev_payrec_1:reversed", type: "payment.reversed", payload: { amount: "5.000", date: "2026-12-02" } })).toMatchObject({ type: "payment.reversed", amount: "5.000", clearable: true })
  })

  it("shapes an item: decimal string amount, BHD, party, state and the clearable flag", () => {
    expect(shapeClearable(row())).toEqual({ event_id: "pay_1:captured", type: "payment.captured", amount: "12.500", currency: "BHD", date: "2026-12-01", allocated: "0.000", remaining: "12.500", party: "Aisha", state: "pending", cleared: false, cleared_on: null, cleared_by_event_id: null, clearable: true, reason: null })
    expect(shapeClearable(row({ payload: { date: "2026-12-01", amount: 1 } }))).toMatchObject({ party: null })
    expect(shapeClearable(row({ payload: { date: "2026-12-01", amount: 1, customer_name: "  " } }))).toMatchObject({ party: null })
    expect(shapeClearable(row({ payload: {} }))).toMatchObject({ amount: null, date: null })
    expect(shapeClearable(row({ status: "applied" }))).toMatchObject({ state: "applied", clearable: true })
    expect(shapeClearable(row({ status: "failed_permanent" }))).toMatchObject({ state: "failed", clearable: false, reason: "item_failed", cleared: false })
    expect(shapeClearable(row({ cleared_by_event_id: "bnk_1:cleared", cleared_on: "2026-12-08" }))).toMatchObject({ cleared: true, cleared_on: "2026-12-08", cleared_by_event_id: "bnk_1:cleared", clearable: false, reason: "already_cleared" })
    expect(shapeClearable(row({ status: "failed_permanent", cleared_by_event_id: "bnk_1:cleared", cleared_on: "2026-12-08" }))).toMatchObject({ clearable: false, reason: "already_cleared" })
    expect(shapeClearable(row({ supplier: "Gulf Supplies WLL", type: "purchase.paid", payload: { date: "2026-12-06", amount: 1.25 } }))).toMatchObject({ party: "Gulf Supplies WLL", amount: "1.250" })
  })
  it("every query is scoped to the tenant and ignores failed clearances", async () => {
    const seen: any[] = []
    const db = { raw: async (q: string, p: any[]) => { seen.push({ q, p }); return { rows: [] } } }
    const c = { resolve: () => db }
    await listClearableItems(c, "ten_1", { cleared: false, limit: 25 }, { env: {}, gate: { ok: true } } as any)
    expect(seen.length).toBeGreaterThan(0)
    for (const { q, p } of seen) { expect(q).toMatch(/tenant_id = \?/); expect(p).toContain("ten_1") }
    expect(seen.map((x) => x.q).join(" ")).toMatch(/b\.tenant_id = o\.tenant_id/)
    expect(seen.map((x) => x.q).join(" ")).toMatch(/b\.status in \('pending', 'sent', 'applied'\)/)
  })
})

describe("closed VAT period lookup (finance.vat.close_period refuses an already closed period with 409 period_overlap)", () => {
  it("finds a live filed period of this business overlapping the requested one, other than the event itself", async () => {
    const seen: any[] = []
    const c = (rows: any[]) => ({ resolve: () => ({ raw: async (q: string, p: any[]) => { seen.push({ q, p }); return { rows } } }) })
    expect(await closedPeriodOverlapping(c([{ event_id: "vat_1", period_start: "2026-07-01", period_end: "2026-09-30" }]), "ten_1", "2026-07-01", "2026-09-30", "vat_me")).toMatchObject({ event_id: "vat_1" })
    expect(await closedPeriodOverlapping(c([]), "ten_1", "2026-10-01", "2026-12-31", "vat_me")).toBeNull()
    expect(seen[0].p).toEqual(["ten_1", "vat_me", "2026-09-30", "2026-07-01"])
    expect(seen[0].q).toMatch(/type = 'vat.period_closed'/)
    expect(seen[0].q).toMatch(/status <> 'failed_permanent'/)
    expect(seen[0].q).toMatch(/period_start' <= \? and payload->>'period_end' >= \?/)
  })
})
