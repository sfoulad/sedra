import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { z } from "zod"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { defineCapability } from "../../src/lib/foulad/registry"
import { decideApproval, invoke } from "../../src/lib/foulad/pipeline"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"
import "../../src/lib/foulad/capabilities"

jest.setTimeout(240 * 1000)

let executions: Array<{ marker: string; qty: number; by: string }> = []
let rejectHook: string[] = []
defineCapability({
  name: "test.rc_probe",
  title: "Request-changes probe",
  description: "Integration-test capability: an AI proposal that records every execution.",
  action: "write",
  scope: "write",
  minRole: "manager",
  tenantScoped: true,
  humanApproval: true,
  mcpExempt: "integration test only",
  input: z.object({ marker: z.string(), qty: z.number().int().min(1).max(10) }).strict(),
  handler: async (ctx, input) => {
    executions.push({ marker: input.marker, qty: input.qty, by: `${ctx.actor.type}:${ctx.actor.id}` })
    return { done: input.marker }
  },
  onReject: async (_c, _a, input) => {
    rejectHook.push(input.marker)
  },
} as any)

/**
 * "Request changes" on an AI proposal, from the first proposal to the final execution (docs/contracts/approvals-request-changes.md):
 * the person sends it back with the changes wanted, the proposing assistant reads them through approvals.list, revises it with
 * approvals.revise, a person approves the revision, and only then does anything run. The original stays as history.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("approval request changes", () => {
      const c = () => getContainer() as any
      let a: any
      let b: any
      let n = 0
      const owner = (id = "user_rc_owner") => ({ type: "user" as const, id, scopes: "*" as const, platformAdmin: false, memberships: { [a.tenant.id]: "owner" as const } })
      const client = (id: string, tenantId = () => a.tenant.id) => ({ type: "api_client" as const, id, scopes: "*" as const, platformAdmin: false, memberships: { [tenantId()]: "manager" as const } })
      const call = (actor: any, tenant: string, capability: string, input: any = {}, extra: any = {}) => invoke(c(), actor, { capability, tenant, input, idempotency_key: `rc-${++n}-${Date.now()}-key`, ...extra }, { channel: "rest" })
      const propose = async (marker: string, qty = 1, by = client("apic_rc_1")) => {
        const r: any = await call(by, a.tenant.id, "test.rc_probe", { marker, qty })
        expect(r.status).toBe("pending_approval")
        return r.approval_id as string
      }
      const row = async (id: string) => (await (c().resolve(AGENT_GOVERNANCE_MODULE) as any).listApprovalRequests({ id }, { take: 1 }))[0]

      beforeAll(async () => {
        a = await provisionTenant(c(), { handle: `rc-a-${Date.now()}`, name: "RC A" })
        b = await provisionTenant(c(), { handle: `rc-b-${Date.now()}`, name: "RC B" })
      })
      beforeEach(() => { executions = []; rejectHook = [] })

      it("runs the whole journey: propose, request changes, read, revise, approve, execute", async () => {
        const first = await propose("v1", 1)
        expect(executions).toEqual([])

        // The reason (the changes wanted) is required, and a person's own request cannot be sent back.
        await expect(decideApproval(c(), owner(), first, "request_changes")).rejects.toMatchObject({ details: { reason: "changes_required" } })
        const noText: any = await decideApproval(c(), owner(), first, "request_changes").catch((e: any) => e.toJSON())
        expect(noText.user_message.ar).toMatch(/\S/)
        const sent: any = await decideApproval(c(), owner(), first, "request_changes", "  Use quantity 2, not 1  ")
        expect(sent).toMatchObject({ id: first, status: "rejected", outcome: "changes_requested", requested_changes: "Use quantity 2, not 1" })
        expect(executions).toEqual([])
        expect(rejectHook).toEqual([]) // not refused: the capability's reject hook does not run

        // The proposing assistant sees the changes (MCP: approvals_list), flagged as untrusted text.
        const listed: any = await call(client("apic_rc_1"), a.tenant.id, "approvals.list", { outcome: "changes_requested" })
        expect(listed.ok).toBe(true)
        expect(listed.meta.untrusted_content).toBe(true)
        expect(listed.data).toEqual([expect.objectContaining({ id: first, status: "rejected", outcome: "changes_requested", requested_changes: "Use quantity 2, not 1", revision_state: "open", revised_by: null })])

        // The original can never run: approving it now is a conflict and nothing executes.
        await expect(decideApproval(c(), owner(), first, "approve")).rejects.toMatchObject({ details: { reason: "approval_already_decided", status: "rejected" } })
        expect(executions).toEqual([])

        // The revision is a new pending proposal; the capability still has not run.
        const revised: any = await call(client("apic_rc_1"), a.tenant.id, "approvals.revise", { approval_id: first, input: { marker: "v2", qty: 2 } })
        expect(revised.ok).toBe(true)
        expect(revised.data).toMatchObject({ revision_of: first, revision: 1, status: "pending_approval" })
        const second = revised.data.approval_id as string
        expect(second).not.toBe(first)
        expect(executions).toEqual([])

        // History is intact: the original keeps its input and status and points at the revision; the revision points back.
        const o = await row(first)
        expect(o).toMatchObject({ status: "rejected", input: { marker: "v1", qty: 1 }, result: { decision: "changes_requested", revision_state: "revised", revised_by: second } })
        const r2 = await row(second)
        expect(r2).toMatchObject({ status: "pending", requested_by_type: "api_client", requested_by_id: "apic_rc_1", input: { marker: "v2", qty: 2 }, preview: { revision_of: first, revision: 1 } })
        const after: any = await call(client("apic_rc_1"), a.tenant.id, "approvals.list", {})
        expect(after.data.find((x: any) => x.id === first)).toMatchObject({ outcome: "changes_requested", revision_state: "revised", revised_by: second })
        expect(after.data.find((x: any) => x.id === second)).toMatchObject({ status: "pending", revision_of: first, revision: 1 })

        // One revision per request.
        const again: any = await call(client("apic_rc_1"), a.tenant.id, "approvals.revise", { approval_id: first, input: { marker: "v3", qty: 3 } })
        expect(again.ok).toBe(false)
        expect(again.error.details.reason).toBe("already_revised")

        // Final approval executes it once, as the approving person.
        const done: any = await decideApproval(c(), owner("user_rc_final"), second, "approve")
        expect(done.status).toBe("executed")
        expect(executions).toEqual([{ marker: "v2", qty: 2, by: "user:user_rc_final" }])
        expect(await row(first)).toMatchObject({ status: "rejected", input: { marker: "v1", qty: 1 } })

        // A retry of the same decision returns the stored outcome; the opposite decisions are conflicts.
        expect(await decideApproval(c(), owner(), first, "request_changes", "again")).toMatchObject({ outcome: "changes_requested", replayed: true })
        await expect(decideApproval(c(), owner(), first, "reject")).rejects.toMatchObject({ details: { reason: "approval_already_decided" } })
        expect(rejectHook).toEqual([])
        expect(executions).toHaveLength(1)
      })

      it("keeps a refused revision retryable and never executes without a new approval", async () => {
        const first = await propose("bad", 1)
        await decideApproval(c(), owner(), first, "request_changes", "qty must be at most 10")
        const bad: any = await call(client("apic_rc_1"), a.tenant.id, "approvals.revise", { approval_id: first, input: { marker: "bad", qty: 99 } })
        expect(bad.ok).toBe(false) // validation runs again on the revision
        expect((await row(first)).result.revision_state).toBe("open")
        const dry: any = await call(client("apic_rc_1"), a.tenant.id, "approvals.revise", { approval_id: first, input: { marker: "ok", qty: 3 } }, { dry_run: true })
        expect(dry.status).toBe("dry_run")
        expect((await row(first)).result.revision_state).toBe("open")
        const good: any = await call(client("apic_rc_1"), a.tenant.id, "approvals.revise", { approval_id: first, input: { marker: "ok", qty: 3 } })
        expect(good.data.status).toBe("pending_approval")
        expect(executions).toEqual([])
      })

      it("is isolated: another client, another business and people cannot revise or see it", async () => {
        const first = await propose("iso", 1)
        await decideApproval(c(), owner(), first, "request_changes", "change it")
        // Another client of the same business: same answer as an unknown id.
        const other: any = await call(client("apic_rc_2"), a.tenant.id, "approvals.revise", { approval_id: first, input: { marker: "x", qty: 1 } })
        expect(other.ok).toBe(false)
        expect(other.error.code).toBe("not_found")
        // The same client with a seat in business B only: not a member of A, and B has no such approval.
        const bClient = client("apic_rc_1", () => b.tenant.id)
        const cross: any = await call(bClient, a.tenant.id, "approvals.revise", { approval_id: first, input: { marker: "x", qty: 1 } })
        expect(cross.ok).toBe(false)
        const viaB: any = await call(bClient, b.tenant.id, "approvals.revise", { approval_id: first, input: { marker: "x", qty: 1 } })
        expect(viaB.ok).toBe(false)
        expect(viaB.error.code).toBe("not_found")
        const listB: any = await call(bClient, b.tenant.id, "approvals.list", {})
        expect(JSON.stringify(listB.data)).not.toContain(first)
        // A person cannot revise on the assistant's behalf; the original is untouched.
        const person: any = await call(owner(), a.tenant.id, "approvals.revise", { approval_id: first, input: { marker: "x", qty: 1 } })
        expect(person.ok).toBe(false)
        expect((await row(first)).result.revision_state).toBe("open")
        expect(executions).toEqual([])
      })

      it("decides exactly once when approve and request changes race", async () => {
        const id = await propose("race", 1)
        const results = await Promise.allSettled([decideApproval(c(), owner("user_a"), id, "approve"), decideApproval(c(), owner("user_b"), id, "request_changes", "no")])
        expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1)
        const final = await row(id)
        if (final.result?.decision === "changes_requested") expect(executions).toEqual([])
        else expect(executions).toHaveLength(1)
        expect(["rejected", "executed"]).toContain(final.status)
      })

      it("only an AI or integration proposal can be sent back", async () => {
        const gov: any = c().resolve(AGENT_GOVERNANCE_MODULE)
        const mine = await gov.createApprovalRequests({ tenant_id: a.tenant.id, capability: "test.rc_probe", input: { marker: "own", qty: 1 }, requested_by_type: "user", requested_by_id: "user_rc_owner", expires_at: new Date(Date.now() + 3600_000) })
        await expect(decideApproval(c(), owner(), mine.id, "request_changes", "no")).rejects.toMatchObject({ details: { reason: "changes_not_applicable" } })
        expect((await row(mine.id)).status).toBe("pending")
        // A viewer cannot decide at all.
        const id = await propose("viewer", 1)
        const viewer = { type: "user" as const, id: "user_rc_viewer", scopes: "*" as const, platformAdmin: false, memberships: { [a.tenant.id]: "viewer" as const } }
        await expect(decideApproval(c(), viewer, id, "request_changes", "no")).rejects.toMatchObject({ code: "forbidden" })
        expect((await row(id)).status).toBe("pending")
      })
    })
  },
})
