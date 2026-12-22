jest.mock("../scope", () => ({ TenantScope: {} }))
jest.mock("@medusajs/framework/utils", () => ({ ...jest.requireActual("@medusajs/framework/utils"), ContainerRegistrationKeys: { ...jest.requireActual("@medusajs/framework/utils").ContainerRegistrationKeys, PG_CONNECTION: "__pg" } }))
jest.mock("../erp/feed", () => ({ erpFeedStatus: jest.fn() }))
jest.mock("../erp/outbox", () => ({ ...jest.requireActual("../erp/outbox"), erpEligible: jest.fn(), enqueueErpEvent: jest.fn(), findByEventId: jest.fn() }))
jest.mock("../erp/business", () => ({ ...jest.requireActual("../erp/business"), erpBusinessOf: jest.fn() }))
jest.mock("../erp/purchasing", () => ({ ...jest.requireActual("../erp/purchasing"), latestSupplierEvent: jest.fn() }))
import { erpContractViolation } from "../erp/events"
import { erpBusinessOf } from "../erp/business"
import { enqueueErpEvent, erpEligible, findByEventId } from "../erp/outbox"
import { latestSupplierEvent, buildVatPaymentEvent } from "../erp/purchasing"
import { buildOpeningBalanceEvent, buildOpeningPayableEvent, openingBalanceEventId, openingLineId, openingPayableEventId, prepareOpeningSet, sendOpeningLedger } from "../accounting-setup-opening"

const T = "ten_test0001"
const actor: any = { type: "user", id: "usr_1", correlation_id: null }
const set = (lines: any[]) => ({ as_of: "2026-01-01", lines })
const row = (o: any) => ({ id: `erpob_${o.line_id}`, tenant_id: T, as_of: "2026-01-01", status: "captured", ...o })

describe("opening.payable and opening.balance (ERP erp-accounting-setup.md)", () => {
  it("a payable with a supplier is sendable, one without is held, and the supplier is part of its line id", () => {
    const r = prepareOpeningSet(T, set([
      { kind: "payable", reference: "BILL-1", amount: "40.000", supplier_id: "sup_a", supplier_name: "Gulf Foods", due_date: "2026-02-01" },
      { kind: "payable", reference: "BILL-1", amount: "10.000", supplier_id: "sup_b" },
      { kind: "payable", reference: "BILL-9", amount: "5.000" },
      { kind: "bank", reference: "BBK", amount: "40.000" },
      { kind: "cash", reference: "till", amount: "15.000" },
    ]), "2026-12-11")
    expect(r.lines.map((l) => [l.kind, l.status, l.held_reason])).toEqual([["payable", "captured", null], ["payable", "captured", null], ["payable", "held", "erp_requires_supplier_reference"], ["bank", "captured", null], ["cash", "captured", null]])
    expect(r.lines[0].line_id).not.toBe(r.lines[1].line_id)
    expect(r.lines[0].line_id).toBe(openingLineId(T, "payable", "BILL-1", "2026-01-01", "sup_a"))
    expect(openingLineId(T, "bank", "BBK", "2026-01-01")).toBe(openingLineId(T, "bank", "BBK", "2026-01-01", null))
  })
  it("refuses supplier fields on another kind, a bad due date and a bill number ERP would refuse", () => {
    const why = (l: any) => { try { prepareOpeningSet(T, set([l]), "2026-12-11") } catch (e: any) { return e.details?.reason } }
    expect(why({ kind: "bank", reference: "b", amount: "1.000", supplier_id: "sup_a" })).toBe("supplier_fields_only_for_payable")
    expect(why({ kind: "payable", reference: "b", amount: "1.000", supplier_id: "sup_a", due_date: "2025-12-31" })).toBe("invalid_due_date")
    expect(why({ kind: "payable", reference: "b", amount: "1.000", supplier_id: "sup_a", due_date: "2026-02-30" })).toBe("invalid_due_date")
    expect(why({ kind: "payable", reference: "bill with spaces", amount: "1.000", supplier_id: "sup_a" })).toBe("invalid_bill_reference")
  })
  it("builds the wire events exactly as the ERP validates them (exact thousandths, one equity line for bank plus cash)", () => {
    const p: any = buildOpeningPayableEvent(row({ line_id: "ob_x", kind: "payable", reference: "BILL-1", amount: "40.500", supplier_id: "sup_a", supplier_name: "Gulf Foods", due_date: "2026-02-01" }))
    expect(p).toEqual({ type: "opening.payable", event_id: "ob_x:payable", date: "2026-01-01", supplier_id: "sup_a", supplier_name: "Gulf Foods", bill_no: "BILL-1", amount: 40.5, due_date: "2026-02-01" })
    expect(erpContractViolation(p)).toBeNull()
    expect(openingPayableEventId("ob_x")).toBe("ob_x:payable")
    const b: any = buildOpeningBalanceEvent(T, [
      row({ line_id: "1", kind: "bank", reference: "BBK", amount: "0.100" }), row({ line_id: "2", kind: "bank", reference: "BK1", amount: "0.200" }),
      row({ line_id: "3", kind: "bank", reference: "other", amount: "0.300" }), row({ line_id: "4", kind: "cash", reference: "till", amount: "0.400" }),
    ], new Set(["BK1"]))
    expect(b.lines).toEqual([{ kind: "bank", amount: 0.4 }, { kind: "bank", amount: 0.2, bank_account_code: "BK1" }, { kind: "cash", amount: 0.4 }, { kind: "equity", amount: 1, equity_account: "opening_balance_equity" }])
    expect(b.event_id).toBe(openingBalanceEventId(T, "2026-01-01"))
    expect(openingBalanceEventId("ten_other001", "2026-01-01")).not.toBe(b.event_id)
    expect(erpContractViolation(b)).toBeNull()
  })
  it("the contract mirror refuses what the ERP refuses", () => {
    const ok = { type: "opening.balance", event_id: "ob_balance_0001", date: "2026-01-01", lines: [{ kind: "bank", amount: 5 }, { kind: "equity", amount: 5 }] }
    expect(erpContractViolation(ok)).toBeNull()
    expect(erpContractViolation({ ...ok, lines: [{ kind: "bank", amount: 5 }, { kind: "equity", amount: 4.999 }] })).toMatch(/must equal equity/)
    expect(erpContractViolation({ ...ok, lines: [{ kind: "bank", amount: 5 }, { kind: "bank", amount: 5 }] })).toMatch(/twice|at least one bank or cash line and one equity/)
    expect(erpContractViolation({ ...ok, lines: [{ kind: "bank", amount: 5, equity_account: "capital" }, { kind: "equity", amount: 5 }] })).toMatch(/equity_account/)
    expect(erpContractViolation({ ...ok, extra: 1 })).toMatch(/unknown field/)
    const pay = { type: "opening.payable", event_id: "ob_x1234567:payable", date: "2026-01-01", supplier_id: "s1", bill_no: "B1", amount: 1 }
    expect(erpContractViolation(pay)).toBeNull()
    expect(erpContractViolation({ ...pay, due_date: "2025-12-31" })).toMatch(/due_date/)
    expect(erpContractViolation({ ...pay, amount: 1.0005 })).toMatch(/amount/)
    expect(erpContractViolation({ ...pay, bill_no: "a b" })).toMatch(/bill_no/)
  })
})

describe("sendOpeningLedger", () => {
  const eligible = erpEligible as jest.Mock, enqueue = enqueueErpEvent as jest.Mock, found = findByEventId as jest.Mock, biz = erpBusinessOf as jest.Mock, master = latestSupplierEvent as jest.Mock
  const rows = () => [
    row({ line_id: "ob_p1", kind: "payable", reference: "BILL-1", amount: "40.000", supplier_id: "sup_a" }),
    row({ line_id: "ob_b1", kind: "bank", reference: "BBK", amount: "30.000" }),
    row({ line_id: "ob_c1", kind: "cash", reference: "till", amount: "10.000" }),
  ]
  const updates: any[] = []
  const container = (stored: any[], registered: any[] = []) => ({ resolve: (k: string) => k === "__pg" ? { raw: async () => ({ rows: registered }) } : { listErpOpeningBalances: async () => stored, updateErpOpeningBalances: async (u: any) => { updates.push(u) } } })
  beforeEach(() => { updates.length = 0; eligible.mockReset().mockResolvedValue({ ok: true, tenant: {} }); enqueue.mockReset().mockResolvedValue({ status: "created", row: {} }); found.mockReset().mockResolvedValue(null); biz.mockReset().mockResolvedValue({ books_start_at: new Date("2026-01-02") }); master.mockReset().mockResolvedValue(null) })
  it("enqueues one opening.payable per payable and ONE opening.balance, and marks the lines sent with their event ids", async () => {
    master.mockResolvedValue({ event_id: "sup_evt_1" })
    const r = await sendOpeningLedger(container(rows()), T, actor)
    expect(r).toMatchObject({ sent: 3, skipped: 0, blocked: null })
    expect(enqueue.mock.calls.map((c) => [c[1].type, c[1].eventId, c[1].dependsOn])).toEqual([["opening.payable", "ob_p1:payable", ["sup_evt_1"]], ["opening.balance", openingBalanceEventId(T, "2026-01-01"), []]])
    expect(enqueue.mock.calls[1][1].event.lines).toEqual([{ kind: "bank", amount: 30 }, { kind: "cash", amount: 10 }, { kind: "equity", amount: 40, equity_account: "opening_balance_equity" }])
    expect(updates.map((u) => [u.id, u.status, u.event_id])).toEqual([["erpob_ob_p1", "sent", "ob_p1:payable"], ["erpob_ob_b1", "sent", openingBalanceEventId(T, "2026-01-01")], ["erpob_ob_c1", "sent", openingBalanceEventId(T, "2026-01-01")]])
  })
  it("a dry run enqueues and writes nothing; an existing event only marks the line sent; a repeat sends nothing twice", async () => {
    expect(await sendOpeningLedger(container(rows()), T, actor, { dry_run: true })).toMatchObject({ would_send: 3, sent: 0 })
    expect(enqueue).not.toHaveBeenCalled()
    expect(updates).toHaveLength(0)
    found.mockResolvedValue({ event_id: "x" })
    expect(await sendOpeningLedger(container(rows()), T, actor)).toMatchObject({ sent: 0, results: [{ status: "exists" }, { status: "exists" }, { status: "exists" }] })
    expect(enqueue).not.toHaveBeenCalled()
    expect(updates).toHaveLength(3)
  })
  it("sends nothing and says why without an eligible ERP business or started books; sends no payable without a supplier", async () => {
    eligible.mockResolvedValue({ ok: false, reason: "disabled" })
    expect(await sendOpeningLedger(container(rows()), T, actor)).toMatchObject({ blocked: "erp_not_active", sent: 0 })
    eligible.mockResolvedValue({ ok: true, tenant: {} })
    biz.mockResolvedValue({ books_start_at: null })
    expect(await sendOpeningLedger(container(rows()), T, actor)).toMatchObject({ blocked: "books_not_started" })
    biz.mockResolvedValue({ books_start_at: new Date("2026-01-02") })
    expect(await sendOpeningLedger(container([row({ line_id: "ob_p2", kind: "payable", reference: "B", amount: "1.000" })]), T, actor)).toMatchObject({ skipped: 1, results: [{ reason: "erp_requires_supplier_reference" }] })
    expect(enqueue).not.toHaveBeenCalled()
  })
  it("bank lines whose reference is a recorded bank account go to that account and wait for its event", async () => {
    await sendOpeningLedger(container([rows()[1]], [{ code: "BBK", event_id: "bacc_evt_1" }]), T, actor)
    const call = enqueue.mock.calls[0][1]
    expect(call.event.lines[0]).toEqual({ kind: "bank", amount: 30, bank_account_code: "BBK" })
    expect(call.dependsOn).toEqual(["bacc_evt_1"])
  })
})

describe("vat.payment_recorded (ERP erp-tax-registration.md, VAT payments)", () => {
  const i = { date: "2026-04-20", direction: "pay" as const, amount: "12.500", period_start: "2026-01-01", period_end: "2026-03-31", return_reference: "R1" }
  it("builds the wire event with exact amounts, defaults paid_from to bank and passes the ERP mirror", () => {
    const e: any = buildVatPaymentEvent("vatp_abcdef0123456789:recorded", i)
    expect(e).toEqual({ type: "vat.payment_recorded", event_id: "vatp_abcdef0123456789:recorded", date: "2026-04-20", direction: "pay", amount: 12.5, period_start: "2026-01-01", period_end: "2026-03-31", return_reference: "R1", paid_from: "bank" })
    expect(buildVatPaymentEvent("vatp_abcdef0123456789:recorded", { ...i, direction: "refund", paid_from: "cash", reference: "NBR-77" })).toMatchObject({ direction: "refund", paid_from: "cash", reference: "NBR-77" })
  })
  it("refuses what the ERP refuses: a date not after the period end, bad amounts and references", () => {
    const why = (x: any) => { try { buildVatPaymentEvent("vatp_abcdef0123456789:recorded", x); return null } catch (e: any) { return e.details?.violation ?? e.details?.reason ?? e.message } }
    expect(why({ ...i, date: "2026-03-31" })).toBe("vat_payment_date")
    expect(why({ ...i, amount: "0.0001" })).toMatch(/amount/)
    expect(why({ ...i, return_reference: "has space" })).toMatch(/return_reference/)
    expect(why({ ...i, direction: "sideways" })).toMatch(/direction/)
    expect(why({ ...i, period_end: "2025-12-31", date: "2026-04-20" })).toMatch(/period/)
  })
  it("caps distinct bank references so one opening.balance never exceeds ERP's 50 lines (synthetic)", () => {
    const banks = (n: number) => [...Array.from({ length: n }, (_, k) => ({ kind: "bank", reference: `SYN-BANK-${k}`, amount: "1.000" })), { kind: "cash", reference: "till", amount: "1.000" }, { kind: "opening_equity", reference: "eq", amount: `${n + 1}.000`, side: "credit" }]
    expect(() => prepareOpeningSet(T, set(banks(48)), "2026-12-11")).not.toThrow()
    let reason: any; try { prepareOpeningSet(T, set(banks(49)), "2026-12-11") } catch (e: any) { reason = e.details?.reason }
    expect(reason).toBe("too_many_bank_accounts")
    // the largest accepted set still builds an event ERP's contract accepts: 48 coded banks + cash + equity = 50 lines
    const rows = prepareOpeningSet(T, set(banks(48)), "2026-12-11").lines.filter((l) => l.kind !== "opening_equity").map((l) => ({ ...l, kind: l.kind }))
    const ev: any = buildOpeningBalanceEvent(T, rows, new Set(rows.filter((r) => r.kind === "bank").map((r) => r.reference)))
    expect(ev.lines).toHaveLength(50)
    expect(erpContractViolation(ev)).toBeNull()
  })
})
