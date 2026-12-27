// Capability-level plan gates and contract shape for the added reports (the original gates are pinned in finance-report-plan-gate.unit.spec.ts).
jest.mock("../plans", () => ({ resolvePlan: async () => null }))
jest.mock("../erp/finance-reports", () => ({
  ...jest.requireActual("../erp/finance-reports"),
  runFinanceReport: jest.fn(async () => ({ available: false, reason: "erp_not_active", detail: "no_ledger" })),
}))
jest.mock("../erp/emit", () => ({ rebuildUnbuilt: jest.fn() }))
jest.mock("../erp/outbox", () => ({ erpSyncStatus: jest.fn(), previewRetryFailed: jest.fn(), retryFailedErpEvents: jest.fn(), erpEligible: jest.fn() }))
jest.mock("../erp/provision", () => ({ requestProvisioningAgain: jest.fn() }))
jest.mock("../erp/business", () => ({ erpBusinessOf: jest.fn() }))
jest.mock("../erp/setup", () => ({ erpSetupStatus: jest.fn() }))
import "../capabilities/accounting"
import { getCapability, describeCapability } from "../registry"
import { ADDED_REPORTS, REPORT_SPECS } from "../erp/report-catalog"
import { FINANCE_REPORTS } from "../erp/finance-reports"

const plans = require("../plans")
const container = { resolve: () => ({ listEntitlementOverrides: async () => [] }) }
const cap = getCapability("finance.erp_report") as any
const run = (input: any) => cap.handler({ container, tenantId: "ten_a" }, input)
const planWith = (features: Record<string, boolean>) => { plans.resolvePlan = async () => ({ code: "p", version: 1, name: "P", entitlements: { modules: {}, features, limits: {} } }) }
const inputFor = (report: string) => (report === "expenses" ? { report, from: "2026-11-01", to: "2026-11-30" } : report === "expense_duplicates" ? { report, amount: "5" } : { report })

describe("finance.erp_report: gates for the added reports", () => {
  const gated = ADDED_REPORTS.filter((r) => REPORT_SPECS[r].gate.feature)
  it("each gated report is refused when its plan feature is explicitly off, and reachable when on or unset", async () => {
    for (const r of gated) {
      const feature = REPORT_SPECS[r].gate.feature!
      planWith({ [feature]: false })
      await expect(run(inputFor(r))).rejects.toMatchObject({ details: { reason: "not_in_plan", feature } })
      planWith({ [feature]: true })
      expect(await run(inputFor(r))).toMatchObject({ reason: "erp_not_active" })
      planWith({})
      expect(await run(inputFor(r))).toMatchObject({ reason: "erp_not_active" })
    }
  })
  it("maps the domains: expenses, purchasing, banking and vat_reports", () => {
    const by = (f: string) => ADDED_REPORTS.filter((r) => REPORT_SPECS[r].gate.feature === f).sort()
    expect(by("expenses")).toEqual(["expense_duplicates", "expenses", "monthly_expenses"])
    expect(by("purchasing")).toEqual(["ageing_by_terms", "item_supplier_prices", "purchase_orders", "purchase_returns", "supplier_advances", "suppliers"])
    expect(by("banking")).toEqual(["bank_match_suggestions"])
    expect(by("vat_reports")).toEqual(["tax_registrations"])
  })
  it("an ungated report is not affected by other plan features being off", async () => {
    planWith({ expenses: false, purchasing: false, banking: false, vat_reports: false })
    for (const r of ADDED_REPORTS.filter((x) => !REPORT_SPECS[x].gate.feature)) expect(await run(inputFor(r))).toMatchObject({ reason: "erp_not_active" })
  })
  it("does not weaken the original gates", async () => {
    planWith({ vat_reports: false })
    await expect(run({ report: "vat", period: "today" })).rejects.toMatchObject({ details: { feature: "vat_reports" } })
    planWith({ banking: false })
    await expect(run({ report: "bank_reconciliation", period: "today" })).rejects.toMatchObject({ details: { feature: "banking" } })
  })
})

describe("finance.erp_report: contract", () => {
  it("is a read: read-only and idempotent for MCP, never destructive or open-world, and untrusted content is flagged", () => {
    expect(cap.action).toBe("read")
    expect(cap.destructive).toBeUndefined()
    expect(cap.open_world).toBeUndefined()
    expect(cap.returnsUntrustedContent).toBe(true)
    expect(cap.humanApproval).toBeFalsy()
    expect(cap.scope).toBe("reports:read")
    expect(cap.minRole).toBe("manager")
  })
  it("keeps a plain object input schema, additive: every earlier property stays and the filters are added; unknown keys are rejected", () => {
    const d: any = describeCapability(cap)
    expect(d.input_schema.type).toBe("object")
    expect(d.input_schema.additionalProperties).toBe(false)
    for (const k of ["report", "period", "from", "to", "account", "party_id", "statement_balance", "months", "draft_days", "status", "supplier_id", "po_id", "sku", "q", "limit", "expense_account", "paid_through", "category", "supplier_invoice_no", "amount", "window_days", "bank_account_code", "side", "start_date"]) expect(d.input_schema.properties).toHaveProperty(k)
    expect(d.input_schema.properties.report.enum).toEqual([...FINANCE_REPORTS])
    expect(cap.input.safeParse({ report: "suppliers", nonsense: 1 }).success).toBe(false)
    expect(cap.input.safeParse({ report: "suppliers", limit: "5" }).success).toBe(false)
  })
})
