import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { invoke, sweepInterruptedApprovals } from "../../src/lib/foulad/pipeline"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"
import "../../src/lib/foulad/capabilities"

jest.setTimeout(240 * 1000)

/**
 * An approval whose execution outcome is uncertain (swept) must be visible to the merchant's own people, tenant-filtered:
 * operations.failed and operations.audit_log (audit rows, with the approval id) and approvals.list (the row itself).
 * Another business and a viewer-only role must not see it where the role does not allow it.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("uncertain approvals are visible to the merchant, tenant-filtered", () => {
      const c = () => getContainer() as any
      const member = (tenantId: string, role: "owner" | "manager" | "viewer", id = `user_${role}`) => ({ type: "user" as const, id, scopes: "*" as const, platformAdmin: false, memberships: { [tenantId]: role } })
      const call = (actor: any, tenant: string, capability: string, input: any = {}) => invoke(c(), actor, { capability, tenant, input }, { channel: "app" })

      it("operations.failed, operations.audit_log and approvals.list show the uncertain row for its own tenant only", async () => {
        const gov: any = c().resolve(AGENT_GOVERNANCE_MODULE)
        const a = await provisionTenant(c(), { handle: `unc-a-${Date.now()}`, name: "Uncertain A" })
        const b = await provisionTenant(c(), { handle: `unc-b-${Date.now()}`, name: "Uncertain B" })
        const old = new Date(Date.now() - 3600_000)
        const mk = async (tenantId: string) => {
          const apr = await gov.createApprovalRequests({ tenant_id: tenantId, capability: "payments.refund_record", input: { marker: "x" }, requested_by_type: "api_client", requested_by_id: "apic_it", expires_at: new Date(Date.now() + 3600_000) })
          await gov.updateApprovalRequests({ id: apr.id, status: "approved", decided_by: "user_a", decided_at: old, result: { execution: "started", started_at: old.toISOString() } })
          return apr.id as string
        }
        const aprA = await mk(a.tenant.id)
        const aprB = await mk(b.tenant.id)
        expect((await sweepInterruptedApprovals(c())).uncertain).toBeGreaterThanOrEqual(2)

        const failedA: any = await call(member(a.tenant.id, "viewer"), a.tenant.id, "operations.failed")
        expect(failedA.ok).toBe(true)
        const rowsA = failedA.data.filter((r: any) => r.error === "approval_execution_uncertain")
        expect(rowsA).toEqual([expect.objectContaining({ capability: "payments.refund_record", status: "failed", approval_id: aprA })])
        expect(JSON.stringify(failedA.data)).not.toContain(aprB)

        const logA: any = await call(member(a.tenant.id, "manager"), a.tenant.id, "operations.audit_log")
        expect(logA.data.filter((r: any) => r.error === "approval_execution_uncertain").map((r: any) => r.approval_id)).toEqual([aprA])

        const listA: any = await call(member(a.tenant.id, "manager"), a.tenant.id, "approvals.list", { status: "failed" })
        expect(listA.data.map((r: any) => r.id)).toEqual([aprA])
        expect(listA.data[0].execution).toBe("uncertain")

        // Tenant isolation: a member of A cannot read B's rows by naming B.
        const cross: any = await call(member(a.tenant.id, "manager"), b.tenant.id, "operations.failed")
        expect(cross.ok).toBe(false)
        const failedB: any = await call(member(b.tenant.id, "viewer", "user_b"), b.tenant.id, "operations.failed")
        expect(failedB.data.filter((r: any) => r.error === "approval_execution_uncertain").map((r: any) => r.approval_id)).toEqual([aprB])
      })
    })
  },
})
