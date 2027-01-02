jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn() }))
jest.mock("../erp/quotations", () => ({ ...jest.requireActual("../erp/quotations"), latestDraft: jest.fn(), getQuotation: jest.fn() }))
import "../capabilities"
import { getCapability, listCapabilities } from "../registry"

/**
 * Every action that can wait for a person either records what was reviewed (approvalBinding) or is listed here with why
 * its input already fixes it. A new approval-producing capability fails this test until one of the two is chosen.
 */
const FIXED_BY_INPUT = new Set<string>([
  // the input names every value that will be applied
  "business.profile.update", "calendar.preferences.set", "catalog.products.create", "catalog.variants.create", "catalog.variants.update", "checkout.settings.set", "customers.contact.update", "customers.relationship.set", "delivery.options.create", "marketplace.vendors.set_status", "memory.settings.set", "promotions.create", "promotions.update", "accounting.setup_configure", "accounting.opening_balances.capture", "payments.offline_methods.set",
  // the input names the amounts, parties and lines recorded
  "finance.assets.acquire", "finance.bank_accounts.upsert", "finance.bank_statements.import", "finance.bank.allocate", "finance.bank.allocation.correct", "finance.bank.clear", "finance.budgets.set", "finance.cost_centers.upsert", "finance.departments.upsert", "finance.expenses.create", "finance.expenses.update", "finance.opening_receivables.import", "finance.purchase_orders.create", "finance.purchase_orders.update", "finance.purchase_orders.receive", "finance.purchases.advance", "finance.purchases.advance_allocate", "finance.purchases.invoice", "finance.purchases.pay", "finance.purchases.refund", "finance.purchases.return", "finance.purchases.suppliers.upsert", "finance.vat.close_period", "finance.vat.record_payment", "payments.record", "payments.refund_record", "payments.refund_record_external",
  // the input names the attempt, the outcome and the evidence; the attempt's payment and amount never change and the handler asks the provider again
  "payments.capture_resolutions.propose",
  // a fixed record that assistants cannot edit (changes to it are people-only or themselves approvals)
  "accounting.reconcile_held_refund",   "finance.expenses.delete", "finance.purchase_orders.open", "finance.purchase_orders.cancel", "finance.quotations.convert", "payments.confirm", "payments.reverse", "payments.refund_external_confirm", "payments.paid_session.complete", "orders.cancel", "orders.customer_requests.decide", "memory.decisions.decide", "memory.recommendations.respond", "memory.reviews.complete", "bookings.cancel_request",
  // its own version or revision check refuses a changed item
  "campaigns.schedule", "campaigns.cancel", "campaigns.retry", "memory.entries.confirm", "memory.policies.decide", "website.schedule_publish",
  // versions are immutable, or the action only stops or retries
  "website.rollback", "website.unpublish", "accounting.retry_failed",
])

const bound = (c: { approvalBinding?: unknown; bindProposal?: unknown }) => !!c.approvalBinding || !!c.bindProposal

const waits = () => listCapabilities().filter((c) => !c.platformOnly && !c.humanOnly && c.action !== "read" && (c.action === "sensitive" || c.humanApproval || c.apiClientApproval))

describe("approval content binding", () => {
  it("every approval-producing capability is bound or listed as fixed by its input", () => {
    const unclassified = waits().filter((c) => !bound(c) && !FIXED_BY_INPUT.has(c.name)).map((c) => c.name)
    expect(unclassified).toEqual([])
    expect([...FIXED_BY_INPUT].filter((n) => !waits().some((c) => c.name === n) || bound(getCapability(n)!))).toEqual([])
  })

  it("a capability binds its approval one way only: the stored input (bindProposal) or a recorded state (approvalBinding)", () => {
    expect(listCapabilities().filter((c) => c.bindProposal && c.approvalBinding).map((c) => c.name)).toEqual([])
    const { defineCapability } = require("../registry")
    const both = { name: "test.both_bindings", title: "t", description: "t", action: "sensitive", scope: "x", minRole: "viewer", input: require("zod").z.object({}).strict(), bindProposal: async (_c: any, i: any) => i, approvalBinding: async () => ({}), handler: async () => ({}) }
    expect(() => defineCapability(both)).toThrow(/both bindProposal and approvalBinding/)
  })

  it("quotation sending is bound to the draft that send sends, not to ERP's older answer", async () => {
    const quotations = require("../erp/quotations")
    let version = 1
    quotations.latestDraft.mockImplementation(async () => ({ event_id: `quo:v${version}`, version, draft: {} }) as any)
    quotations.getQuotation.mockImplementation(async () => ({ available: true, quotation: { version: 1, grand_total: "5.000", currency: "BHD" } }) as any)
    const cap = getCapability("finance.quotations.send")!
    const ctx = { container: {}, tenantId: "ten_x" } as any
    const seen = await cap.approvalBinding!(ctx, { id: "q_1" })
    version = 2
    expect(await cap.approvalBinding!(ctx, { id: "q_1" })).not.toEqual(seen)
    // ERP lags behind: the preview names the version that would be sent and shows no older total as its own.
    expect(await cap.preview!(ctx, { id: "q_1" })).toMatchObject({ version: 2, grand_total: null })
  })
})
