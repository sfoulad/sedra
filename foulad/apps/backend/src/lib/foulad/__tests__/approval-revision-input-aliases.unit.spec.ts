jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import "../capabilities"
import { reviseProposal, CHANGES_REQUESTED } from "../approval-revisions"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"
import { ALL_SCOPES, type Actor } from "../authz"

/**
 * The same revision sent twice returns the existing one, whether the corrected input names a reason key by the name the tool
 * offers or by the key the capability stores. The comparison is made on the capability's own keys.
 */
const actor: Actor = { type: "api_client", id: "apic_rev", scopes: [...ALL_SCOPES] as any, platformAdmin: false, memberships: { ten_a: "owner" } }
const STORED = { order_id: "order_12345678", reason: "Customer asked to cancel" }

function container() {
  const original = { id: "apr_orig", tenant_id: "ten_a", vendor_id: null, capability: "orders.cancel", status: "rejected", requested_by_type: "api_client", requested_by_id: "apic_rev", decided_at: new Date(), preview: {}, result: { decision: CHANGES_REQUESTED }, reason: "request reason" }
  const gov = { listApprovalRequests: async () => [original] }
  const pg = { raw: async () => ({ rows: [{ id: "apr_rev1", input: STORED, status: "pending" }] }) }
  return { resolve: (k: string) => (k === AGENT_GOVERNANCE_MODULE ? gov : k === ContainerRegistrationKeys.PG_CONNECTION ? pg : undefined) } as any
}
const revise = (input: unknown) => reviseProposal(container(), actor, { tenantId: "ten_a", tenantRef: "shop-a", approvalId: "apr_orig", input, reason: "revised" })

describe("a repeated revision of a capability with an input alias", () => {
  it("returns the existing revision when the repeat uses the key the capability stores", async () => {
    expect(await revise({ order_id: "order_12345678", reason: "Customer asked to cancel" })).toMatchObject({ replayed: true, approval_id: "apr_rev1" })
  })

  it("returns the existing revision when the repeat uses the name the tool offers", async () => {
    expect(await revise({ order_id: "order_12345678", cancellation_reason: "Customer asked to cancel" })).toMatchObject({ replayed: true, approval_id: "apr_rev1" })
  })

  it("still refuses a different corrected input as already revised", async () => {
    await expect(revise({ order_id: "order_12345678", cancellation_reason: "Another reason" })).rejects.toMatchObject({ details: { reason: "already_revised" } })
  })
})
