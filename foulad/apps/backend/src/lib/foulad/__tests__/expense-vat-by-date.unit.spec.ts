jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import { getCapability } from "../capabilities"
import { assertVatEligibleOn, createExpense, expenseView, previewExpense, previewExpenseUpdate, updateExpense, withExpenses, expenseSummary } from "../expenses"
import { setVatRegistration, vatStatusOn, vatWindowOf } from "../vat"
import { TENANT_MODULE } from "../../../modules/tenant"

/**
 * Owner-directed corrections to merchant expense VAT (2026-12-05): eligibility by the expense date, VAT changes in the
 * approval preview, recoverable vs non-recoverable VAT in profit.
 */

const reg = (vat: any) => ({ id: "ten_a", handle: "shop", default_currency_code: "bhd", timezone: "Asia/Bahrain", settings: { vat } })
const R = { registered: true, number: "123456789012345", effective_from: "2020-01-01" }
/** A registration recorded before effective dates existed (no effective_from). */
const LEGACY = { registered: true, number: "123456789012345" }
const manager = { type: "user" as const, id: "usr_m", scopes: "*" as const, platformAdmin: false, memberships: { ten_a: "manager" as const } }
const tenantContainer = (t: any, extra: any = {}) => ({ resolve: () => ({ retrieveTenant: async () => t, ...extra }) })
const reasonOf = async (p: Promise<unknown>) => { try { await p } catch (e: any) { return e.toJSON() } return null }

describe("VAT registration status on a date", () => {
  it("a registration without a recorded effective date is not assumed for any date; never registered counts for none", () => {
    expect(vatStatusOn(reg(LEGACY), "2020-01-01")).toMatchObject({ registered: false, reason: "effective_from_unknown", effective_from: null })
    expect(vatStatusOn(reg(LEGACY), "2026-12-05")).toMatchObject({ registered: false, reason: "effective_from_unknown" })
    expect(() => assertVatEligibleOn(reg(LEGACY), "2026-12-05")).toThrow(expect.objectContaining({ details: expect.objectContaining({ reason: "vat_effective_from_required" }) }))
    expect(vatStatusOn(reg(undefined), "2026-11-01")).toMatchObject({ registered: false, reason: "never_registered" })
    expect(vatStatusOn(reg({ registered: false, number: null }), "2026-11-01")).toMatchObject({ registered: false, reason: "never_registered" })
  })
  it("a date before effective_from is not registered; the effective date itself is", () => {
    const t = reg({ ...R, effective_from: "2026-10-01" })
    expect(vatStatusOn(t, "2026-09-30")).toMatchObject({ registered: false, reason: "before_effective_from", effective_from: "2026-10-01" })
    expect(vatStatusOn(t, "2026-10-01").registered).toBe(true)
    expect(vatStatusOn(t, "2026-12-05").registered).toBe(true)
  })
  it("a deregistered business was registered inside [effective_from, effective_to]", () => {
    const t = reg({ registered: false, number: null, effective_from: "2026-01-01", effective_to: "2026-06-30" })
    expect(vatStatusOn(t, "2026-03-01").registered).toBe(true)
    expect(vatStatusOn(t, "2026-06-30").registered).toBe(true)
    expect(vatStatusOn(t, "2026-07-01")).toMatchObject({ registered: false, reason: "after_effective_to", effective_to: "2026-06-30" })
    expect(vatStatusOn(t, "2025-12-31")).toMatchObject({ registered: false, reason: "before_effective_from" })
  })
  it("ignores malformed dates in settings", () => {
    expect(vatWindowOf(reg({ ...R, effective_from: "yesterday", effective_to: 5 }))).toEqual({ effective_from: null, effective_to: null })
  })
})

describe("setVatRegistration keeps the effective dates", () => {
  const mk = () => {
    const raws: any[] = []
    const svc = { retrieveTenant: jest.fn(async () => ({ id: "ten_1", settings: {} })) }
    const pg = { raw: jest.fn(async (sql: string, b: any[]) => (raws.push({ sql, b }), { rows: [{ id: "ten_1" }] })) }
    return { raws, c: { resolve: (k: string) => (k === TENANT_MODULE ? svc : pg) } }
  }
  it("stores effective_from and effective_to inside settings.vat", async () => {
    const { c, raws } = mk()
    const r: any = await setVatRegistration(c, "ten_1", { registered: true, number: "200000000000003", effective_from: "2026-10-01" }, "user:u1")
    expect(JSON.parse(raws[0].b[0])).toMatchObject({ registered: true, effective_from: "2026-10-01", effective_to: null })
    expect(r.window).toEqual({ effective_from: "2026-10-01", effective_to: null })
  })
  it("refuses a malformed date, a future-less inverted window and effective_to while registered", async () => {
    const { c } = mk()
    const base = { registered: true, number: "200000000000003" }
    expect((await reasonOf(setVatRegistration(c, "ten_1", { ...base, effective_from: "01-10-2026" }, "u"))).details.reason).toBe("invalid_effective_date")
    expect((await reasonOf(setVatRegistration(c, "ten_1", { registered: false, effective_from: "2026-06-01", effective_to: "2026-01-01" }, "u"))).details.reason).toBe("invalid_effective_date")
    expect((await reasonOf(setVatRegistration(c, "ten_1", { ...base, effective_to: "2026-01-01" }, "u"))).details.reason).toBe("effective_to_requires_deregistration")
  })
})

describe("expense VAT is eligible by the expense date, not by today's registration", () => {
  const ctx = (t: any) => ({ container: tenantContainer(t), tenantId: "ten_a" })
  const base = { amount: 11, vat_amount: 1, category: "rent" as const, payment_method: "cash" as const }
  it("an expense dated before the effective date is refused with a clear reason and details", async () => {
    const t = reg({ ...R, effective_from: "2026-10-01" })
    const e = await reasonOf(previewExpense(ctx(t), { ...base, date: "2026-09-15" }))
    expect(e).toMatchObject({ code: "invalid_input", details: { reason: "vat_not_registered_on_date", expense_date: "2026-09-15", effective_from: "2026-10-01" } })
    expect(e.user_message.ar).toBeTruthy()
    const ok = await previewExpense(ctx(t), { ...base, date: "2026-10-01" })
    expect(ok.will_record).toMatchObject({ vat_amount: "1.000", vat_recoverable: true, vat_treatment: "recoverable_input_vat" })
  })
  it("never registered keeps vat_not_registered; a business deregistered later still records VAT dated inside its window", async () => {
    const never = await reasonOf(previewExpense(ctx(reg(undefined)), { ...base, date: "2026-11-02" }))
    expect(never.details.reason).toBe("vat_not_registered")
    const dereg = reg({ registered: false, number: null, effective_from: "2026-01-01", effective_to: "2026-06-30" })
    expect((await previewExpense(ctx(dereg), { ...base, date: "2026-03-02" })).will_record.vat_amount).toBe("1.000")
    expect((await reasonOf(previewExpense(ctx(dereg), { ...base, date: "2026-08-02" }))).details.reason).toBe("vat_not_registered_on_date")
  })
  it("vat_recoverable without vat_amount is refused; false records non-recoverable VAT", async () => {
    const t = reg(R)
    expect((await reasonOf(previewExpense(ctx(t), { date: "2026-11-02", amount: 11, vat_recoverable: false }))).details.reason).toBe("vat_recoverable_without_vat")
    const p = await previewExpense(ctx(t), { ...base, date: "2026-11-02", vat_recoverable: false })
    expect(p.will_record).toMatchObject({ vat_recoverable: false, vat_treatment: "non_recoverable_vat", cost_amount: "11.000", net_amount: "10.000" })
    const rec = await previewExpense(ctx(t), { ...base, date: "2026-11-02" })
    expect(rec.will_record).toMatchObject({ vat_recoverable: true, cost_amount: "10.000", net_amount: "10.000" })
  })
  it("createExpense refuses before the effective date and stores vat_recoverable", async () => {
    const created: any[] = []
    const svc = { retrieveTenant: async () => reg({ ...R, effective_from: "2026-10-01" }), createExpenses: async (r: any) => (created.push(r), { id: "exp_1", ...r, revision: 1 }), listExpenses: async () => [], createExpenseEvents: async () => ({}) }
    const pg = { raw: async () => ({ rows: [] }) }
    const c = { resolve: (k: string) => (k === "__pg_connection__" ? pg : svc) }
    const cx = { container: c, tenantId: "ten_a", actor: { ...manager, type: "api_client" as const, name: "Sara" } }
    expect((await reasonOf(createExpense(cx, { ...base, date: "2026-09-01" } as any))).details.reason).toBe("vat_not_registered_on_date")
    expect(created).toHaveLength(0)
    await createExpense(cx, { ...base, date: "2026-10-05", vat_recoverable: false } as any)
    expect(created[0]).toMatchObject({ vat_amount: "1.000", vat_recoverable: false })
  })
  it("the capabilities accept vat_recoverable and stay strict", () => {
    const ok = { date: "2026-11-02", amount: 11, category: "rent", payment_method: "cash", vat_amount: 1 }
    expect(getCapability("finance.expenses.create")!.input.safeParse({ ...ok, vat_recoverable: false }).success).toBe(true)
    expect(getCapability("finance.expenses.create")!.input.safeParse({ ...ok, vat_recoverable: "no" }).success).toBe(false)
    expect(getCapability("finance.expenses.update")!.input.safeParse({ id: "exp_1", vat_recoverable: true }).success).toBe(true)
  })
})

describe("expense view splits recoverable and non-recoverable VAT", () => {
  const row = { id: "exp_1", expense_date: "2026-11-02", amount: 11, raw_amount: { value: "11.000" }, currency_code: "bhd", category: "rent", payment_method: "cash", revision: 1, created_by: "u" }
  it("reports treatment and the cost that counts in profit", () => {
    expect(expenseView({ ...row, vat_amount: 1, raw_vat_amount: { value: "1.000" }, vat_recoverable: true })).toMatchObject({ vat_recoverable: true, vat_treatment: "recoverable_input_vat", cost_amount: "10.000" })
    expect(expenseView({ ...row, vat_amount: 1, raw_vat_amount: { value: "1.000" }, vat_recoverable: false })).toMatchObject({ vat_recoverable: false, vat_treatment: "non_recoverable_vat", cost_amount: "11.000" })
    expect(expenseView({ ...row, vat_amount: 1, raw_vat_amount: { value: "1.000" } })).toMatchObject({ vat_recoverable: true, cost_amount: "10.000" }) // legacy rows default to recoverable
    expect(expenseView(row)).toMatchObject({ vat_amount: null, vat_recoverable: null, vat_treatment: "none", cost_amount: "11.000" })
  })
})

describe("approval preview shows VAT-only changes", () => {
  const cur = { id: "exp_1", tenant_id: "ten_a", vendor_id: null, source: "manual", expense_date: "2026-11-02", amount: 11, raw_amount: { value: "11.000" }, currency_code: "bhd", category: "rent", payment_method: "cash", revision: 3, vat_amount: 1, raw_vat_amount: { value: "1.000" }, vat_recoverable: true }
  const ctx = (t = reg(R)) => ({ tenantId: "ten_a", vendorId: null, actor: manager, container: { resolve: () => ({ retrieveTenant: async () => t, listExpenses: async () => [cur] }) } })
  it("a vat_amount-only change returns before, after and per-field changes", async () => {
    const p: any = await previewExpenseUpdate(ctx(), "exp_1", { vat_amount: "1.500" })
    expect(p.before).toMatchObject({ amount: "11.000", vat_amount: "1.000", vat_recoverable: true, vat_treatment: "recoverable_input_vat", net_amount: "10.000", cost_amount: "10.000" })
    expect(p.after).toMatchObject({ amount: "11.000", vat_amount: "1.500", vat_recoverable: true, net_amount: "9.500", cost_amount: "9.500" })
    expect(p.changes).toEqual({ vat_amount: { from: "1.000", to: "1.500" } })
    expect(p.will_record).toMatchObject({ vat_amount: "1.500" })
  })
  it("a recoverable-flag-only change shows the flag and the cost moving", async () => {
    const p: any = await previewExpenseUpdate(ctx(), "exp_1", { vat_recoverable: false })
    expect(p.changes).toEqual({ vat_recoverable: { from: true, to: false } })
    expect(p.before.cost_amount).toBe("10.000")
    expect(p.after).toMatchObject({ vat_treatment: "non_recoverable_vat", cost_amount: "11.000" })
  })
  it("clearing VAT shows it, and a date moved before registration is refused in the preview", async () => {
    const p: any = await previewExpenseUpdate(ctx(), "exp_1", { vat_amount: null })
    expect(p.changes).toEqual({ vat_amount: { from: "1.000", to: null } })
    expect(p.after).toMatchObject({ vat_amount: null, vat_recoverable: null, vat_treatment: "none", cost_amount: "11.000" })
    const e = await reasonOf(previewExpenseUpdate(ctx(reg({ ...R, effective_from: "2026-10-01" })), "exp_1", { date: "2026-09-01" }))
    expect(e.details.reason).toBe("vat_not_registered_on_date")
  })
  it("finance.expenses.update's capability preview uses it", async () => {
    const p: any = await getCapability("finance.expenses.update")!.preview!(ctx() as any, { id: "exp_1", vat_amount: "2.000" } as any)
    expect(p).toMatchObject({ expense_id: "exp_1", changes: { vat_amount: { from: "1.000", to: "2.000" } } })
  })
  it("updateExpense refuses a date before the registration when VAT stays", async () => {
    const e = await reasonOf(updateExpense(ctx(reg({ ...R, effective_from: "2026-10-01" })), "exp_1", { date: "2026-09-01" }))
    expect(e.details.reason).toBe("vat_not_registered_on_date")
  })
})

describe("profit separates recoverable and non-recoverable VAT", () => {
  const rows = (o: any = {}) => [{ currency_code: "bhd", total: "100.000", count: 4, recoverable_vat: "6.000", non_recoverable_vat: "2.000", ...o }]
  const container = (r: any[]) => ({ resolve: () => ({ raw: async () => ({ rows: r }) }) })
  const p = { from: new Date("2026-11-01T00:00:00+03:00"), to: new Date("2026-12-01T00:00:00+03:00"), timezone: "Asia/Bahrain", environment: "production" }
  it("net_before_tax subtracts the cost (gross minus recoverable VAT); expenses_total stays the gross", async () => {
    const r: any = { summary: { by_currency: [{ currency_code: "bhd", net_sales: "500.000" }] }, definitions: {} }
    await withExpenses(container(rows()) as any, manager as any, { id: "ten_a", handle: "shop", settings: {} }, p, r)
    expect(r.summary.by_currency[0]).toMatchObject({ expenses_total: "100.000", recoverable_vat_total: "6.000", non_recoverable_vat_total: "2.000", expenses_cost_total: "94.000", net_before_tax: "406.000" })
    expect(r.expenses.by_currency[0]).toEqual({ currency_code: "bhd", count: 4, expenses_total: "100.000", recoverable_vat_total: "6.000", non_recoverable_vat_total: "2.000", expenses_cost_total: "94.000", net_sales: "500.000", net_before_tax: "406.000" })
    expect(r.definitions.net_before_tax).toMatch(/recoverable/i)
  })
  it("non-recoverable VAT stays in the cost; legacy rows without the split count as no recoverable VAT change", async () => {
    const r: any = { summary: { by_currency: [{ currency_code: "bhd", net_sales: "10.000" }] }, definitions: {} }
    await withExpenses(container(rows({ recoverable_vat: "0", non_recoverable_vat: "3.000", total: "20.000" })) as any, manager as any, { id: "ten_a", handle: "shop", settings: {} }, p, r)
    expect(r.summary.by_currency[0]).toMatchObject({ expenses_cost_total: "20.000", net_before_tax: "-10.000" })
    const r2: any = { summary: { by_currency: [{ currency_code: "bhd", net_sales: "10.000" }] }, definitions: {} }
    await withExpenses(container([{ currency_code: "bhd", total: "4", count: 1 }]) as any, manager as any, { id: "ten_a", handle: "shop", settings: {} }, p, r2)
    expect(r2.summary.by_currency[0]).toMatchObject({ expenses_cost_total: "4.000", net_before_tax: "6.000" })
  })
  it("the expense summary adds the same split per currency", async () => {
    const sumRows = [{ currency_code: "bhd", category: "rent", payment_method: "cash", expense_date: "2026-11-02", total: "11.000", count: 1, recoverable_vat: "1.000", non_recoverable_vat: "0" }]
    const s: any = await expenseSummary({ container: container(sumRows), tenantId: "ten_a" }, { from: p.from, to: p.to, timezone: p.timezone, interval: "month" })
    expect(s.summary.by_currency[0]).toEqual({ currency_code: "bhd", count: 1, total: "11.000", recoverable_vat_total: "1.000", non_recoverable_vat_total: "0.000", cost_total: "10.000" })
  })
})
