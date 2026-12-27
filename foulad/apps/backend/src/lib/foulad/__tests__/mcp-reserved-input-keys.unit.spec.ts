jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import "../capabilities"
import { describeCapability, listCapabilities } from "../registry"

/**
 * The MCP gateway owns four argument names (tenant, idempotency_key, dry_run, reason): toInvokeBody takes them out of the
 * tool arguments and sends them as request-level fields, and for approval-gated tools it replaces the schema entry of
 * `reason` with its own optional text. A capability input key with one of these names therefore never arrives as input
 * over MCP: a required one makes every call invalid_input.
 *
 * KNOWN lists what already declares one (reported, not changed here). The test is exact both ways: a new capability that
 * declares a reserved key fails, and fixing a listed one forces its entry out of the list.
 */
const RESERVED = ["tenant", "idempotency_key", "dry_run", "reason"]
const KNOWN = [
  "approvals.revise:reason", "bookings.cancel_request:reason", "bookings.exceptions.add:reason", "campaigns.cancel:reason",
  "customers.kind.set:reason", "customers.relationship.set:reason", "finance.bank.allocation.correct:reason", "finance.bank.allocation.reverse:reason",
  "finance.expenses.delete:reason", "finance.expenses.update:reason", "finance.opening_receivables.import:dry_run", "finance.purchases.return:reason",
  "finance.quotations.lost:reason", "marketplace.vendors.set_status:reason", "memory.entries.archive:reason", "orders.cancel:reason",
  "orders.customer_requests.decide:reason", "payments.reverse:reason", "support.conversations.escalate:reason", "support.conversations.update:reason",
]

describe("MCP reserved argument names", () => {
  it("no capability offered over MCP declares an input key the gateway reserves, except the known ones", () => {
    const found = (listCapabilities() as any[])
      .filter((c) => !c.humanOnly && !c.platformOnly)
      .flatMap((c) => Object.keys((describeCapability(c).input_schema as any)?.properties ?? {}).filter((k) => RESERVED.includes(k)).map((k) => `${c.name}:${k}`))
      .sort()
    expect(found).toEqual([...KNOWN].sort())
  })
  it("accounting.reconcile_held_refund keeps its reason under a name the gateway does not take", () => {
    const props = Object.keys((describeCapability((listCapabilities() as any[]).find((c) => c.name === "accounting.reconcile_held_refund")).input_schema as any).properties)
    expect(props).toContain("reconciliation_reason")
    expect(props).not.toContain("reason")
  })
})
