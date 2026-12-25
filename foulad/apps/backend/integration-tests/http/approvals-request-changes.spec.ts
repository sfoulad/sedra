import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { z } from "zod"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { defineCapability } from "../../src/lib/foulad/registry"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { decideApproval, invoke, sweepLapsedRevisions } from "../../src/lib/foulad/pipeline"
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
  scope: "catalog:write",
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

// Part-gated: an API client needs a person's approval only for a larger quantity (like a price change in catalog.variants.update).
defineCapability({
  name: "test.rc_gated",
  title: "Request-changes part-gated probe",
  description: "Integration-test capability: needs approval for an API client only when qty is above 5.",
  action: "write",
  scope: "catalog:write",
  minRole: "manager",
  tenantScoped: true,
  mcpExempt: "integration test only",
  input: z.object({ marker: z.string(), qty: z.number().int().min(1).max(10) }).strict(),
  apiClientApproval: { reason: "a quantity above 5", when: (_ctx, i) => i.qty > 5 },
  handler: async (ctx, input) => {
    executions.push({ marker: input.marker, qty: input.qty, by: `${ctx.actor.type}:${ctx.actor.id}` })
    return { done: input.marker }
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
      let k = 0
      let cid = "" // a fresh client per test: writes are rate limited per client
      const owner = (id = "user_rc_owner") => ({ type: "user" as const, id, scopes: "*" as const, platformAdmin: false, memberships: { [a.tenant.id]: "owner" as const } })
      const client = (id: string, tenantId = () => a.tenant.id) => ({ type: "api_client" as const, id, scopes: "*" as const, platformAdmin: false, memberships: { [tenantId()]: "manager" as const } })
      const call = (actor: any, tenant: string, capability: string, input: any = {}, extra: any = {}) => invoke(c(), actor, { capability, tenant, input, idempotency_key: `rc-${++n}-${Date.now()}-key`, ...extra }, { channel: "rest" })
      const propose = async (marker: string, qty = 1, by = client(cid)) => {
        const r: any = await call(by, a.tenant.id, "test.rc_probe", { marker, qty })
        expect(r.status).toBe("pending_approval")
        return r.approval_id as string
      }
      const row = async (id: string) => (await (c().resolve(AGENT_GOVERNANCE_MODULE) as any).listApprovalRequests({ id }, { take: 1 }))[0]

      beforeAll(async () => {
        a = await provisionTenant(c(), { handle: `rc-a-${Date.now()}`, name: "RC A" })
        b = await provisionTenant(c(), { handle: `rc-b-${Date.now()}`, name: "RC B" })
      })
      beforeEach(() => { executions = []; rejectHook = []; cid = `apic_rc_${Date.now()}_${++k}` })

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
        const listed: any = await call(client(cid), a.tenant.id, "approvals.list", { outcome: "changes_requested" })
        expect(listed.ok).toBe(true)
        expect(listed.meta.untrusted_content).toBe(true)
        expect(listed.data).toEqual([expect.objectContaining({ id: first, status: "rejected", outcome: "changes_requested", requested_changes: "Use quantity 2, not 1", revision_state: "open", revised_by: null })])

        // The original can never run: approving it now is a conflict and nothing executes.
        await expect(decideApproval(c(), owner(), first, "approve")).rejects.toMatchObject({ details: { reason: "approval_already_decided", status: "rejected" } })
        expect(executions).toEqual([])

        // The revision is a new pending proposal; the capability still has not run.
        const revised: any = await call(client(cid), a.tenant.id, "approvals.revise", { approval_id: first, input: { marker: "v2", qty: 2 } })
        expect(revised.ok).toBe(true)
        expect(revised.data).toMatchObject({ revision_of: first, revision: 1, status: "pending_approval" })
        const second = revised.data.approval_id as string
        expect(second).not.toBe(first)
        expect(executions).toEqual([])

        // History is intact: the original keeps its input and status and points at the revision; the revision points back.
        const o = await row(first)
        expect(o).toMatchObject({ status: "rejected", input: { marker: "v1", qty: 1 }, result: { decision: "changes_requested", revision_state: "revised", revised_by: second } })
        const r2 = await row(second)
        expect(r2).toMatchObject({ status: "pending", requested_by_type: "api_client", requested_by_id: cid, input: { marker: "v2", qty: 2 }, preview: { revision_of: first, revision: 1 } })
        const after: any = await call(client(cid), a.tenant.id, "approvals.list", {})
        expect(after.data.find((x: any) => x.id === first)).toMatchObject({ outcome: "changes_requested", revision_state: "revised", revised_by: second })
        expect(after.data.find((x: any) => x.id === second)).toMatchObject({ status: "pending", revision_of: first, revision: 1 })

        // One revision per request.
        const again: any = await call(client(cid), a.tenant.id, "approvals.revise", { approval_id: first, input: { marker: "v3", qty: 3 } })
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
        const bad: any = await call(client(cid), a.tenant.id, "approvals.revise", { approval_id: first, input: { marker: "bad", qty: 99 } })
        expect(bad.ok).toBe(false) // validation runs again on the revision
        expect((await row(first)).result.revision_state).toBe("open")
        const dry: any = await call(client(cid), a.tenant.id, "approvals.revise", { approval_id: first, input: { marker: "ok", qty: 3 } }, { dry_run: true })
        expect(dry.status).toBe("dry_run")
        expect((await row(first)).result.revision_state).toBe("open")
        const good: any = await call(client(cid), a.tenant.id, "approvals.revise", { approval_id: first, input: { marker: "ok", qty: 3 } })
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
        const bClient = client(cid, () => b.tenant.id)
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

      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const sendBack = async (id: string, why = "change it") => decideApproval(c(), owner(), id, "request_changes", why)
      const revise = (id: string, input: any, by = client(cid), extra: any = {}) => call(by, a.tenant.id, "approvals.revise", { approval_id: id, input }, extra)

      it("refuses a revision of a part-gated capability that would run without a person's decision", async () => {
        const gated: any = await call(client(cid), a.tenant.id, "test.rc_gated", { marker: "big", qty: 9 })
        expect(gated.status).toBe("pending_approval")
        // A direct call below the gate runs at once for the same client (the gate is part of the capability), so the revision must not.
        await sendBack(gated.approval_id, "make it smaller")
        const before = (await pg().raw(`select count(*)::int as n from foulad_approval_request where tenant_id = ?`, [a.tenant.id])).rows[0].n
        const refused: any = await revise(gated.approval_id, { marker: "small", qty: 2 })
        expect(refused.ok).toBe(false)
        expect(refused.error.code).toBe("conflict")
        expect(refused.error.details.reason).toBe("revision_not_gated")
        expect(executions).toEqual([]) // the handler never ran
        expect((await pg().raw(`select count(*)::int as n from foulad_approval_request where tenant_id = ?`, [a.tenant.id])).rows[0].n).toBe(before) // nothing proposed either
        expect((await row(gated.approval_id)).result.revision_state).toBe("open") // slot stays open
        const audits = await (c().resolve(AGENT_GOVERNANCE_MODULE) as any).listAuditLogs({ tenant_id: a.tenant.id, capability: "test.rc_gated", status: "denied" }, { take: 20 })
        expect(audits.some((x: any) => /would run without a person/.test(x.error ?? ""))).toBe(true)
        // A revision that still needs approval is proposed (never run) and links back in the same create.
        const ok: any = await revise(gated.approval_id, { marker: "mid", qty: 7 })
        expect(ok.data).toMatchObject({ status: "pending_approval", revision_of: gated.approval_id, revision: 1 })
        expect(executions).toEqual([])
        expect(await row(ok.data.approval_id)).toMatchObject({ status: "pending", preview: { revision_of: gated.approval_id, revision: 1 } })
      })

      it("a repeat of the same revision returns the existing approval; a different one names it in the conflict", async () => {
        const first = await propose("rep", 1)
        await sendBack(first)
        const r1: any = await revise(first, { marker: "rep2", qty: 2 })
        const again: any = await revise(first, { marker: "rep2", qty: 2 })
        expect(again.ok).toBe(true)
        expect(again.data).toMatchObject({ approval_id: r1.data.approval_id, replayed: true })
        expect((await pg().raw(`select count(*)::int as n from foulad_approval_request where preview->>'revision_of' = ?`, [first])).rows[0].n).toBe(1)
        const other: any = await revise(first, { marker: "rep3", qty: 3 })
        expect(other.ok).toBe(false)
        expect(other.error.details).toMatchObject({ reason: "already_revised", revised_by: r1.data.approval_id })
      })

      it("closes the revision window after 24 hours", async () => {
        const first = await propose("late", 1)
        await sendBack(first)
        await pg().raw(`update foulad_approval_request set decided_at = now() - interval '25 hours' where id = ?`, [first])
        const r: any = await revise(first, { marker: "late2", qty: 2 })
        expect(r.ok).toBe(false)
        expect(r.error.details.reason).toBe("revision_window_closed")
        expect(executions).toEqual([])
      })

      it("allows at most 5 rounds on one chain", async () => {
        let id = await propose("r0", 1)
        for (let round = 1; round <= 5; round++) {
          await sendBack(id, `round ${round}`)
          const r: any = await revise(id, { marker: `r${round}`, qty: 1 })
          expect(r.data).toMatchObject({ revision: round, status: "pending_approval" })
          id = r.data.approval_id
        }
        await sendBack(id, "one more")
        const sixth: any = await revise(id, { marker: "r6", qty: 1 })
        expect(sixth.ok).toBe(false)
        expect(sixth.error.details).toMatchObject({ reason: "revision_limit_reached", limit: 5 })
        expect(executions).toEqual([])
      })

      it("retakes a stale claimed slot once, links the revision at creation and never leaves two approvable revisions", async () => {
        const first = await propose("stale", 1)
        await sendBack(first)
        // A crashed attempt: slot claimed 5 minutes ago, never linked.
        await pg().raw(`update foulad_approval_request set result = result || jsonb_build_object('revision_state','claimed','revision_claimed_at',(now() - interval '5 minutes')::text,'revision_claim','dead') where id = ?`, [first])
        const fresh: any = await revise(first, { marker: "stale2", qty: 2 })
        expect(fresh.data).toMatchObject({ revision_of: first, status: "pending_approval" })
        // A slow first attempt finishing late: its claim token is gone, so it cannot link (simulated by an unlinked orphan with the same link).
        const gov: any = c().resolve(AGENT_GOVERNANCE_MODULE)
        const orphan = await gov.createApprovalRequests({ tenant_id: a.tenant.id, capability: "test.rc_probe", input: { marker: "stale-late", qty: 3 }, preview: { revision_of: first, revision: 1 }, requested_by_type: "api_client", requested_by_id: cid, expires_at: new Date(Date.now() + 3600_000) })
        const rows = (await pg().raw(`select id, status from foulad_approval_request where preview->>'revision_of' = ? order by created_at`, [first])).rows
        expect(rows.map((r: any) => r.id)).toEqual([fresh.data.approval_id, orphan.id])
        // The chain's own link names exactly one; a repeat resolves to it, not to the orphan.
        expect((await row(first)).result.revised_by).toBe(fresh.data.approval_id)
        const lost = await propose("lostlink", 1)
        await sendBack(lost)
        const created = await gov.createApprovalRequests({ tenant_id: a.tenant.id, capability: "test.rc_probe", input: { marker: "lost2", qty: 2 }, preview: { revision_of: lost, revision: 1 }, requested_by_type: "api_client", requested_by_id: cid, expires_at: new Date(Date.now() + 3600_000) })
        // Crash after create, before link: the same revision again recovers it instead of making a second.
        const recovered: any = await revise(lost, { marker: "lost2", qty: 2 })
        expect(recovered.data).toMatchObject({ approval_id: created.id, replayed: true })
        expect((await pg().raw(`select count(*)::int as n from foulad_approval_request where preview->>'revision_of' = ?`, [lost])).rows[0].n).toBe(1)
      })

      it("two simultaneous revisions of one request: exactly one proposal exists", async () => {
        const first = await propose("par", 1)
        await sendBack(first)
        const rs: any[] = await Promise.all([revise(first, { marker: "par-a", qty: 2 }), revise(first, { marker: "par-b", qty: 3 })])
        expect(rs.filter((r) => r.ok)).toHaveLength(1)
        expect((await pg().raw(`select count(*)::int as n from foulad_approval_request where preview->>'revision_of' = ? and status = 'pending'`, [first])).rows[0].n).toBe(1)
      })

      it("executed, expired and refused proposals cannot be sent back or revised", async () => {
        const done = await propose("exec", 1)
        await decideApproval(c(), owner(), done, "approve")
        const r1: any = await revise(done, { marker: "x", qty: 1 })
        expect(r1.ok).toBe(false)
        expect(r1.error.details.reason).toBe("changes_not_requested")
        await expect(sendBack(done)).rejects.toMatchObject({ details: { reason: "approval_already_decided" } })
        const old = await propose("old", 1)
        await pg().raw(`update foulad_approval_request set expires_at = now() - interval '1 minute' where id = ?`, [old])
        await expect(sendBack(old)).rejects.toMatchObject({ code: "conflict" })
        const r2: any = await revise(old, { marker: "x", qty: 1 })
        expect(r2.ok).toBe(false)
        const rej = await propose("rej", 1)
        await decideApproval(c(), owner(), rej, "reject")
        const r3: any = await revise(rej, { marker: "x", qty: 1 })
        expect(r3.error.details.reason).toBe("changes_not_requested")
      })

      it("records the request for changes in the audit log with a comment excerpt and hash, and finds old requests by outcome", async () => {
        const id = await propose("audit", 1)
        const why = `Please use quantity 2. ${"x".repeat(300)}`
        await sendBack(id, why)
        const logs = await (c().resolve(AGENT_GOVERNANCE_MODULE) as any).listAuditLogs({ tenant_id: a.tenant.id, capability: "test.rc_probe", action_class: "sensitive" }, { take: 50, order: { created_at: "DESC" } })
        const entry = logs.find((l: any) => l.result_summary?.approval_id === id && l.result_summary?.decision === "request_changes")
        expect(entry.result_summary).toMatchObject({ outcome: "changes_requested", comment_sha256: expect.stringMatching(/^[0-9a-f]{64}$/) })
        expect(entry.result_summary.comment_excerpt).toBe(why.slice(0, 120)) // an excerpt only, never the whole comment
        expect(entry.result_summary.comment_sha256).toBe(require("crypto").createHash("sha256").update(why).digest("hex"))
        expect(JSON.stringify(entry.result_summary)).not.toContain(why)
        // The outcome filter is a query, not a scan of the newest rows: 210 later rejections do not hide the old request.
        const gov: any = c().resolve(AGENT_GOVERNANCE_MODULE)
        await gov.createApprovalRequests(Array.from({ length: 210 }, (_, i) => ({ tenant_id: a.tenant.id, capability: "test.rc_probe", input: { marker: `bulk${i}`, qty: 1 }, status: "rejected", requested_by_type: "api_client", requested_by_id: "apic_rc_bulk", expires_at: new Date(Date.now() + 3600_000) })))
        const listed: any = await call(client(cid), a.tenant.id, "approvals.list", { outcome: "changes_requested", limit: 100 })
        expect(listed.data.map((x: any) => x.id)).toContain(id)
        expect(listed.data.every((x: any) => x.outcome === "changes_requested")).toBe(true)
      })

      it("a request nobody revises lapses after the window: the reject hook runs once, a revision in flight is untouched", async () => {
        const lapsing = await propose("lapse-me", 1)
        const revised = await propose("lapse-revised", 1)
        const fresh = await propose("lapse-fresh", 1)
        for (const id of [lapsing, revised, fresh]) await sendBack(id)
        const rv: any = await revise(revised, { marker: "lapse-revised2", qty: 2 })
        expect(rv.ok).toBe(true)
        await pg().raw(`update foulad_approval_request set decided_at = now() - interval '25 hours' where id in (?, ?)`, [lapsing, revised])
        expect(rejectHook).toEqual([])
        await sweepLapsedRevisions(c())
        expect(rejectHook).toEqual(["lapse-me"])
        expect((await row(lapsing)).result).toMatchObject({ revision_state: "lapsed", reject_hook: "done", decision: "changes_requested" })
        expect((await row(revised)).result.revision_state).toBe("revised")
        expect((await row(fresh)).result.revision_state).toBe("open")
        await sweepLapsedRevisions(c())
        expect(rejectHook).toEqual(["lapse-me"]) // once
        const late: any = await revise(lapsing, { marker: "x", qty: 1 })
        expect(late.ok).toBe(false)
        expect(executions).toEqual([])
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
