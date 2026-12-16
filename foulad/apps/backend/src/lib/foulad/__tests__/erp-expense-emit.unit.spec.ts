jest.mock("../scope", () => ({ TenantScope: {} }))
jest.mock("../erp/business", () => ({
  ensureErpBusiness: jest.fn(async () => ({ books_start_at: new Date("2026-01-01T00:00:00Z") })),
  booksStartFor: () => null,
  erpBusinessOf: jest.fn(async () => ({ books_start_at: new Date("2026-01-01T00:00:00Z") })),
}))
jest.mock("../erp/outbox", () => {
  return { enqueueErpEvent: jest.fn(), erpEligible: jest.fn(), filedPeriodOf: jest.fn(), erpSyncEnabled: () => true, actorFrom: (s: string) => ({ type: "user", id: s, correlation_id: null }) }
})
import * as outbox from "../erp/outbox"
import { classifyResponse, permanentReason } from "../erp/client"
import { erpContractViolation } from "../erp/events"
import {
  EXPENSE_CATEGORY_MAP, accountingTimezone, attachErpSync, reconcileExpenses, syncStatusOf, syncReasonOf, erpCorrections, ERP_SYNC_REASONS, afterExpenseCreated, afterExpenseDeleted, afterExpenseUpdated, beforeExpenseDeleted, beforeExpenseUpdated, buildExpenseRecordedEvent, expensePostingChanged, paidFromOf,
} from "../erp/expense-emit"
import { createExpense, deleteExpense, updateExpense } from "../expenses"

/** Expense to ERP emitter: fake outbox and fake ERP (no network, no model calls). */
const ON = { SEDRA_ERP_EXPENSE_EMITTER: "1" } as any
const OFF = {} as any
const x = { tenantId: "ten_1", actor: { type: "user", id: "usr_1" }, correlationId: null }
const row = (o: any = {}) => ({ id: "exp_01ABC", tenant_id: "ten_1", vendor_id: null, source: "manual", currency_code: "bhd", expense_date: "2026-11-02", amount: "110.000", category: "rent", payment_method: "bank_transfer", description: "Shop rent", vat_amount: "10.000", vat_recoverable: true, revision: 1, created_at: new Date(), ...o })

let tenantRow: any
let rows: any[]
let expenses: any[]
let seq: number
let failDeletedLookup = false
const pgFake = () => ({
  raw: async (sql: string, args: any[]) => {
    if (sql.includes("e.deleted_at is not null")) {
      if (failDeletedLookup) throw new Error("connection reset")
      const key = (e: any) => new Date(e.deleted_at).toISOString()
      let list = expenses.filter((e) => e.deleted_at).map((e) => ({ ...e, deleted_at_key: key(e) })).sort((a, b) => (a.deleted_at_key < b.deleted_at_key ? 1 : a.deleted_at_key > b.deleted_at_key ? -1 : a.id < b.id ? 1 : -1))
      if (sql.includes("(e.deleted_at, e.id) <")) list = list.filter((e) => e.deleted_at_key < args[1] || (e.deleted_at_key === args[1] && e.id < args[2]))
      return { rows: list.slice(0, args[args.length - 1]) }
    }
    if (sql.includes("from foulad_erp_outbox")) return { rows: rows.filter((o) => args[1].includes(o.source_id)).sort((a, b) => a.seq - b.seq) }
    if (sql.includes("from foulad_expense")) {
      const key = (e: any) => new Date(e.created_at).toISOString()
      let list = expenses.map((e) => ({ ...e, created_at_key: key(e) })).sort((a, b) => (a.created_at_key < b.created_at_key ? -1 : a.created_at_key > b.created_at_key ? 1 : a.id < b.id ? -1 : 1))
      if (sql.includes("(created_at, id) >")) list = list.filter((e) => e.created_at_key > args[2] || (e.created_at_key === args[2] && e.id > args[3]))
      return { rows: list.slice(0, args[args.length - 1]) }
    }
    return { rows: [] }
  },
  transaction: async (fn: any) => fn({ raw: async () => ({ rows: [] }) }),
})
const container = () => ({ resolve: (k: string) => (k === "logger" ? { info() {}, warn() {}, error() {} } : k === "foulad_tenant" ? { listTenants: async () => [tenantRow] } : pgFake()) })
const thrower = () => ({ resolve: () => { throw new Error("container must not be touched") } })

beforeEach(() => {
  rows = []; expenses = []; seq = 0; failDeletedLookup = false; tenantRow = { id: "ten_1", timezone: "Asia/Bahrain" }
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

describe("hardening", () => {
  it("a failed enqueue after commit leaves a visible, recoverable gap", async () => {
    ;(outbox.enqueueErpEvent as jest.Mock).mockRejectedValueOnce(new Error("db down"))
    expect(await afterExpenseCreated(container(), x, row(), ON)).toEqual({ status: "skipped", reason: "emit_failed" })
    expect(rows).toHaveLength(0)
    // visible: the expense reads as not_synced / never_sent
    const [v]: any = await attachErpSync(container(), "ten_1", [row()], [{ id: "exp_01ABC" }], ON)
    expect(v.erp_sync).toEqual({ status: "not_synced", reason: "never_sent" })
    // recoverable: a dry run lists it and writes nothing, apply records it under the deterministic id, a second run finds nothing
    expenses = [row()]
    const dry: any = await reconcileExpenses(container(), { tenantId: "ten_1" }, ON)
    expect(dry).toMatchObject({ dry_run: true, gaps: 1, counts: { record_missing: 1 }, enqueued: 0 }); expect(rows).toHaveLength(0)
    const run: any = await reconcileExpenses(container(), { tenantId: "ten_1", dryRun: false }, ON)
    expect(run).toMatchObject({ enqueued: 1, failed: 0 }); expect(rows.map((r) => r.event_id)).toEqual(["exp_exp_01ABC:recorded"])
    expect(await reconcileExpenses(container(), { tenantId: "ten_1", dryRun: false }, ON)).toMatchObject({ gaps: 0, enqueued: 0 })
  })
  it("reconcile repairs a failed edit and a failed delete, and leaves held records alone", async () => {
    await afterExpenseCreated(container(), x, row(), ON)
    await afterExpenseCreated(container(), x, row({ id: "exp_DEL" }), ON)
    await afterExpenseCreated(container(), x, row({ id: "exp_HELD", category: "equipment" }), ON) // dead letter
    expenses = [row({ amount: "150.000", revision: 2 }), row({ id: "exp_DEL", deleted_at: new Date() }), row({ id: "exp_HELD", category: "equipment" })]
    const plan: any = await reconcileExpenses(container(), { tenantId: "ten_1" }, ON)
    expect(plan.counts).toEqual({ re_record_stale: 1, reverse_deleted: 1 })
    await reconcileExpenses(container(), { tenantId: "ten_1", dryRun: false }, ON)
    expect(rows.map((r) => r.event_id)).toEqual(expect.arrayContaining(["exp_exp_01ABC:rev2", "exp_exp_01ABC:rec2", "exp_exp_DEL:deleted"]))
    expect(rows.filter((r) => r.source_id === "exp_HELD")).toHaveLength(1)
    expect(await reconcileExpenses(container(), { tenantId: "ten_1" }, ON)).toMatchObject({ gaps: 0 })
  })
  it("backfill only covers expenses on or after the books start (the query is bounded by it) and never runs with the flag off or a vendor row", async () => {
    expect(await reconcileExpenses(thrower(), { tenantId: "ten_1", dryRun: false }, OFF)).toEqual({ status: "skipped", reason: "expense_emitter_off" })
    let seen: any[] = []
    const c: any = { resolve: (k: string) => (k === "logger" ? { info() {}, warn() {}, error() {} } : { raw: async (sql: string, a: any[]) => { if (sql.includes("from foulad_expense")) seen = a; return { rows: [] } }, transaction: async (f: any) => f({ raw: async () => ({ rows: [] }) }) }) }
    await reconcileExpenses(c, { tenantId: "ten_1" }, ON)
    expect(seen[1]).toBe("2026-01-01")
  })
  it("refuses an edit whose new state cannot be posted, before anything is reversed", async () => {
    await afterExpenseCreated(container(), x, row(), ON)
    for (const [patch, cause] of [[{ category: "equipment" }, "unmapped_category"], [{ currency_code: "usd" }, "unsupported_currency"], [{ vat_amount: "110.000" }, "contract:vat_amount"], [{ expense_date: "2025-06-01" }, "before_books_start"]] as const) {
      const e: any = await beforeExpenseUpdated(container(), "ten_1", row(), row(patch as any), ON).catch((err: any) => err)
      expect(e.status).toBe(409); expect(e.toJSON().details).toMatchObject({ reason: "expense_not_postable", cause }); expect(e.toJSON().user_message.ar).toBeTruthy()
    }
    // defence in depth: even if the guard were skipped, no reversal is enqueued
    const r: any = await afterExpenseUpdated(container(), x, row(), row({ category: "equipment", revision: 2 }), ON)
    expect(r.status).toBe("held"); expect(rows.some((o) => o.type === "expense.reversed")).toBe(false)
    // an unsynced or held expense may be edited freely
    await expect(beforeExpenseUpdated(container(), "ten_1", row({ id: "exp_new" }), row({ id: "exp_new", category: "equipment" }), ON)).resolves.toBeUndefined()
  })
  it("a replay of a create for a deleted expense records nothing", async () => {
    expect(await afterExpenseCreated(container(), x, row({ deleted_at: new Date() }), ON)).toEqual({ status: "skipped", reason: "deleted" })
    expect(rows).toHaveLength(0)
  })
  it("reports synced, pending, held (with ERP codes) and not_synced per expense", () => {
    const rec = (status: string, extra: any = {}) => ({ type: "expense.recorded", event_id: "exp_exp_01ABC:recorded", status, payload: (buildExpenseRecordedEvent(row(), "exp_exp_01ABC:recorded") as any).event, depends_on: [], ...extra })
    expect(syncStatusOf(row(), [rec("applied")])).toEqual({ status: "synced", reason: null })
    expect(syncStatusOf(row(), [rec("pending")])).toEqual({ status: "pending", reason: null })
    expect(syncStatusOf(row(), [rec("failed_permanent", { last_error_reason: "http_422:rejected:duplicate_reference" })])).toEqual({ status: "held", reason: "duplicate_reference" })
    expect(syncStatusOf(row(), [rec("skipped", { last_error_reason: "closed_period" })])).toEqual({ status: "held", reason: "period_closed" })
    expect(syncStatusOf(row(), [rec("failed_permanent", { last_error_reason: "unmapped_category" })])).toEqual({ status: "held", reason: "unmapped_category" })
    expect(syncStatusOf(row(), [rec("skipped", { last_error_reason: "pre_ledger" })])).toEqual({ status: "not_synced", reason: "pre_ledger" })
    expect(syncStatusOf(row({ amount: "9.000" }), [rec("applied")])).toEqual({ status: "not_synced", reason: "out_of_date" })
    expect(syncStatusOf(row(), [])).toEqual({ status: "not_synced", reason: "never_sent" })
    const rev = { type: "expense.reversed", event_id: "exp_exp_01ABC:deleted", status: "failed_permanent", last_error_reason: "http_422:rejected:already_reversed", payload: { original_event_id: "exp_exp_01ABC:recorded" }, depends_on: [] }
    expect(syncStatusOf(row({ deleted_at: new Date() }), [rec("applied"), rev])).toEqual({ status: "held", reason: "already_reversed", correction: "reversal_held" })
    expect(syncStatusOf(row({ deleted_at: new Date() }), [rec("applied"), { ...rev, status: "applied" }])).toEqual({ status: "synced", reason: null })
    // a re-record waiting on a held reversal reads as held, not pending
    const held = { type: "expense.reversed", event_id: "exp_exp_01ABC:rev2", status: "failed_permanent", last_error_reason: "http_422:rejected:period_closed", payload: { original_event_id: "exp_exp_01ABC:recorded" }, depends_on: [] }
    const rec2 = rec("pending", { event_id: "exp_exp_01ABC:rec2", depends_on: ["exp_exp_01ABC:rev2"], payload: (buildExpenseRecordedEvent(row({ amount: "120.000" }), "x") as any).event })
    expect(syncStatusOf(row({ amount: "120.000" }), [rec("applied"), held, rec2])).toEqual({ status: "held", reason: "period_closed", correction: "reversal_held" })
  })
  it("erp_sync is additive and absent with the flag off or without a ledger", async () => {
    const views = [{ id: "exp_01ABC", amount: "110.000" }]
    expect(await attachErpSync(thrower(), "ten_1", [row()], views, OFF)).toBe(views)
    const [v]: any = await attachErpSync(container(), "ten_1", [row()], views, ON)
    expect(v).toMatchObject({ id: "exp_01ABC", amount: "110.000", erp_sync: { status: "not_synced" } })
    const [w]: any = await attachErpSync(container(), "ten_1", [row({ vendor_id: "ven_1" })], views, ON)
    expect(w).not.toHaveProperty("erp_sync")
    ;(require("../erp/business").erpBusinessOf as jest.Mock).mockResolvedValueOnce(null)
    expect(await attachErpSync(container(), "ten_1", [row()], views, ON)).toBe(views)
  })
})

describe("accounting timezone", () => {
  const booksAt = (iso: string) => (require("../erp/business").erpBusinessOf as jest.Mock).mockResolvedValue({ books_start_at: new Date(iso) })
  afterEach(() => booksAt("2026-01-01T00:00:00Z"))
  const edit = async (date: string) => {
    await afterExpenseCreated(container(), x, row({ expense_date: "2026-01-02" }), ON)
    return beforeExpenseUpdated(container(), "ten_1", row({ expense_date: "2026-01-02" }), row({ expense_date: date }), ON).then(() => "ok", (e: any) => e.toJSON().details.cause)
  }
  it("derives the zone from the business configuration, with Bahrain as the default for a missing or invalid one", () => {
    expect(accountingTimezone({ timezone: "America/New_York" })).toBe("America/New_York")
    expect(accountingTimezone({})).toBe("Asia/Bahrain"); expect(accountingTimezone(null)).toBe("Asia/Bahrain")
    expect(accountingTimezone({ timezone: "Not/AZone" })).toBe("Asia/Bahrain")
  })
  // Books start 2026-01-01 21:30 UTC: that is 2026-01-02 00:30 in Bahrain (UTC+3) but 2026-01-01 16:30 in New York.
  it("near the midnight boundary the configured zone decides whether a date is before the books", async () => {
    booksAt("2026-01-01T21:30:00Z")
    tenantRow = { id: "ten_1", timezone: "America/New_York" }
    expect(await edit("2026-01-01")).toBe("ok")
  })
  it("a missing or invalid zone uses Bahrain, where the same date is before the books", async () => {
    booksAt("2026-01-01T21:30:00Z")
    tenantRow = { id: "ten_1" }
    expect(await edit("2026-01-01")).toBe("before_books_start")
    rows = []; tenantRow = { id: "ten_1", timezone: "Nope/Zone" }
    expect(await edit("2026-01-01")).toBe("before_books_start")
    rows = []; tenantRow = { id: "ten_1", timezone: "Asia/Bahrain" }
    expect(await edit("2026-01-02")).toBe("ok")
  })
  it("the reconcile backfill start date follows the same zone", async () => {
    booksAt("2026-01-01T21:30:00Z")
    let seen: any[] = []
    const mk = (tz?: string) => { ;(outbox.erpEligible as jest.Mock).mockResolvedValue({ ok: true, tenant: { id: "ten_1", timezone: tz } }); return { resolve: (k: string) => (k === "logger" ? { info() {}, warn() {}, error() {} } : { raw: async (sql: string, a: any[]) => { if (sql.includes("from foulad_expense")) seen = a; return { rows: [] } } }) } }
    await reconcileExpenses(mk("America/New_York"), { tenantId: "ten_1" }, ON); expect(seen[1]).toBe("2026-01-01")
    await reconcileExpenses(mk(undefined), { tenantId: "ten_1" }, ON); expect(seen[1]).toBe("2026-01-02")
  })
})

describe("replacement refused after the reversal succeeded", () => {
  const hold = (code: string) => permanentReason("expense.recorded", { reason: "http_422:rejected", code })
  it("stays visible as held, is recoverable by retry, and replays create exactly one reversal and one replacement", async () => {
    await afterExpenseCreated(container(), x, row(), ON)
    rows[0].status = "applied"
    const e1 = row({ amount: "120.000", revision: 2 })
    await afterExpenseUpdated(container(), x, row(), e1, ON)
    const rev = rows.find((r) => r.event_id === "exp_exp_01ABC:rev2"), rec = rows.find((r) => r.event_id === "exp_exp_01ABC:rec2")
    rev.status = "applied"                                              // ERP reversed the original
    rec.status = "failed_permanent"; rec.last_error_reason = hold("period_closed")   // ERP refused the replacement
    expect(syncStatusOf(e1, rows.filter((r) => r.source_id === "exp_01ABC"))).toEqual({ status: "held", reason: "period_closed", correction: "replacement_held" })
    // reconcile leaves a held replacement for a person, and replays do not add rows or a second reversal
    expenses = [e1]
    expect(await reconcileExpenses(container(), { tenantId: "ten_1", dryRun: false }, ON)).toMatchObject({ gaps: 0, enqueued: 0 })
    await afterExpenseUpdated(container(), x, row(), e1, ON)
    expect(rows.filter((r) => r.type === "expense.reversed")).toHaveLength(1); expect(rows.filter((r) => r.event_id === "exp_exp_01ABC:rec2")).toHaveLength(1)
    // the cause is fixed and the dead letter is retried (same event id back to pending), then ERP accepts it
    rec.status = "pending"; rec.last_error_reason = null
    expect(syncStatusOf(e1, rows)).toEqual({ status: "pending", reason: null, correction: "replacement_pending" })
    rec.status = "applied"
    expect(syncStatusOf(e1, rows)).toEqual({ status: "synced", reason: null })
    await afterExpenseUpdated(container(), x, row(), e1, ON)
    expect(rows.map((r) => r.event_id)).toEqual(["exp_exp_01ABC:recorded", "exp_exp_01ABC:rev2", "exp_exp_01ABC:rec2"])
  })
  it("duplicate_reference and unmapped read as held too; a missing replacement after an applied reversal is a gap reconcile repairs", async () => {
    const base = [{ type: "expense.reversed", event_id: "exp_exp_01ABC:rev2", status: "applied", payload: { original_event_id: "exp_exp_01ABC:recorded" }, depends_on: [] }]
    const rec1 = { type: "expense.recorded", event_id: "exp_exp_01ABC:recorded", status: "applied", payload: (buildExpenseRecordedEvent(row(), "x") as any).event, depends_on: [] }
    const rec2 = (reason: string) => ({ type: "expense.recorded", event_id: "exp_exp_01ABC:rec2", status: "failed_permanent", last_error_reason: reason, payload: {}, depends_on: ["exp_exp_01ABC:rev2"] })
    expect(syncStatusOf(row({ revision: 2 }), [rec1, ...base, rec2(hold("duplicate_reference"))])).toMatchObject({ status: "held", reason: "duplicate_reference" })
    expect(syncStatusOf(row({ revision: 2 }), [rec1, ...base, rec2("unmapped_category")])).toMatchObject({ status: "held", reason: "unmapped_category" })
    expect(syncStatusOf(row({ revision: 2 }), [rec1, ...base])).toEqual({ status: "not_synced", reason: "out_of_date" })
  })
})

describe("closed period", () => {
  const period = { period_start: "2026-10-01", period_end: "2026-12-31", date: "2026-11-02" }
  it("refuses 409 period_closed for a synced expense and writes nothing", async () => {
    await afterExpenseCreated(container(), x, row(), ON)
    ;(outbox.filedPeriodOf as jest.Mock).mockResolvedValue(period)
    const before = rows.length
    for (const fn of [() => beforeExpenseUpdated(container(), "ten_1", row(), row({ amount: "120.000" }), ON), () => beforeExpenseDeleted(container(), "ten_1", row(), ON)]) {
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

describe("reconcile covers every expense (keyset pages) and reports the aggregate gap", () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => row({ id: `exp_${String(i).padStart(5, "0")}`, created_at: new Date(Date.UTC(2026, 5, 1) + i * 1000) }))
  it("walks more rows than the 2000 page cap: the dry run counts them all and writes nothing, the apply records each exactly once", async () => {
    expenses = many(2005)
    const dry: any = await reconcileExpenses(container(), { tenantId: "ten_1", limit: 5000 }, ON) // capped to a 2000 page
    expect(dry).toMatchObject({ dry_run: true, scanned: 2005, pages: 2, gaps: 2005, held: 0, enqueued: 0, truncated: false, next_cursor: null, counts: { record_missing: 2005 } })
    expect(dry.sample).toHaveLength(50); expect(rows).toHaveLength(0)
    const run: any = await reconcileExpenses(container(), { tenantId: "ten_1", dryRun: false }, ON)
    expect(run).toMatchObject({ scanned: 2005, pages: 5, gaps: 2005, enqueued: 2005, failed: 0 })
    expect(new Set(rows.map((r) => r.event_id)).size).toBe(2005)
    expect(await reconcileExpenses(container(), { tenantId: "ten_1", limit: 700 }, ON)).toMatchObject({ scanned: 2005, gaps: 0 })
  })
  it("a reconcile cursor that was not issued raises (it never silently restarts from the first page)", async () => {
    rows = []; expenses = [row()]
    const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url")
    for (const cursor of ["garbage", enc(["x", 1]), Buffer.from("[]").toString("base64url"), enc(["2026-13-45 25:61:61+00", "exp_1"]), enc(["2026-02-30 10:00:00+00", "exp_1"]), enc(["2026-11-02 10:00:00+00; drop table x", "exp_1"]), enc(["2026-11-02 10:00:00+00", "exp 1'; --"]), enc(["2026-11-02 10:00:00+00", "exp_1", "extra"]), enc(["2026-11-02 10:00:00+00", ""])]) {
      await expect(reconcileExpenses(container(), { tenantId: "ten_1", cursor }, ON)).rejects.toMatchObject({ details: { reason: "invalid_cursor" } })
    }
  })
  it("stops after maxPages with a cursor that resumes exactly where it stopped, with identical timestamps", async () => {
    const same = new Date(Date.UTC(2026, 5, 1))
    expenses = Array.from({ length: 7 }, (_, i) => row({ id: `exp_${i}`, created_at: same }))
    const a: any = await reconcileExpenses(container(), { tenantId: "ten_1", limit: 3, maxPages: 1 }, ON)
    expect(a).toMatchObject({ scanned: 3, truncated: true }); expect(a.next_cursor).toBeTruthy()
    const b: any = await reconcileExpenses(container(), { tenantId: "ten_1", limit: 3, cursor: a.next_cursor }, ON)
    expect(b).toMatchObject({ scanned: 4, truncated: false, next_cursor: null })
  })
  it("counts held records separately from gaps", async () => {
    await afterExpenseCreated(container(), x, row({ id: "exp_H", category: "equipment" }), ON)
    expenses = [row({ id: "exp_H", category: "equipment" })]
    expect(await reconcileExpenses(container(), { tenantId: "ten_1" }, ON)).toMatchObject({ gaps: 0, held: 1 })
  })
})

describe("ERP refusal codes and readiness", () => {
  const reject = (code: unknown) => classifyResponse(422, { ok: false, error: "rejected", detail: "x", code })
  it("carries any plain 422 rejected code verbatim, known or not, and never free text", () => {
    expect(reject("some_new_code")).toMatchObject({ kind: "permanent", reason: "http_422:rejected", code: "some_new_code" })
    expect(permanentReason("expense.recorded", reject("some_new_code") as any)).toBe("http_422:rejected:some_new_code")
    expect(permanentReason("order.invoiced", reject("some_new_code") as any)).toBe("http_422:rejected")
    expect(reject("Free text, with <tags>")).not.toHaveProperty("code")
    expect(classifyResponse(422, { ok: false, error: "invalid", code: "x_code" })).not.toHaveProperty("code")
  })
  it("migration_not_ready: a 503 is retryable as erp_not_ready for expense.*, the coded 422 too (older ERP); a plain 503 stays http_503", () => {
    for (const t of ["expense.recorded", "expense.reversed"]) {
      expect(classifyResponse(422, { ok: false, error: "rejected", code: "migration_not_ready" }, t)).toEqual({ kind: "retryable", reason: "erp_not_ready", status: 422 })
      expect(classifyResponse(503, { message: { ok: false, code: "migration_not_ready" } }, t)).toEqual({ kind: "retryable", reason: "erp_not_ready", status: 503 })
      expect(classifyResponse(503, { ok: false, error: "migration_not_ready" }, t)).toMatchObject({ kind: "retryable", reason: "erp_not_ready" })
      expect(classifyResponse(503, { ok: false, error: "busy, retry" }, t)).toEqual({ kind: "retryable", reason: "http_503", status: 503 })
    }
  })
  it("a 503 migration_not_ready is retryable as erp_not_ready for EVERY event type ERP gates and for a call without a type (Guardian contract 2026-12-11)", () => {
    const gated = ["order.invoiced", "payment.captured", "purchase.invoiced", "supplier.upserted", "profile.updated", "bank.cleared", "vat.period_closed", "opening.receivable", "inventory.adjusted", "vat.payment_recorded", "tax.registration_upserted", undefined]
    for (const t of gated) {
      const body = { ok: false, error: "migration_not_ready", code: "migration_not_ready", capability: "tax_registration", missing: ["table:x"], event_id: "evt-12345678" }
      expect(classifyResponse(503, body, t)).toEqual({ kind: "retryable", reason: "erp_not_ready", status: 503 })
      expect(classifyResponse(503, { message: body }, t)).toEqual({ kind: "retryable", reason: "erp_not_ready", status: 503 })
      expect(classifyResponse(503, { ok: false, error: "busy, retry" }, t)).toEqual({ kind: "retryable", reason: "http_503", status: 503 })
    }
  })
  it("a 422 migration_not_ready outside expense.* stays a permanent refusal (ERP must answer 503, never 422), and the coded 422 refusals stay holds", () => {
    for (const t of ["order.invoiced", "payment.captured", "supplier.upserted", "profile.updated", undefined]) {
      expect(classifyResponse(422, { ok: false, error: "rejected", code: "migration_not_ready" }, t)).toEqual({ kind: "permanent", reason: "http_422:rejected", status: 422, code: "migration_not_ready" })
      for (const code of ["tax_registration_unknown", "tax_registration_required", "duplicate_reference", "already_reversed", "period_closed"]) {
        expect(classifyResponse(422, { ok: false, error: "rejected", code }, t)).toMatchObject({ kind: "permanent", reason: "http_422:rejected", code })
      }
    }
  })
  it("ERP's documented 422 body (sedra-erp erp-expenses.md and api.py: flat, error rejected, optional code, detail free text) parses to the code and never keeps the detail", () => {
    const body = { ok: false, error: "rejected", detail: "Cannot post in closed accounting period 2026-Q3 for Acme Trading", event_id: "exp_exp_01ABC:recorded", code: "period_closed" }
    const flat: any = classifyResponse(422, body, "expense.recorded")
    expect(flat).toEqual({ kind: "permanent", reason: "http_422:rejected", status: 422, code: "period_closed" })
    expect(JSON.stringify(flat)).not.toContain("Acme")
    expect(classifyResponse(422, { message: body }, "expense.recorded")).toEqual(flat) // a Frappe-wrapped reply is the same
    expect(permanentReason("expense.recorded", flat)).toBe("http_422:rejected:period_closed")
    // a rejection without a code (no machine reason from ERP) stays a plain rejection; "invalid" never carries one
    expect(classifyResponse(422, { ok: false, error: "rejected", detail: "x", event_id: "e" }, "expense.recorded")).toEqual({ kind: "permanent", reason: "http_422:rejected", status: 422 })
    expect(classifyResponse(422, { ok: false, error: "invalid", detail: "event.tax: unknown key rate" }, "expense.recorded")).toEqual({ kind: "permanent", reason: "http_422:invalid", status: 422 })
    // ERP answers an expense event 503 "busy, retry" until its repair succeeded: retryable under the normal attempt cap
    expect(classifyResponse(503, { ok: false, error: "busy, retry", event_id: "e" }, "expense.recorded")).toEqual({ kind: "retryable", reason: "http_503", status: 503 })
  })
  it("maps raw reasons to the closed merchant vocabulary and never exposes raw text", () => {
    const m = (r: unknown, env: any = {}) => syncReasonOf(r, env)
    expect(m("http_422:rejected:tax_registration_unknown")).toBe("tax_registration_unknown") // the code ERP confirmed
    expect(m("http_422:rejected:some_new_code")).toBe("rejected_other")
    expect(m("http_422:rejected:some_new_code", { SEDRA_ERP_EXPENSE_HOLD_CODES: "some_new_code, Bad Code" })).toBe("some_new_code")
    expect(m("http_422:ValidationError")).toBe("rejected_other"); expect(m("http_422:rejected")).toBe("rejected_other"); expect(m("http_422:invalid")).toBe("rejected_other"); expect(m("http_403")).toBe("rejected_other")
    for (const r of ["http_503", "http_500", "http_429", "http_401", "client_error", "timeout", "retries_exhausted:http_503", "retries_exhausted:erp_not_ready_x", "erp_site_missing"]) expect(m(r)).toBe("erp_unavailable")
    expect(m("erp_not_ready")).toBe("erp_not_ready")
    for (const r of ["contract:amount", "payload_mismatch", "business_mismatch", "unbuildable", "", null, "Traceback (most recent call last)"]) expect(m(r)).toBe("held")
    expect(m("closed_period")).toBe("period_closed")
    for (const r of ["http_422:rejected:period_closed", "unmapped_category", "pre_ledger", "weird <raw> text", "http_422:rejected:x_y"]) expect(ERP_SYNC_REASONS as readonly string[]).toContain(m(r))
  })
  it("a pending row that is being retried reads erp_unavailable or erp_not_ready; a fresh one has no reason", () => {
    const rec = (extra: any) => ({ type: "expense.recorded", event_id: "exp_exp_01ABC:recorded", status: "pending", payload: (buildExpenseRecordedEvent(row(), "x") as any).event, depends_on: [], ...extra })
    expect(syncStatusOf(row(), [rec({ last_error_reason: "http_503" })])).toEqual({ status: "pending", reason: "erp_unavailable" })
    expect(syncStatusOf(row(), [rec({ last_error_reason: "erp_not_ready" })])).toEqual({ status: "pending", reason: "erp_not_ready" })
    expect(syncStatusOf(row(), [rec({ last_error_reason: "contract:x" })])).toEqual({ status: "pending", reason: null })
    expect(syncStatusOf(row(), [rec({})])).toEqual({ status: "pending", reason: null })
  })
})

describe("a correction ERP has not accepted never reads as removed", () => {
  const gone = () => row({ deleted_at: new Date() })
  it("delete refused by ERP: stays listed, held with a correction, counted; accepted: removed and synced; retry is idempotent", async () => {
    await afterExpenseCreated(container(), x, row(), ON)
    rows[0].status = "applied"
    expenses = [gone()]
    await afterExpenseDeleted(container(), x, gone(), ON)
    const del = rows.find((r) => r.event_id === "exp_exp_01ABC:deleted")
    // pending: not synced yet, listed
    expect(syncStatusOf(gone(), rows)).toEqual({ status: "pending", reason: null, correction: "reversal_pending" })
    expect(((await erpCorrections(container(), "ten_1", ON)) as any)?.items.map((x: any) => x.erp_sync.correction)).toEqual(["reversal_pending"])
    // refused (already_reversed): held, still listed, counted in held, never a gap to retry by itself
    del.status = "failed_permanent"; del.last_error_reason = "http_422:rejected:already_reversed"
    expect(syncStatusOf(gone(), rows)).toEqual({ status: "held", reason: "already_reversed", correction: "reversal_held" })
    expect(((await erpCorrections(container(), "ten_1", ON)) as any)?.items[0].erp_sync).toEqual({ status: "held", reason: "already_reversed", correction: "reversal_held" })
    expect(await reconcileExpenses(container(), { tenantId: "ten_1", dryRun: false }, ON)).toMatchObject({ held: 1, gaps: 0, enqueued: 0, corrections: { reversal_held: 1 } })
    await afterExpenseDeleted(container(), x, gone(), ON) // replay: no second reversal
    expect(rows.filter((r) => r.type === "expense.reversed")).toHaveLength(1)
    // fixed and retried under the same id, then accepted: synced, no correction, no longer listed
    del.status = "pending"; del.last_error_reason = null
    expect(syncStatusOf(gone(), rows)).toMatchObject({ status: "pending", correction: "reversal_pending" })
    del.status = "applied"
    const done = syncStatusOf(gone(), rows)
    expect(done).toEqual({ status: "synced", reason: null }); expect(done).not.toHaveProperty("correction")
    expect(await erpCorrections(container(), "ten_1", ON)).toEqual({ status: "ok", items: [], next_cursor: null })
  })
  it("a deleted expense whose reversal was never enqueued is a gap and reads reversal_pending, never removed", async () => {
    await afterExpenseCreated(container(), x, row(), ON)
    rows[0].status = "applied"
    expect(syncStatusOf(gone(), rows)).toEqual({ status: "not_synced", reason: "out_of_date", correction: "reversal_pending" })
    expenses = [gone()]
    expect(await reconcileExpenses(container(), { tenantId: "ten_1" }, ON)).toMatchObject({ gaps: 1, counts: { reverse_deleted: 1 }, corrections: { reversal_pending: 1 } })
  })
  it("edit: a replacement refused after an accepted reversal is held with replacement_held; a held reversal is reversal_held", async () => {
    const e1 = row({ amount: "120.000", revision: 2 })
    const rec1 = { type: "expense.recorded", event_id: "exp_exp_01ABC:recorded", status: "applied", payload: (buildExpenseRecordedEvent(row(), "x") as any).event, depends_on: [] }
    const rv = (status: string, extra: any = {}) => ({ type: "expense.reversed", event_id: "exp_exp_01ABC:rev2", status, payload: { original_event_id: "exp_exp_01ABC:recorded" }, depends_on: ["exp_exp_01ABC:recorded"], ...extra })
    const rec2 = (status: string, extra: any = {}) => ({ type: "expense.recorded", event_id: "exp_exp_01ABC:rec2", status, payload: (buildExpenseRecordedEvent(e1, "x") as any).event, depends_on: ["exp_exp_01ABC:rev2"], ...extra })
    expect(syncStatusOf(e1, [rec1, rv("applied"), rec2("failed_permanent", { last_error_reason: "http_422:rejected:tax_registration_unknown" })])).toEqual({ status: "held", reason: "tax_registration_unknown", correction: "replacement_held" })
    expect(syncStatusOf(e1, [rec1, rv("applied"), rec2("pending")])).toEqual({ status: "pending", reason: null, correction: "replacement_pending" })
    expect(syncStatusOf(e1, [rec1, rv("pending"), rec2("pending")])).toMatchObject({ status: "pending", correction: "reversal_pending" })
    expect(syncStatusOf(e1, [rec1, rv("failed_permanent", { last_error_reason: "http_422:rejected:period_closed" }), rec2("pending")])).toEqual({ status: "held", reason: "period_closed", correction: "reversal_held" })
    expect(syncStatusOf(e1, [rec1, rv("applied"), rec2("applied")])).toEqual({ status: "synced", reason: null })
  })
  it("pages by keyset: no row is skipped or repeated, and a cursor that was not issued raises instead of restarting", async () => {
    await afterExpenseCreated(container(), x, row(), ON)
    rows[0].status = "applied"
    const ids = ["exp_01A", "exp_01B", "exp_01C", "exp_01D", "exp_01E"]
    expenses = ids.map((id, i) => row({ id, deleted_at: new Date(Date.UTC(2026, 10, 5, 10, 0, i < 3 ? 0 : i)) })) // three share one timestamp
    for (const id of ids) rows.push({ type: "expense.recorded", event_id: `exp_${id}:recorded`, source_id: id, status: "applied", payload: {}, depends_on: [], seq: ++seq })
    const seen: string[] = []
    let cursor: string | null = null
    let pages = 0
    do {
      const page: any = await erpCorrections(container(), "ten_1", ON, { limit: 2, cursor })
      expect(page.status).toBe("ok")
      seen.push(...page.items.map((i: any) => i.row.id)); cursor = page.next_cursor; pages++
    } while (cursor && pages < 10)
    expect(pages).toBe(3)
    expect([...seen].sort()).toEqual(ids)
    expect(new Set(seen).size).toBe(ids.length)
    await expect(erpCorrections(container(), "ten_1", ON, { cursor: "not-a-cursor" })).rejects.toMatchObject({ details: { reason: "invalid_cursor" } })
  })
  it("a cursor the keyset issued is accepted (fraction and offset forms)", async () => {
    for (const t of ["2026-11-05 10:00:00+00", "2026-11-05 10:00:00.123456+00", "2026-11-05T10:00:00.5Z", "2026-11-05 13:00:00.1+03:00"]) {
      expect(await erpCorrections(container(), "ten_1", ON, { cursor: Buffer.from(JSON.stringify([t, "exp_01A"])).toString("base64url") })).toMatchObject({ status: "ok" })
    }
  })
  it("a failed lookup is an explicit error state, never an empty list", async () => {
    await afterExpenseCreated(container(), x, row(), ON)
    expenses = [gone()]; failDeletedLookup = true
    expect(await erpCorrections(container(), "ten_1", ON)).toEqual({ status: "error", reason: "erp_corrections_unavailable" })
  })
  it("flag off: no corrections and no query", async () => {
    expect(await erpCorrections(thrower(), "ten_1", OFF)).toBeNull()
  })
})
