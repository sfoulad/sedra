import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { z } from "zod"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { FouladError } from "../../src/lib/foulad/errors"
import { defineCapability } from "../../src/lib/foulad/registry"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { reviseProposal } from "../../src/lib/foulad/approval-revisions"
import { claimRejectHookReplay, decideApproval, markExecutionStarted, releaseApprovalClaim, sweepInterruptedApprovals, sweepLapsedRevisions } from "../../src/lib/foulad/pipeline"
import expireApprovals from "../../src/jobs/expire-approvals"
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
  scope: "catalog:write",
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
    if (input.marker.startsWith("boom")) throw new Error("reject hook failed")
    rejectHook.push(input.marker)
  },
} as any)
// Proposed by an AI client (not human-approval): the requester is rebuilt from the client at decision time.
defineCapability({
  name: "test.approval_probe_client",
  title: "Approval probe (client requester)",
  description: "Integration-test capability: its requester is rebuilt from the proposing API client.",
  action: "sensitive",
  scope: "catalog:write",
  minRole: "manager",
  tenantScoped: true,
  mcpExempt: "integration test only",
  input: z.object({ marker: z.string() }),
  handler: async (_ctx, input) => {
    executions.push(input.marker)
    return { done: input.marker }
  },
} as any)

// Refund-type probe: refuses with details.reason while "lockHeld" is set (no side effect), like a refund lock wait timeout.
let lockHeld: string | null = null
defineCapability({
  name: "test.approval_probe_refund",
  title: "Approval probe (refund lock)",
  description: "Integration-test capability: refuses without side effect while its lock is held.",
  action: "sensitive",
  scope: "catalog:write",
  minRole: "manager",
  tenantScoped: true,
  humanApproval: true,
  mcpExempt: "integration test only",
  input: z.object({ marker: z.string() }),
  handler: async (_ctx, input) => {
    if (lockHeld) throw new FouladError("conflict", "A refund is already in progress", { reason: lockHeld })
    executions.push(input.marker)
    await new Promise((r) => setTimeout(r, 150))
    return { done: input.marker }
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

      const proposal = async (o: any = {}, input: any = {}) => {
        n += 1
        const gov: any = c().resolve(AGENT_GOVERNANCE_MODULE)
        const marker = `m${n}`
        const apr = await gov.createApprovalRequests({
          tenant_id: biz.tenant.id,
          capability: "test.approval_probe",
          input: { marker, ...input },
          requested_by_type: "api_client",
          requested_by_id: "apic_it",
          expires_at: new Date(Date.now() + 3600_000),
          ...o,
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
        lockHeld = null
        rejectHook = []
        biz = await provisionTenant(c(), { handle: `apr-it-${Date.now()}`, name: "Approval IT" })
      })

      it("a refund approval refused with refund_in_progress ends pending (fields cleared) and a retry succeeds once the lock is free", async () => {
        const { id, marker } = await proposal({ capability: "test.approval_probe_refund" })
        lockHeld = "refund_in_progress"
        await expect(decideApproval(c(), person("user_a"), id, "approve")).rejects.toMatchObject({ code: "conflict", details: { reason: "refund_in_progress" } })
        const pending = await statusOf(id)
        expect(pending).toMatchObject({ status: "pending", decided_by: null, decided_at: null, result: null })
        expect(executions).toEqual([])
        lockHeld = null
        // Two concurrent approvers on the released row: exactly one runs it.
        const res = await Promise.allSettled([decideApproval(c(), person("user_a"), id, "approve"), decideApproval(c(), person("user_b"), id, "approve")])
        expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1)
        expect(executions).toEqual([marker])
        expect((await statusOf(id)).status).toBe("executed")
      })

      it("any other refusal of a refund approval still ends failed", async () => {
        const { id } = await proposal({ capability: "test.approval_probe_refund" })
        lockHeld = "something_else"
        const d: any = await decideApproval(c(), person("user_a"), id, "approve")
        expect(d.status).toBe("failed")
        expect(await statusOf(id)).toMatchObject({ status: "failed", decided_by: "user_a", result: { execution: "failed" } })
        expect(executions).toEqual([])
      })

      const client = () => ({ type: "api_client" as const, id: "apic_it", scopes: "*" as const, platformAdmin: false, memberships: { [biz.tenant.id]: "manager" as const } })
      const reviseAs = (id: string, marker: string) => reviseProposal(c(), client(), { tenantId: biz.tenant.id, tenantRef: biz.tenant.id, approvalId: id, input: { marker } })

      it("request changes + request changes at the same moment: one decision; nothing runs; approve afterwards is refused", async () => {
        const { id } = await proposal()
        const res = await Promise.allSettled([decideApproval(c(), person("user_a"), id, "request_changes", "one"), decideApproval(c(), person("user_b"), id, "request_changes", "two")])
        expect(res.filter((r) => r.status === "fulfilled" && !(r.value as any).replayed)).toHaveLength(1)
        expect(executions).toEqual([])
        await expect(decideApproval(c(), person("user_a"), id, "approve")).rejects.toMatchObject({ details: { reason: "approval_already_decided" } })
        expect(executions).toEqual([])
      })

      it("revise + revise at the same moment: one new proposal, linked once; the other is a conflict", async () => {
        const { id } = await proposal()
        await decideApproval(c(), person("user_a"), id, "request_changes", "change")
        const res = await Promise.allSettled([reviseAs(id, "rev-a"), reviseAs(id, "rev-b")])
        expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1)
        expect(res.find((r) => r.status === "rejected")).toMatchObject({ reason: { code: "conflict" } })
        const pg = c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
        expect((await pg.raw(`select count(*)::int as n from foulad_approval_request where preview->>'revision_of' = ? and status = 'pending'`, [id])).rows[0].n).toBe(1)
        expect((await statusOf(id)).result.revised_by).toBeTruthy()
        expect(executions).toEqual([])
      })

      it("revise + lapse sweep at the same moment: exactly one of them acts and the reject hook never runs for a revised request", async () => {
        const { id, marker } = await proposal()
        await decideApproval(c(), person("user_a"), id, "request_changes", "change")
        const pg = c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
        await pg.raw(`update foulad_approval_request set decided_at = now() - interval '23 hours 59 minutes 59 seconds' where id = ?`, [id])
        // Just inside the window: the sweep claims nothing, the revision wins.
        await Promise.allSettled([reviseAs(id, "rev-w"), sweepLapsedRevisions(c())])
        expect((await statusOf(id)).result.revision_state).toBe("revised")
        expect(rejectHook).toEqual([])
        // Past the window: the sweep wins, runs the hook once, and a revision is refused.
        const second = await proposal()
        await decideApproval(c(), person("user_a"), second.id, "request_changes", "change")
        await pg.raw(`update foulad_approval_request set decided_at = now() - interval '25 hours' where id = ?`, [second.id])
        const res = await Promise.allSettled([reviseAs(second.id, "rev-x"), sweepLapsedRevisions(c())])
        expect((res[0] as any).status).toBe("rejected")
        expect(rejectHook).toEqual([second.marker])
        expect((await statusOf(second.id)).result.revision_state).toBe("lapsed")
        expect(marker).toBeTruthy()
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
        // Other approved rows (none expected here) must not break the assertion: it is about these two rows.
        expect(out.released).toBeGreaterThanOrEqual(1)
        expect(out.uncertain).toBeGreaterThanOrEqual(1)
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
        await sweepInterruptedApprovals(c())
        expect((await statusOf(crashed)).result).toMatchObject({ execution: "uncertain" })
        expect((await statusOf(neverStarted)).status).toBe("pending")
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
        // Wait until the claim is visible (status approved) instead of sleeping a fixed time.
        for (let i = 0; i < 200 && (await statusOf(id)).status !== "approved"; i += 1) await new Promise((r) => setTimeout(r, 10))
        expect((await statusOf(id)).status).toBe("approved")
        await expect(decideApproval(c(), person("user_a"), id, "approve")).rejects.toMatchObject({ code: "conflict", details: { reason: "approval_in_progress" } })
        await running
        expect(executions).toHaveLength(1)
      })

      it("the same approver deciding twice at the same moment runs the capability once", async () => {
        const { id, marker } = await proposal()
        const res = await Promise.allSettled([decideApproval(c(), person("user_a"), id, "approve"), decideApproval(c(), person("user_a"), id, "approve")])
        expect(executions).toEqual([marker])
        expect(res.filter((r) => r.status === "fulfilled" && !(r.value as any).replayed)).toHaveLength(1)
        for (const r of res) if (r.status === "rejected") expect((r.reason as any).code).toBe("conflict")
        expect((await statusOf(id)).status).toBe("executed")
      })

      it("the execution marker is written only by the claimant and only once; otherwise nothing is invoked", async () => {
        const gov: any = c().resolve(AGENT_GOVERNANCE_MODULE)
        const { id } = await proposal()
        await gov.updateApprovalRequests({ id, status: "approved", decided_by: "user_b", decided_at: new Date() })
        // A stalled process of user_a lost the claim (released and taken by user_b): its marker write matches no row.
        expect(await markExecutionStarted(c(), id, "user_a")).toBe(false)
        expect(await markExecutionStarted(c(), id, "user_b")).toBe(true)
        expect(await markExecutionStarted(c(), id, "user_b")).toBe(false)
        expect((await statusOf(id)).result).toMatchObject({ execution: "started" })
        expect(executions).toEqual([])
      })

      it("an expired request is never decided, and the expiry never overwrites a claimed one", async () => {
        const expired = await proposal({ expires_at: new Date(Date.now() - 1000) })
        await expect(decideApproval(c(), person("user_a"), expired.id, "approve")).rejects.toMatchObject({ code: "conflict" })
        expect((await statusOf(expired.id)).status).toBe("expired")
        // Claimed (approved) with a past expiry, as if the claim won the race against the list: the job leaves it alone.
        const claimed = await proposal({ expires_at: new Date(Date.now() - 1000) })
        const gov: any = c().resolve(AGENT_GOVERNANCE_MODULE)
        await gov.updateApprovalRequests({ id: claimed.id, status: "approved", decided_by: "user_a", decided_at: new Date() })
        const pending = await proposal({ expires_at: new Date(Date.now() - 1000) })
        await (expireApprovals as any)(c())
        expect((await statusOf(claimed.id)).status).toBe("approved")
        expect((await statusOf(pending.id)).status).toBe("expired")
        expect(executions).toEqual([])
      })

      it("release paths: a failing requester check or reject hook returns the claim to pending and nothing runs", async () => {
        const gov: any = c().resolve(AGENT_GOVERNANCE_MODULE)
        const ai = await gov.createApprovalRequests({ tenant_id: biz.tenant.id, capability: "test.approval_probe_client", input: { marker: "gone" }, requested_by_type: "api_client", requested_by_id: "apic_missing", expires_at: new Date(Date.now() + 3600_000) })
        await expect(decideApproval(c(), person("user_a"), ai.id, "approve")).rejects.toMatchObject({ code: "forbidden" })
        expect(await statusOf(ai.id)).toMatchObject({ status: "pending", decided_by: null })
        const boom = await proposal({}, { marker: "boom" })
        await expect(decideApproval(c(), person("user_a"), boom.id, "reject")).rejects.toThrow(/reject hook failed/)
        expect(await statusOf(boom.id)).toMatchObject({ status: "pending", decided_by: null })
        expect(executions).toEqual([])
      })

      it("simultaneous retries of a rejection run a reject hook that never ran exactly once (conditional claim)", async () => {
        const gov: any = c().resolve(AGENT_GOVERNANCE_MODULE)
        const { id, marker } = await proposal()
        await gov.updateApprovalRequests({ id, status: "rejected", decided_by: "user_a", decided_at: new Date(Date.now() - 3600_000) })
        const res = await Promise.allSettled([1, 2, 3, 4].map(() => decideApproval(c(), person("user_a"), id, "reject")))
        expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(4)
        expect(rejectHook).toEqual([marker])
        // A stamped replay inside the grace period is not claimable again; a done hook never is.
        const other = await proposal()
        await gov.updateApprovalRequests({ id: other.id, status: "rejected", decided_by: "user_a", decided_at: new Date(Date.now() - 3600_000) })
        expect(await claimRejectHookReplay(c(), other.id)).toBe(true)
        expect(await claimRejectHookReplay(c(), other.id)).toBe(false)
        expect(await claimRejectHookReplay(c(), id)).toBe(false)
      })

      it("a retried rejection finishes a reject hook that never ran, once", async () => {
        const gov: any = c().resolve(AGENT_GOVERNANCE_MODULE)
        const { id, marker } = await proposal()
        // Crash after the rejected claim, before the hook: rejected, no hook marker.
        await gov.updateApprovalRequests({ id, status: "rejected", decided_by: "user_a", decided_at: new Date(Date.now() - 3600_000) })
        const retry: any = await decideApproval(c(), person("user_a"), id, "reject")
        expect(retry).toMatchObject({ status: "rejected", replayed: true })
        expect(rejectHook).toEqual([marker])
        await decideApproval(c(), person("user_a"), id, "reject")
        expect(rejectHook).toEqual([marker])
        expect((await statusOf(id)).result).toMatchObject({ reject_hook: "done" })
        expect(executions).toEqual([])
      })
    })
  },
})
