jest.mock("../scope", () => ({ TenantScope: {} }))
jest.mock("../erp/business", () => ({
  ensureErpBusiness: jest.fn(async () => ({ books_start_at: new Date("2026-01-01T00:00:00Z") })),
  booksStartFor: () => null,
}))
jest.mock("../erp/outbox", () => {
  return { enqueueErpEvent: jest.fn(), erpEligible: jest.fn(), filedPeriodOf: jest.fn(), erpSyncEnabled: () => true, actorFrom: (s: string) => ({ type: "user", id: s, correlation_id: null }) }
})
import * as outbox from "../erp/outbox"
import { classifyResponse, permanentReason } from "../erp/client"
import { erpContractViolation } from "../erp/events"
import {
  EXPENSE_CATEGORY_MAP, afterExpenseCreated, afterExpenseDeleted, afterExpenseUpdated, beforeExpenseDeleted, beforeExpenseUpdated, buildExpenseRecordedEvent, expensePostingChanged, paidFromOf,
} from "../erp/expense-emit"
import { createExpense, deleteExpense, updateExpense } from "../expenses"

/** Expense to ERP emitter: fake outbox and fake ERP (no network, no model calls). */
const ON = { SEDRA_ERP_EXPENSE_EMITTER: "1" } as any
const OFF = {} as any
const x = { tenantId: "ten_1", actor: { type: "user", id: "usr_1" }, correlationId: null }
const row = (o: any = {}) => ({ id: "exp_01ABC", tenant_id: "ten_1", vendor_id: null, source: "manual", currency_code: "bhd", expense_date: "2026-11-02", amount: "110.000", category: "rent", payment_method: "bank_transfer", description: "Shop rent", vat_amount: "10.000", vat_recoverable: true, revision: 1, created_at: new Date(), ...o })

let rows: any[]
let seq: number
const pgFake = () => ({
  raw: async (sql: string, args: any[]) => {
    if (sql.includes("type = 'expense.recorded'")) {
      const r = rows.filter((o) => o.type === "expense.recorded" && o.source_id === args[1]).sort((a, b) => b.seq - a.seq)[0]
      return { rows: r ? [{ event_id: r.event_id, status: r.status, date: r.payload?.date ?? null }] : [] }
    }
    if (sql.includes("type = 'expense.reversed'")) return { rows: rows.filter((o) => o.type === "expense.reversed" && o.source_id === args[1] && o.status !== "failed_permanent" && o.payload.original_event_id === args[2]).map(() => ({ one: 1 })) }
    return { rows: [] }
  },
  transaction: async (fn: any) => fn({ raw: async () => ({ rows: [] }) }),
})
const container = () => ({ resolve: (k: string) => (k === "logger" ? { info() {}, warn() {} } : pgFake()) })
const thrower = () => ({ resolve: () => { throw new Error("container must not be touched") } })

beforeEach(() => {
  rows = []; seq = 0
  ;(outbox.erpEligible as jest.Mock).mockReset().mockResolvedValue({ ok: true, tenant: { id: "ten_1", timezone: "Asia/Bahrain" } })
  ;(outbox.filedPeriodOf as jest.Mock).mockReset().mockResolvedValue(null)
  ;(outbox.enqueueErpEvent as jest.Mock).mockReset().mockImplementation(async (_c: any, i: any) => {
    const found = rows.find((r) => r.event_id === i.eventId)
    if (found) return { status: "exists", row: found }
    const failure = i.event ? erpContractViolation(i.event) : i.failure
    const status = i.preLedger ? "skipped" : failure ? "failed_permanent" : "pending"
    const r = { event_id: i.eventId, type: i.type, source_id: i.sourceId, payload: i.event ?? {}, status, depends_on: i.dependsOn ?? [], last_error_reason: failure ?? null, seq: ++seq }
    rows.push(r)
    return { status: "created", row: r }
  })
})

describe("payload", () => {
  it("is legacy-shaped: date, category, description, amount, vat_amount, paid_from; no rate, tax or extended field", () => {
    const b: any = buildExpenseRecordedEvent(row(), "exp_exp_01ABC:recorded")
    expect(b.event).toEqual({ type: "expense.recorded", event_id: "exp_exp_01ABC:recorded", date: "2026-11-02", category: "rent", description: "Shop rent", amount: 110, vat_amount: 10, paid_from: "bank" })
    expect(erpContractViolation(b.event)).toBeNull()
    for (const k of ["tax", "rate", "supplier_id", "expense_account", "reference", "attachments"]) expect(b.event).not.toHaveProperty(k)
    expect(erpContractViolation({ ...b.event, tax: { treatment: "standard" } })).toMatch(/unknown field/)
    expect(erpContractViolation({ ...b.event, rate: 10 })).toMatch(/unknown field/)
  })
  it("omits vat_amount for a non-recoverable VAT and maps paid_from", () => {
    expect((buildExpenseRecordedEvent(row({ vat_recoverable: false }), "x") as any).event).not.toHaveProperty("vat_amount")
    expect(paidFromOf("cash")).toBe("cash"); expect(paidFromOf("card")).toBe("bank"); expect(paidFromOf("other")).toBeUndefined()
    expect((buildExpenseRecordedEvent(row({ payment_method: "other" }), "x") as any).event).not.toHaveProperty("paid_from")
  })
  it("maps categories through one table and refuses the unmapped ones and other currencies", () => {
    expect(EXPENSE_CATEGORY_MAP).toMatchObject({ delivery: "other", fees: "other", equipment: null, inventory_purchase: null })
    expect(buildExpenseRecordedEvent(row({ category: "equipment" }), "x")).toEqual({ ok: false, reason: "unmapped_category" })
    expect(buildExpenseRecordedEvent(row({ currency_code: "usd" }), "x")).toEqual({ ok: false, reason: "unsupported_currency" })
  })
  it("ignores edits that change nothing ERP posts", () => {
    expect(expensePostingChanged(row(), row({ supplier: "ACME", document_number: "A1" }))).toBe(false)
    expect(expensePostingChanged(row(), row({ amount: "111.000" }))).toBe(true)
  })
})

describe("emit", () => {
  it("create: exp_<id>:recorded, replay returns the existing row", async () => {
    const r1: any = await afterExpenseCreated(container(), x, row(), ON)
    const r2: any = await afterExpenseCreated(container(), x, row(), ON)
    expect(r1.status).toBe("created"); expect(r1.row.event_id).toBe("exp_exp_01ABC:recorded")
    expect(r2.status).toBe("exists"); expect(rows).toHaveLength(1)
  })
  it("skips vendor seat and sourced expenses", async () => {
    expect(await afterExpenseCreated(container(), x, row({ vendor_id: "ven_1" }), ON)).toEqual({ status: "skipped", reason: "not_company_expense" })
    expect(await afterExpenseCreated(container(), x, row({ source: "purchase" }), ON)).toEqual({ status: "skipped", reason: "not_company_expense" })
  })
  it("is gated by the unchanged ERP eligibility", async () => {
    ;(outbox.erpEligible as jest.Mock).mockResolvedValue({ ok: false, reason: "auto_provision_disabled" })
    expect(await afterExpenseCreated(container(), x, row(), ON)).toEqual({ status: "skipped", reason: "auto_provision_disabled" })
    expect(rows).toHaveLength(0)
  })
  it("pre-ledger date is skipped, unmapped category is a dead letter", async () => {
    const r: any = await afterExpenseCreated(container(), x, row({ expense_date: "2025-12-31" }), ON)
    expect(r.row.status).toBe("skipped")
    const d: any = await afterExpenseCreated(container(), x, row({ id: "exp_02", category: "equipment" }), ON)
    expect(d.row.status).toBe("failed_permanent"); expect(d.row.last_error_reason).toBe("unmapped_category")
  })
  it("edit is reverse-and-re-record: rev<n> then rec<n>, chained; replay is idempotent", async () => {
    await afterExpenseCreated(container(), x, row(), ON)
    const e1 = row({ amount: "120.000", revision: 2 })
    const r: any = await afterExpenseUpdated(container(), x, row(), e1, ON)
    expect(r).toEqual({ status: "enqueued", events: ["exp_exp_01ABC:rev2", "exp_exp_01ABC:rec2"] })
    const rev = rows.find((o) => o.event_id === "exp_exp_01ABC:rev2"), rec = rows.find((o) => o.event_id === "exp_exp_01ABC:rec2")
    expect(rev.payload).toEqual({ type: "expense.reversed", event_id: "exp_exp_01ABC:rev2", date: "2026-11-02", original_event_id: "exp_exp_01ABC:recorded" })
    expect(rev.depends_on).toEqual(["exp_exp_01ABC:recorded"]); expect(rec.depends_on).toEqual(["exp_exp_01ABC:rev2"]); expect(rec.payload.amount).toBe(120)
    await afterExpenseUpdated(container(), x, row(), e1, ON)
    expect(rows.filter((o) => o.type === "expense.reversed")).toHaveLength(1)
    // a second edit reverses the latest record, not the first
    await afterExpenseUpdated(container(), x, e1, row({ amount: "130.000", revision: 3 }), ON)
    expect(rows.find((o) => o.event_id === "exp_exp_01ABC:rev3").payload.original_event_id).toBe("exp_exp_01ABC:rec2")
    expect(rows.find((o) => o.event_id === "exp_exp_01ABC:rec3")).toBeTruthy()
  })
  it("edit that changes no posted field, and edit of a never-synced expense, send nothing", async () => {
    expect((await afterExpenseUpdated(container(), x, row(), row({ supplier: "ACME", revision: 2 }), ON)).reason).toBe("unchanged")
    expect((await afterExpenseUpdated(container(), x, row(), row({ amount: "1.000", revision: 2 }), ON)).reason).toBe("not_synced")
    expect(rows).toHaveLength(0)
  })
  it("edit of a held record records the new state under its own id without a reversal", async () => {
    await afterExpenseCreated(container(), x, row({ expense_date: "2025-12-31" }), ON) // pre_ledger, skipped
    const r: any = await afterExpenseUpdated(container(), x, row({ expense_date: "2025-12-31" }), row({ expense_date: "2026-11-02", revision: 2 }), ON)
    expect(r.events).toEqual(["exp_exp_01ABC:rec2"]); expect(rows.some((o) => o.type === "expense.reversed")).toBe(false)
  })
  it("delete reverses under :deleted, once", async () => {
    await afterExpenseCreated(container(), x, row(), ON)
    const r: any = await afterExpenseDeleted(container(), x, row(), ON)
    expect(r).toEqual({ status: "enqueued", events: ["exp_exp_01ABC:deleted"] })
    expect(rows.find((o) => o.event_id === "exp_exp_01ABC:deleted").payload.original_event_id).toBe("exp_exp_01ABC:recorded")
    expect((await afterExpenseDeleted(container(), x, row(), ON)).reason).toBe("not_in_ledger")
  })
})

describe("closed period", () => {
  const period = { period_start: "2026-10-01", period_end: "2026-12-31", date: "2026-11-02" }
  it("refuses 409 period_closed for a synced expense and writes nothing", async () => {
    await afterExpenseCreated(container(), x, row(), ON)
    ;(outbox.filedPeriodOf as jest.Mock).mockResolvedValue(period)
    const before = rows.length
    for (const fn of [() => beforeExpenseUpdated(container(), "ten_1", row(), row({ amount: "9.000" }), ON), () => beforeExpenseDeleted(container(), "ten_1", row(), ON)]) {
      const e: any = await fn().catch((err: any) => err)
      expect(e.status).toBe(409); expect(e.toJSON().details.reason).toBe("period_closed"); expect(e.toJSON().user_message.ar).toBeTruthy()
    }
    expect(rows).toHaveLength(before)
  })
  it("checks the new date too, and does not refuse an unsynced or unchanged-posting edit", async () => {
    await afterExpenseCreated(container(), x, row(), ON)
    ;(outbox.filedPeriodOf as jest.Mock).mockImplementation(async (_c: any, _t: string, _ty: string, ev: any) => (ev.date === "2026-12-01" ? period : null))
    await expect(beforeExpenseUpdated(container(), "ten_1", row(), row({ expense_date: "2026-12-01" }), ON)).rejects.toMatchObject({ status: 409 })
    await expect(beforeExpenseUpdated(container(), "ten_1", row(), row({ supplier: "ACME" }), ON)).resolves.toBeUndefined()
    await expect(beforeExpenseUpdated(container(), "ten_1", row({ id: "exp_other" }), row({ id: "exp_other", expense_date: "2026-12-01" }), ON)).resolves.toBeUndefined()
  })
})

describe("ERP refusals are held, never retried", () => {
  it("keeps only the allowlisted code, and only expense rows carry it into the reason", () => {
    for (const code of ["period_closed", "duplicate_reference", "already_reversed"]) {
      const o: any = classifyResponse(422, { message: { ok: false, error: "rejected", code, detail: "x" } })
      expect(o).toMatchObject({ kind: "permanent", reason: "http_422:rejected", code })
      expect(permanentReason("expense.recorded", o)).toBe(`http_422:rejected:${code}`)
      expect(permanentReason("expense.reversed", o)).toBe(`http_422:rejected:${code}`)
      expect(permanentReason("order.invoiced", o)).toBe("http_422:rejected")
    }
    const other: any = classifyResponse(422, { error: "rejected", code: "free text <script>" })
    expect(other).toEqual({ kind: "permanent", reason: "http_422:rejected", status: 422 })
    expect(classifyResponse(503, { error: "busy, retry", code: "period_closed" }).kind).toBe("retryable")
  })
})

describe("flag off is a no-op", () => {
  it("touches nothing and returns without throwing", async () => {
    const c = thrower()
    expect(await afterExpenseCreated(c, x, row(), OFF)).toEqual({ status: "skipped", reason: "expense_emitter_off" })
    expect((await afterExpenseUpdated(c, x, row(), row({ amount: "1.000", revision: 2 }), OFF)).reason).toBe("expense_emitter_off")
    expect((await afterExpenseDeleted(c, x, row(), OFF)).reason).toBe("expense_emitter_off")
    await expect(beforeExpenseUpdated(c, "ten_1", row(), row({ amount: "1.000" }), OFF)).resolves.toBeUndefined()
    await expect(beforeExpenseDeleted(c, "ten_1", row(), OFF)).resolves.toBeUndefined()
    for (const v of ["0", "false", "", "off"]) expect((await afterExpenseCreated(c, x, row(), { SEDRA_ERP_EXPENSE_EMITTER: v } as any)).status).toBe("skipped")
    expect(outbox.enqueueErpEvent).not.toHaveBeenCalled(); expect(outbox.erpEligible).not.toHaveBeenCalled()
  })
  it("createExpense, updateExpense and deleteExpense resolve only what they resolved before", async () => {
    delete process.env.SEDRA_ERP_EXPENSE_EMITTER
    const resolved: string[] = []
    const stored = row({ raw_amount: { value: "110.000" }, created_by: "usr_1", attachment_id: null })
    const merchant = {
      listUsers: async () => [], listExpenses: async () => [stored], createExpenses: async () => stored, createExpenseEvents: async () => ({}),
    }
    const c = {
      resolve: (k: string) => {
        resolved.push(k)
        if (k === "foulad_tenant") return { retrieveTenant: async () => ({ id: "ten_1", default_currency_code: "bhd", timezone: "Asia/Bahrain", settings: {} }) }
        if (k === "__pg_connection__") return { transaction: async (fn: any) => fn({ raw: async () => ({ rows: [{ id: "exp_01ABC", revision: 2 }] }) }) }
        return merchant
      },
    }
    const ctx = { container: c, tenantId: "ten_1", actor: { type: "user", id: "usr_1" } }
    const out = await createExpense(ctx, { date: "2026-11-02", amount: "110.000", category: "rent", payment_method: "cash" } as any)
    expect(out.expense.id).toBe("exp_01ABC")
    await updateExpense(ctx, "exp_01ABC", { amount: "120.000" } as any)
    await deleteExpense(ctx, "exp_01ABC")
    expect(outbox.erpEligible).not.toHaveBeenCalled(); expect(outbox.enqueueErpEvent).not.toHaveBeenCalled(); expect(outbox.filedPeriodOf).not.toHaveBeenCalled()
    expect(resolved.filter((k) => /erp|logger/i.test(k))).toEqual([])
  })
})
