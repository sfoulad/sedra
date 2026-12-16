jest.mock("../plans", () => ({ resolvePlan: async () => null }))
jest.mock("../erp/finance-reports", () => ({
  FINANCE_REPORTS: ["vat", "vat_return", "closed_periods", "bank_reconciliation", "cash_flow"], VAT_FAMILY: new Set(["vat", "vat_return", "closed_periods"]), FINANCE_REPORT_PERIODS: ["today"],
  runFinanceReport: jest.fn(async () => ({ available: false, reason: "erp_not_active", detail: "no_ledger" })),
}))
jest.mock("../erp/emit", () => ({ rebuildUnbuilt: jest.fn() }))
jest.mock("../erp/outbox", () => ({ erpSyncStatus: jest.fn(), previewRetryFailed: jest.fn(), retryFailedErpEvents: jest.fn() }))
jest.mock("../erp/provision", () => ({ requestProvisioningAgain: jest.fn() }))
jest.mock("../erp/business", () => ({ erpBusinessOf: jest.fn() }))
jest.mock("../erp/setup", () => ({ erpSetupStatus: jest.fn() }))
import "../capabilities/accounting"
import { getCapability } from "../registry"

const plans = require("../plans")
const container = { resolve: () => ({ listEntitlementOverrides: async () => [] }) }
const run = (input: any) => (getCapability("finance.erp_report") as any).handler({ container, tenantId: "ten_a" }, input)
const planWith = (features: Record<string, boolean>) => { plans.resolvePlan = async () => ({ code: "p", version: 1, name: "P", entitlements: { modules: {}, features, limits: {} } }) }

describe("finance.erp_report plan gate", () => {
  it("refuses vat for a plan that sets vat_reports false and bank_reconciliation when banking is false", async () => {
    planWith({ vat_reports: false })
    await expect(run({ report: "vat", period: "today" })).rejects.toMatchObject({ details: { reason: "not_in_plan", feature: "vat_reports" } })
    planWith({ banking: false })
    await expect(run({ report: "bank_reconciliation", period: "today" })).rejects.toMatchObject({ details: { reason: "not_in_plan", feature: "banking" } })
  })
  it("vat_return and closed_periods are gated by vat_reports like vat (and reachable when it is true or unset)", async () => {
    planWith({ vat_reports: false })
    for (const report of ["vat_return", "closed_periods"]) {
      await expect(run({ report, period: "last_quarter" })).rejects.toMatchObject({ details: { reason: "not_in_plan", feature: "vat_reports" } })
    }
    planWith({ vat_reports: true })
    for (const report of ["vat_return", "closed_periods"]) expect(await run({ report, period: "last_quarter" })).toMatchObject({ reason: "erp_not_active" })
    planWith({})
    expect(await run({ report: "closed_periods", period: "last_quarter" })).toMatchObject({ reason: "erp_not_active" })
  })
  it("a plan that leaves them unset or true reaches the report, so a business without a ledger gets the ledger reason", async () => {
    planWith({})
    expect(await run({ report: "vat", period: "today" })).toMatchObject({ reason: "erp_not_active" })
    planWith({ banking: true, vat_reports: true })
    expect(await run({ report: "bank_reconciliation", period: "today" })).toMatchObject({ reason: "erp_not_active" })
  })
  it("other reports are not gated by these keys", async () => {
    planWith({ vat_reports: false, banking: false })
    expect(await run({ report: "cash_flow", period: "today" })).toMatchObject({ reason: "erp_not_active" })
  })
})
