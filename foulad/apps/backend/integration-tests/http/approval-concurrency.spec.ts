import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { z } from "zod"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { defineCapability } from "../../src/lib/foulad/registry"
import { decideApproval, releaseApprovalClaim, sweepInterruptedApprovals } from "../../src/lib/foulad/pipeline"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"
import "../../src/lib/foulad/capabilities"

jest.setTimeout(240 * 1000)

let executions: string[] = []
let rejectHook: string[] = []
defineCapability({
  name: "test.approval_probe",
  title: "Approval probe",
  description: "Integration-test capability: records how many times an approved request ran.",
  action: "sensitive",
  scope: "write",
  minRole: "manager",
  tenantScoped: true,
  humanApproval: true,
  mcpExempt: "integration test only",
  input: z.object({ marker: z.string() }),
  handler: async (_ctx, input) => {
    executions.push(input.marker)
    await new Promise((r) => setTimeout(r, 150))
    return { done: input.marker }
  },
  onReject: async (_c, _a, input) => {
    rejectHook.push(input.marker)
  },
} as any)

/**
 * Approval decisions on real Postgres: of two simultaneous decisions exactly one wins, the capability runs at most once,
 * a retry by the same approver gets the stored outcome and nothing re-runs.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("decideApproval atomicity and replay", () => {
      const c = () => getContainer() as any
      let biz: any
      let n = 0
      const person = (id: string) => ({ type: "user" as const, id, scopes: "*" as const, platformAdmin: false, memberships: { [biz.tenant.id]: "owner" as const } })

      const proposal = async () => {
        n += 1
        const gov: any = c().resolve(AGENT_GOVERNANCE_MODULE)
        const marker = `m${n}`
        const apr = await gov.createApprovalRequests({
          tenant_id: biz.tenant.id,
          capability: "test.approval_probe",
          input: { marker },
          requested_by_type: "api_client",
          requested_by_id: "apic_it",
          expires_at: new Date(Date.now() + 3600_000),
        })
        return { id: apr.id as string, marker }
      }
      const statusOf = async (id: string) => {
        const gov: any = c().resolve(AGENT_GOVERNANCE_MODULE)
        const [a] = await gov.listApprovalRequests({ id }, { take: 1 })
        return a
      }

      beforeEach(async () => {
        executions = []
        rejectHook = []
        biz = await provisionTenant(c(), { handle: `apr-it-${Date.now()}`, name: "Approval IT" })
      })

      it("approve + approve at the same moment: one wins and runs the capability, the other gets a conflict", async () => {
        const { id, marker } = await proposal()
        const res = await Promise.allSettled([decideApproval(c(), person("user_a"), id, "approve"), decideApproval(c(), person("user_b"), id, "approve")])
        expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1)
        const lost: any = res.find((r) => r.status === "rejected")
        expect(lost.reason).toMatchObject({ code: "conflict" })
        expect(executions).toEqual([marker])
        expect((await statusOf(id)).status).toBe("executed")
      })

      it("approve + reject at the same moment: exactly one decision is recorded; a rejected request never runs", async () => {
        const { id } = await proposal()
        const res = await Promise.allSettled([decideApproval(c(), person("user_a"), id, "approve"), decideApproval(c(), person("user_b"), id, "reject")])
        expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1)
        const final = (await statusOf(id)).status
        if (final === "rejected") {
          expect(executions).toEqual([])
          expect(rejectHook).toHaveLength(1)
        } else {
          expect(final).toBe("executed")
          expect(executions).toHaveLength(1)
          expect(rejectHook).toEqual([])
        }
      })

      it("retry of the same approval after a timeout returns the stored result without running again", async () => {
        const { id, marker } = await proposal()
        const first: any = await decideApproval(c(), person("user_a"), id, "approve")
        expect(first).toMatchObject({ status: "executed" })
        const retry: any = await decideApproval(c(), person("user_a"), id, "approve")
        expect(retry).toMatchObject({ id, status: "executed", replayed: true })
        expect(retry.result).toEqual(first.result)
        expect(executions).toEqual([marker])
        await expect(decideApproval(c(), person("user_b"), id, "approve")).rejects.toMatchObject({ code: "conflict" })
        await expect(decideApproval(c(), person("user_a"), id, "reject")).rejects.toMatchObject({ code: "conflict" })
        expect(executions).toEqual([marker])
      })


      it("an interrupted execution is identifiable, never repeated, and distinguished from completed and failed", async () => {
        const gov: any = c().resolve(AGENT_GOVERNANCE_MODULE)
        const old = new Date(Date.now() - 3600_000)
        const mk = async (result: any) => {
          const { id } = await proposal()
          await gov.updateApprovalRequests({ id, status: "approved", decided_by: "user_a", decided_at: old, result })
          return id
        }
        const neverStarted = await mk(null)
        const crashed = await mk({ execution: "started", started_at: old.toISOString() })
        const out = await sweepInterruptedApprovals(c())
        expect(out).toEqual({ released: 1, uncertain: 1 })
        // Nothing ran: back to pending, decidable again.
        expect((await statusOf(neverStarted)).status).toBe("pending")
        // An effect may have happened: failed + uncertain, audited, visible in operations.failed, not re-run.
        const u = await statusOf(crashed)
        expect(u).toMatchObject({ status: "failed", result: { ok: false, execution: "uncertain" } })
        const { rows } = await (c().resolve("__pg_connection__") as any).raw(`select error, status from foulad_audit_log where tenant_id = ? and capability = 'test.approval_probe' and error = 'approval_execution_uncertain'`, [biz.tenant.id])
        expect(rows).toEqual([{ error: "approval_execution_uncertain", status: "failed" }])
        // A retry by the original approver returns the stored uncertain outcome; another decision is a conflict; nothing runs.
        await gov.updateApprovalRequests({ id: crashed, decided_by: "user_a" })
        const replay: any = await decideApproval(c(), person("user_a"), crashed, "approve")
        expect(replay).toMatchObject({ status: "failed", replayed: true, result: { execution: "uncertain" } })
        await expect(decideApproval(c(), person("user_b"), crashed, "approve")).rejects.toMatchObject({ code: "conflict" })
        expect(executions).toEqual([])
        // A second sweep changes nothing.
        expect(await sweepInterruptedApprovals(c())).toEqual({ released: 0, uncertain: 0 })
      })

      it("a claim is never released to pending once execution has started", async () => {
        const gov: any = c().resolve(AGENT_GOVERNANCE_MODULE)
        const { id } = await proposal()
        await gov.updateApprovalRequests({ id, status: "approved", decided_by: "user_a", decided_at: new Date(), result: { execution: "started", started_at: new Date().toISOString() } })
        await releaseApprovalClaim(c(), id, "approved")
        expect((await statusOf(id)).status).toBe("approved")
      })

      it("an in-flight approval is a conflict (approval_in_progress) for a second decision", async () => {
        const { id } = await proposal()
        const running = decideApproval(c(), person("user_a"), id, "approve")
        await new Promise((r) => setTimeout(r, 60))
        await expect(decideApproval(c(), person("user_a"), id, "approve")).rejects.toMatchObject({ code: "conflict", details: { reason: "approval_in_progress" } })
        await running
        expect(executions).toHaveLength(1)
      })
    })
  },
})
