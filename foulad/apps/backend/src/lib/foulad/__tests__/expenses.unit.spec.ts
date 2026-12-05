jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import { getCapability, describeCapability } from "../capabilities"
import { assertExpenseAmount, assertVatAmount, bucketOfDate, datesInPeriod, deleteExpense, isValidDate, previewExpense, updateExpense, withExpenses, expenseView, money, writeResult, EXPENSE_CATEGORY_IDS } from "../expenses"
import { decimalsOf } from "../offline-payments"
import { PERMISSIONS, hasPermission } from "../permissions"
import { approvalPresentation } from "../approval-kinds"
import { ROUTE_COVERAGE } from "../mcp-coverage"

/** Merchant expenses (finance.expenses.*): money precision, period semantics, profit before tax, governance. */

const manager = { type: "user" as const, id: "usr_m", scopes: "*" as const, platformAdmin: false, memberships: { ten_a: "manager" as const } }
const viewer = { ...manager, id: "usr_v", memberships: { ten_a: "viewer" as const } }
const ai = { type: "api_client" as const, id: "apic_1", scopes: ["reports:read", "orders:write"] as any, platformAdmin: false, memberships: { ten_a: "manager" as const } }
const tenant = { id: "ten_a", handle: "shop", settings: {} }

/** Container whose Postgres returns the given per-currency expense totals. */
const containerWith = (rows: any[], calls: any[] = []) => ({ resolve: () => ({ raw: async (sql: string, args: any[]) => { calls.push({ sql, args }); return { rows } } }) })
const report = (byCurrency: any[]) => ({ summary: { by_currency: byCurrency }, definitions: { net_sales: "x" } })
const period = (extra: any = {}) => ({ from: new Date("2026-11-01T00:00:00+03:00"), to: new Date("2026-12-01T00:00:00+03:00"), timezone: "Asia/Bahrain", environment: "production", ...extra })

describe("expense amounts and dates", () => {
  it("keeps BHD at 3 decimals and refuses a 4th", () => {
    expect(assertExpenseAmount(12.345, "bhd")).toBe("12.345")
    expect(assertExpenseAmount(0.001, "bhd")).toBe("0.001")
    expect(assertExpenseAmount(5, "bhd")).toBe("5.000")
    expect(() => assertExpenseAmount(1.2345, "bhd")).toThrow(/At most 3 decimals/)
    try { assertExpenseAmount(1.2345, "bhd") } catch (e: any) { expect(e.toJSON().details.reason).toBe("too_many_decimals"); expect(e.toJSON().user_message.ar).toBeTruthy() }
  })

  it("keeps 2-decimal currencies at 2 decimals", () => {
    expect(assertExpenseAmount(19.99, "usd")).toBe("19.99")
    expect(() => assertExpenseAmount(19.999, "usd")).toThrow(/At most 2 decimals/)
    expect(() => assertExpenseAmount(0, "bhd")).toThrow()
  })

  it("validates calendar dates", () => {
    expect(isValidDate("2026-02-28")).toBe(true)
    expect(isValidDate("2026-02-30")).toBe(false)
    expect(isValidDate("26-2-1")).toBe(false)
  })

  it("an expense counts in a period when the start of its date (business timezone) falls in it", () => {
    // November 2026 in Bahrain (UTC+3): from and to are local midnights.
    expect(datesInPeriod(new Date("2026-10-31T21:00:00Z"), new Date("2026-11-30T21:00:00Z"), "Asia/Bahrain")).toEqual({ first: "2026-11-01", last: "2026-11-30" })
    // A period ending mid-day includes that day (this_month up to now).
    expect(datesInPeriod(new Date("2026-10-31T21:00:00Z"), new Date("2026-11-15T09:00:00Z"), "Asia/Bahrain")).toEqual({ first: "2026-11-01", last: "2026-11-15" })
    // A period starting mid-day starts on the next date.
    expect(datesInPeriod(new Date("2026-11-03T09:00:00Z"), new Date("2026-11-10T09:00:00Z"), "Asia/Bahrain")).toEqual({ first: "2026-11-04", last: "2026-11-10" })
  })

  it("buckets dates like the sales series", () => {
    expect(bucketOfDate("2026-11-18", "day")).toBe("2026-11-18")
    expect(bucketOfDate("2026-11-18", "week")).toBe("2026-11-16")
    expect(bucketOfDate("2026-11-18", "month")).toBe("2026-11")
    expect(bucketOfDate("2026-11-18", "quarter")).toBe("2026-Q4")
  })

  it("views amounts as exact decimal strings from the raw value", () => {
    const v = expenseView({ id: "exp_1", expense_date: "2026-11-02", amount: 0.1, raw_amount: { value: "0.105" }, currency_code: "bhd", category: "rent", payment_method: "cash", revision: 2, created_by: "usr_m" })
    expect(v).toMatchObject({ amount: "0.105", currency_code: "bhd", category_label: { en: "Rent" }, payment_method_label: { en: "Cash" }, revision: 2, deleted: null, is_sedra_revenue: false })
  })
})

describe("profit before tax in the sales report", () => {
  it("adds expenses_total and net_before_tax per currency, exactly, without touching existing fields", async () => {
    const r = report([{ currency_code: "bhd", net_sales: "100.105", total_sales: "110.000" }, { currency_code: "usd", net_sales: "50.00" }])
    const before = JSON.parse(JSON.stringify(r.summary.by_currency))
    await withExpenses(containerWith([{ currency_code: "bhd", total: "40.0025", count: 3 }]) as any, manager as any, tenant, period(), r)
    const [bhd, usd] = r.summary.by_currency as any[]
    expect(bhd).toMatchObject({ ...before[0], expenses_total: "40.003", net_before_tax: "60.103" })
    // USD sales are never reduced by BHD expenses.
    expect(usd).toMatchObject({ ...before[1], expenses_total: "0.00", net_before_tax: "50.00" })
    expect((r as any).expenses.by_currency).toEqual([
      { currency_code: "bhd", count: 3, expenses_total: "40.003", recoverable_vat_total: "0.000", non_recoverable_vat_total: "0.000", expenses_cost_total: "40.003", net_sales: "100.105", net_before_tax: "60.103" },
      { currency_code: "usd", count: 0, expenses_total: "0.00", recoverable_vat_total: "0.00", non_recoverable_vat_total: "0.00", expenses_cost_total: "0.00", net_sales: "50.00", net_before_tax: "50.00" },
    ])
    expect((r as any).definitions).toMatchObject({ net_sales: "x", net_before_tax: expect.any(String), expenses_total: expect.any(String) })
  })

  it("a currency with expenses but no sales still gets a (negative) net_before_tax in the expenses block", async () => {
    const r: any = report([])
    await withExpenses(containerWith([{ currency_code: "bhd", total: "12.5", count: 1 }]) as any, manager as any, tenant, period(), r)
    expect(r.summary.by_currency).toEqual([])
    expect(r.expenses.by_currency).toEqual([{ currency_code: "bhd", count: 1, expenses_total: "12.500", recoverable_vat_total: "0.000", non_recoverable_vat_total: "0.000", expenses_cost_total: "12.500", net_sales: "0.000", net_before_tax: "-12.500" }])
  })

  it("filtered sales (channel, payment status, ...) get no net_before_tax", async () => {
    const r: any = report([{ currency_code: "bhd", net_sales: "10.000" }])
    await withExpenses(containerWith([{ currency_code: "bhd", total: "1", count: 1 }]) as any, manager as any, tenant, period({ channel: "website" }), r)
    expect(r.summary.by_currency[0]).toMatchObject({ expenses_total: "1.000", net_before_tax: null })
    expect(r.expenses).toMatchObject({ net_before_tax_available: false })
  })

  it("passes the business dates and the currency filter to the query; sandbox expenses only for test businesses", async () => {
    const calls: any[] = []
    await withExpenses(containerWith([], calls) as any, manager as any, tenant, period({ currency: "bhd" }), report([]))
    expect(calls[0].args).toEqual(["ten_a", null, "2026-11-01", "2026-11-30", "bhd"])
    const none: any[] = []
    await withExpenses(containerWith([], none) as any, manager as any, tenant, period({ environment: "sandbox" }), report([]))
    expect(none).toEqual([])
    const qa: any[] = []
    await withExpenses(containerWith([], qa) as any, manager as any, { ...tenant, handle: "qa-shop" }, period({ environment: "sandbox" }), report([]))
    expect(qa.length).toBe(1)
  })

  it("a manager vendor seat gets the report unchanged: no expenses, expenses_total or net_before_tax", async () => {
    const vendorManager = { ...manager, id: "usr_vnd", vendorScopes: { ten_a: "vnd_1" } }
    const r: any = report([{ currency_code: "bhd", net_sales: "10.000" }])
    const calls: any[] = []
    await withExpenses(containerWith([{ currency_code: "bhd", total: "1", count: 1 }], calls) as any, vendorManager as any, tenant, period(), r)
    expect(r).toEqual(report([{ currency_code: "bhd", net_sales: "10.000" }]))
    expect(JSON.stringify(r)).not.toMatch(/expenses_total|net_before_tax/)
    expect(calls).toEqual([])
  })

  it("viewers get the report unchanged (expenses include salaries)", async () => {
    const r: any = report([{ currency_code: "bhd", net_sales: "10.000" }])
    const calls: any[] = []
    await withExpenses(containerWith([{ currency_code: "bhd", total: "1", count: 1 }], calls) as any, viewer as any, tenant, period(), r)
    expect(r).toEqual(report([{ currency_code: "bhd", net_sales: "10.000" }]))
    expect(calls).toEqual([])
  })
})

describe("write responses and formatting", () => {
  const full = { expense: { id: "exp_1", revision: 3, amount: "250.500", category: "salaries", supplier: "Payroll" }, deleted: true }

  it("managers get the full expense; a permission-only writer gets { id, revision } and the flags", () => {
    expect(writeResult({ actor: manager, tenantId: "ten_a" }, full)).toEqual(full)
    const operator = { ...viewer, memberships: { ten_a: "operator" as const } }
    expect(writeResult({ actor: operator, tenantId: "ten_a" }, full)).toEqual({ expense: { id: "exp_1", revision: 3 }, deleted: true })
  })

  it("formats with the same decimals table that validates input", () => {
    for (const cur of ["bhd", "kwd", "omr", "jod", "usd", "eur", "jpy", "krw", "sar"]) {
      expect((money("1", cur).split(".")[1] ?? "").length).toBe(decimalsOf(cur))
      const max = Number((1.1).toFixed(decimalsOf(cur)))
      expect(money(assertExpenseAmount(max, cur), cur)).toBe(max.toFixed(decimalsOf(cur)))
    }
    expect(money("0.0005", "bhd")).toBe("0.001")
  })
})

describe("finance.expenses capabilities", () => {
  const names = ["create", "update", "delete", "list", "get", "summary"].map((n) => `finance.expenses.${n}`)

  it("are registered with strict inputs", () => {
    for (const n of names) {
      const c = getCapability(n)!
      expect(c).toBeTruthy()
      expect((describeCapability(c).input_schema as any).additionalProperties).toBe(false)
      expect(c.vendorAware).toBe(true)
    }
  })

  it("writes are proposals for AI and need the expenses.record permission for people", () => {
    for (const n of ["create", "update", "delete"]) {
      const c = getCapability(`finance.expenses.${n}`)!
      expect(c.action).toBe("write")
      expect(c.humanApproval).toBe(true)
      expect(c.permission).toBe("expenses.record")
      expect(describeCapability(c)).toMatchObject({ requires_approval: true, approval_executes_as: "approver", requires_idempotency_key: true, supports_dry_run: true })
    }
    expect(PERMISSIONS["expenses.record"].default_min_role).toBe("manager")
    expect(hasPermission(manager as any, tenant, "expenses.record")).toBe(true)
    expect(hasPermission(viewer as any, tenant, "expenses.record")).toBe(false)
    expect(hasPermission(ai as any, tenant, "expenses.record")).toBe(false)
    expect(hasPermission({ ...viewer, memberships: { ten_a: "operator" } } as any, { ...tenant, settings: { permission_overrides: { "expenses.record": { usr_v: true } } } }, "expenses.record")).toBe(true)
  })

  it("reads need manager role and are readable by AI", () => {
    for (const n of ["list", "get", "summary"]) {
      const c = getCapability(`finance.expenses.${n}`)!
      expect(c).toMatchObject({ action: "read", minRole: "manager" })
      expect(c.humanOnly).toBeFalsy()
    }
  })

  it("validates the fixed category and payment method lists", () => {
    const c = getCapability("finance.expenses.create")!
    expect(EXPENSE_CATEGORY_IDS).toEqual(["inventory_purchase", "rent", "salaries", "utilities", "marketing", "delivery", "fees", "equipment", "other"])
    expect(c.input.safeParse({ date: "2026-11-02", amount: 1.5, category: "rent", payment_method: "cash" }).success).toBe(true)
    expect(c.input.safeParse({ date: "2026-11-02", amount: 1.5, category: "travel", payment_method: "cash" }).success).toBe(false)
    expect(c.input.safeParse({ date: "2026-11-02", amount: 1.5, category: "rent", payment_method: "cheque" }).success).toBe(false)
    expect(c.input.safeParse({ date: "2026-11-02T10:00:00Z", amount: 1.5, category: "rent", payment_method: "cash" }).success).toBe(false)
    expect(c.input.safeParse({ date: "2026-11-02", amount: 1.5, category: "rent", payment_method: "cash", vendor_id: "x" }).success).toBe(false)
  })

  it("approval requests name the expense", () => {
    expect(approvalPresentation({ capability: "finance.expenses.update", tenant_id: "ten_a", input: { id: "exp_1" } })).toMatchObject({ kind: "config_change", target: { type: "expense", id: "exp_1" } })
    expect(approvalPresentation({ capability: "finance.expenses.create", tenant_id: "ten_a", input: { amount: 5 } }).summary.en).toMatch(/^Proposed expense/)
  })

  it("app routes are covered for MCP", () => {
    expect(ROUTE_COVERAGE["POST finance/expenses"]).toEqual({ capability: "finance.expenses.create" })
    expect(ROUTE_COVERAGE["GET finance/expenses/[id]/attachment"]).toHaveProperty("exempt")
  })
})

describe("input VAT on expenses (finance S0)", () => {
  const code = (fn: () => unknown) => { try { fn() } catch (e: any) { const j = e.toJSON(); return { reason: j.details.reason, ar: j.user_message?.ar } } return null }

  it("accepts VAT below the gross amount for a registered business, with the currency's decimals", () => {
    expect(assertVatAmount(1.1, "12.100", "bhd", true)).toBe("1.100")
    expect(assertVatAmount(0.001, "0.002", "bhd", true)).toBe("0.001")
    expect(assertVatAmount(1.15, "12.00", "usd", true)).toBe("1.15")
  })
  it("refuses VAT for a business that is not VAT registered", () => {
    expect(code(() => assertVatAmount(1, "12.000", "bhd", false))).toMatchObject({ reason: "vat_not_registered", ar: expect.any(String) })
  })
  it("refuses VAT equal to or above the amount, zero, negative and a 4th decimal", () => {
    expect(code(() => assertVatAmount(12, "12.000", "bhd", true))?.reason).toBe("invalid_vat_amount")
    expect(code(() => assertVatAmount(13, "12.000", "bhd", true))?.reason).toBe("invalid_vat_amount")
    expect(code(() => assertVatAmount(0, "12.000", "bhd", true))?.reason).toBe("invalid_vat_amount")
    expect(code(() => assertVatAmount(-1, "12.000", "bhd", true))?.reason).toBe("invalid_vat_amount")
    expect(code(() => assertVatAmount(1.0005, "12.000", "bhd", true))?.reason).toBe("too_many_decimals")
    expect(code(() => assertVatAmount(1.005, "12.000", "usd", true))?.reason).toBe("too_many_decimals")
  })

  it("the view adds vat_amount, net_amount, supplier_vat_number, document_number and source without changing amount", () => {
    const base = { id: "exp_1", expense_date: "2026-11-02", amount: 11, raw_amount: { value: "11.000" }, currency_code: "bhd", category: "rent", payment_method: "cash", revision: 1, created_by: "usr_m" }
    expect(expenseView({ ...base, vat_amount: 1, raw_vat_amount: { value: "1.000" }, supplier_vat_number: "123456789012345", document_number: "S-77", source: "manual" }))
      .toMatchObject({ amount: "11.000", vat_amount: "1.000", net_amount: "10.000", supplier_vat_number: "123456789012345", document_number: "S-77", source: "manual" })
    // a legacy row (columns added by the migration, all empty) reads as a plain expense
    expect(expenseView(base)).toMatchObject({ amount: "11.000", vat_amount: null, net_amount: "11.000", supplier_vat_number: null, document_number: null, source: "manual" })
    expect(expenseView({ ...base, vat_amount: "0.105", raw_vat_amount: { value: "0.105" } })).toMatchObject({ vat_amount: "0.105", net_amount: "10.895" })
  })

  it("capabilities accept the new fields and stay strict", () => {
    const create = getCapability("finance.expenses.create")!
    const ok = { date: "2026-11-02", amount: 11, category: "rent", payment_method: "cash" }
    expect(create.input.safeParse({ ...ok, vat_amount: 1, supplier_vat_number: "123456789012345", document_number: "S-77" }).success).toBe(true)
    expect(create.input.safeParse({ ...ok, vat_amount: 0 }).success).toBe(false)
    expect(create.input.safeParse({ ...ok, net_amount: 10 }).success).toBe(false)
    expect(create.input.safeParse({ ...ok, source: "supplier_bill" }).success).toBe(false)
    const update = getCapability("finance.expenses.update")!
    expect(update.input.safeParse({ id: "exp_1", vat_amount: null, supplier_vat_number: null, document_number: null }).success).toBe(true)
    expect(update.input.safeParse({ id: "exp_1", source: "manual" }).success).toBe(false)
  })

  describe("expenses owned by another record", () => {
    const row = (source: string) => ({ id: "exp_b", tenant_id: "ten_a", vendor_id: null, source, source_id: "bill_1", expense_date: "2026-11-02", amount: 11, currency_code: "bhd", revision: 1, deleted_at: null })
    const ctx = (source: string) => ({ tenantId: "ten_a", vendorId: null, actor: manager, container: { resolve: () => ({ listExpenses: async () => [row(source)] }) } })
    it("refuse update and delete with 409 managed_by_source", async () => {
      for (const fn of [() => updateExpense(ctx("supplier_bill"), "exp_b", { description: "x" }), () => deleteExpense(ctx("supplier_bill"), "exp_b")]) {
        const e: any = await fn().catch((x) => x)
        expect(e.toJSON()).toMatchObject({ code: "conflict", details: { reason: "managed_by_source", source: "supplier_bill", source_id: "bill_1" } })
        expect(e.toJSON().user_message.ar).toBeTruthy()
        expect(e.status ?? e.toJSON().status).toBeDefined()
      }
    })
  })

  it("preview shows the VAT that will be recorded and validates it", async () => {
    const reg = { resolve: () => ({ retrieveTenant: async () => ({ id: "ten_a", default_currency_code: "bhd", timezone: "Asia/Bahrain", settings: { vat: { effective_from: "2020-01-01", registered: true, number: "123456789012345" } } }) }) }
    const unreg = { resolve: () => ({ retrieveTenant: async () => ({ id: "ten_a", default_currency_code: "bhd", timezone: "Asia/Bahrain", settings: {} }) }) }
    const p = await previewExpense({ container: reg, tenantId: "ten_a" }, { date: "2026-11-02", amount: 11, vat_amount: 1, supplier_vat_number: "1234 5678 9012 345", document_number: " S-77 " })
    expect(p.will_record).toMatchObject({ amount: "11.000", vat_amount: "1.000", supplier_vat_number: "123456789012345", document_number: "S-77" })
    await expect(previewExpense({ container: unreg, tenantId: "ten_a" }, { date: "2026-11-02", amount: 11, vat_amount: 1 })).rejects.toMatchObject({ details: { reason: "vat_not_registered" } })
    await expect(previewExpense({ container: reg, tenantId: "ten_a" }, { date: "2026-11-02", amount: 11, supplier_vat_number: "12345" })).rejects.toMatchObject({ details: { reason: "invalid_vat_number" } })
  })
})

describe("decimal strings as amounts (parsed exactly, never rounded)", () => {
  const reason = (fn: () => unknown) => { try { fn() } catch (e: any) { return e.toJSON().details.reason } return null }

  it("assertExpenseAmount accepts a decimal string and a number alike", () => {
    expect(assertExpenseAmount("12.345", "bhd")).toBe("12.345")
    expect(assertExpenseAmount(12.345, "bhd")).toBe("12.345")
    expect(assertExpenseAmount("5", "bhd")).toBe("5.000")
    expect(assertExpenseAmount(" 0.105 ", "bhd")).toBe("0.105")
    expect(assertExpenseAmount("19.99", "usd")).toBe("19.99")
    expect(assertExpenseAmount("100000000", "bhd")).toBe("100000000.000")
  })
  it("refuses more decimals than the currency allows, whatever the form", () => {
    expect(reason(() => assertExpenseAmount("1.0005", "bhd"))).toBe("too_many_decimals")
    expect(reason(() => assertExpenseAmount(1.0005, "bhd"))).toBe("too_many_decimals")
    expect(reason(() => assertExpenseAmount("19.999", "usd"))).toBe("too_many_decimals")
    expect(reason(() => assertExpenseAmount("5.5", "jpy"))).toBe("too_many_decimals")
    try { assertExpenseAmount("1.0005", "bhd") } catch (e: any) { expect(e.toJSON()).toMatchObject({ code: "invalid_input", user_message: { ar: expect.any(String) } }) }
  })
  it("refuses junk, zero, negatives and amounts above the ceiling", () => {
    for (const bad of ["", "abc", "1,5", "1e3", "-1", "0", "0.000", "100000000.001"]) expect(reason(() => assertExpenseAmount(bad, "bhd"))).not.toBeNull()
    expect(reason(() => assertExpenseAmount("abc", "bhd"))).toBe("invalid_amount")
    expect(reason(() => assertExpenseAmount("0", "bhd"))).toBe("invalid_amount")
    expect(reason(() => assertExpenseAmount("100000000.001", "bhd"))).toBe("amount_too_large")
  })
  it("VAT amounts take both forms and keep the rule: below the gross, within the decimals", () => {
    expect(assertVatAmount("1.050", "11.550", "bhd", true)).toBe("1.050")
    expect(assertVatAmount("1.05", "11.550", "bhd", true)).toBe("1.050")
    expect(assertVatAmount(1.05, "11.550", "bhd", true)).toBe("1.050")
    expect(reason(() => assertVatAmount("11.550", "11.550", "bhd", true))).toBe("invalid_vat_amount")
    expect(reason(() => assertVatAmount("1.0005", "11.550", "bhd", true))).toBe("too_many_decimals")
    expect(reason(() => assertVatAmount("1.05", "11.550", "bhd", false))).toBe("vat_not_registered")
  })
  it("the capabilities accept strings and numbers for amount and vat_amount, and stay strict", () => {
    const ok = { date: "2026-11-02", category: "rent", payment_method: "cash" }
    const create = getCapability("finance.expenses.create")!
    for (const amount of [11, "11.550"]) for (const vat of [undefined, 1, "1.050"]) expect(create.input.safeParse({ ...ok, amount, vat_amount: vat }).success).toBe(true)
    expect(create.input.safeParse({ ...ok, amount: "" }).success).toBe(false)
    expect(create.input.safeParse({ ...ok, amount: -1 }).success).toBe(false)
    expect(create.input.safeParse({ ...ok, amount: true }).success).toBe(false)
    expect(create.input.safeParse({ ...ok, amount: { value: "1" } }).success).toBe(false)
    const update = getCapability("finance.expenses.update")!
    expect(update.input.safeParse({ id: "exp_1", amount: "12.345", vat_amount: "1.1" }).success).toBe(true)
    expect(update.input.safeParse({ id: "exp_1", amount: 12.345, vat_amount: null }).success).toBe(true)
  })
  it("preview shows the exact string amount that would be recorded", async () => {
    const reg = { resolve: () => ({ retrieveTenant: async () => ({ id: "ten_a", default_currency_code: "bhd", timezone: "Asia/Bahrain", settings: { vat: { effective_from: "2020-01-01", registered: true, number: "123456789012345" } } }) }) }
    const p = await previewExpense({ container: reg, tenantId: "ten_a" }, { date: "2026-11-02", amount: "11.55", vat_amount: "1.05" })
    expect(p.will_record).toMatchObject({ amount: "11.550", vat_amount: "1.050" })
    await expect(previewExpense({ container: reg, tenantId: "ten_a" }, { date: "2026-11-02", amount: "11.5555" })).rejects.toMatchObject({ details: { reason: "too_many_decimals" } })
  })
})

