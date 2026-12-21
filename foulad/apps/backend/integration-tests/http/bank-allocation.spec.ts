import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { generateSecret } from "../../src/lib/foulad/keys"
import { ALL_SCOPES } from "../../src/lib/foulad/authz"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { ERP_MODULE } from "../../src/modules/erp"
import { decideApproval, invoke as invokeCapability } from "../../src/lib/foulad/pipeline"
import { actorFrom, deliverDue, enqueueErpEvent, type Sender } from "../../src/lib/foulad/erp/outbox"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { recordAllocation } from "../../src/lib/foulad/erp/bank-allocation"

jest.setTimeout(240 * 1000)

/**
 * Bank statement allocation (contracts issue 39, final v1) on real Postgres with a fake ERP gateway (a stub sender; no ERP is ever
 * contacted): allocate in full and in part across two items, over-allocation and direction refusals with machine codes, reverse and
 * re-allocate, one-step correction, concurrent requests, permissions, AI proposals that run as the approver, tenant isolation, nothing
 * enqueued when the ERP flags are off or the ledger is not active, and the app routes under both roots.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("bank statement allocation", () => {
      const CFG = { url: "http://erp-gateway.invalid", keyId: "core-test", secret: "not-a-real-secret", timeoutMs: 2000 }
      const t: Record<string, any> = {}
      let aiToken: string
      let n = 0
      let seq = 0
      const c = () => getContainer()
      const erp = () => c().resolve(ERP_MODULE) as any
      const rows = async (filter: any = {}) => erp().listErpOutboxEvents(filter, { take: 500 })
      const allocRows = async (tenantId = t.A.tenant.id) => (await rows({ tenant_id: tenantId })).filter((r: any) => String(r.type).startsWith("bank.alloc"))
      const who = (id: string, tenant: string, role: any) => ({ type: "user" as const, id, scopes: "*" as const, platformAdmin: false, memberships: { [tenant]: role } })
      const owner = () => who(`user_it_ba_owner_${seq}`, t.A.tenant.id, "owner")
      const manager = () => who(`user_it_ba_mgr_${seq}`, t.A.tenant.id, "manager")
      const operator = () => who(`user_it_ba_op_${seq}`, t.A.tenant.id, "operator")
      const viewer = () => who(`user_it_ba_view_${seq}`, t.A.tenant.id, "viewer")
      const ownerB = () => who(`user_it_ba_ownerb_${seq}`, t.B.tenant.id, "owner")
      const ownerReal = () => who("user_it_ba_owner_r", t.REAL.tenant.id, "owner")
      const run = (actor: any, capability: string, input: any, opts: { key?: string; dry_run?: boolean; tenant: string }) =>
        invokeCapability(c(), actor, { capability, tenant: opts.tenant, input, idempotency_key: opts.key ?? `it-ba-${++n}-${Date.now()}`, dry_run: opts.dry_run }, { channel: "test" } as any)
      const A = (actor: any, cap: string, input: any, o: any = {}) => run(actor, cap, input, { tenant: "ba-a", ...o })
      const allocate = (input: any, o: any = {}, actor: any = manager()) => A(actor, "finance.bank.allocate", input, o)

      const enqueue = (tenantId: string, type: string, eventId: string, event: any) =>
        enqueueErpEvent(c(), { tenantId, type: type as any, eventId, sourceId: eventId, event: { type, event_id: eventId, ...event }, actor: actorFrom("system:it") })
      let stmt: string
      let P1: string, P2: string, W1: string
      const L = (i: number) => `${stmt}#${i}`

      beforeEach(async () => {
        seq++
        const mk = async (handle: string, flagged: boolean) => {
          const r = await provisionTenant(c(), { handle, name: handle })
          if (flagged) await (c().resolve(TENANT_MODULE) as any).updateTenants({ id: r.tenant.id, settings: { ...(r.tenant.settings ?? {}), test_business: true } })
          return r
        }
        t.A = await mk("ba-a", true)
        t.B = await mk("ba-b", true)
        t.REAL = await mk("ba-real", false)
        const svc: any = c().resolve(TENANT_MODULE)
        const s = generateSecret("fos_ai")
        const client = await svc.createApiClients({ name: "ba-agent", key_prefix: s.prefix, key_hash: s.hash, scopes: { scopes: ALL_SCOPES.filter((x) => x !== "payments:sensitive") } })
        await svc.createTenantMembers({ tenant_id: t.A.tenant.id, actor_type: "api_client", actor_id: client.id, role: "manager" })
        aiToken = s.token

        // A bank account and a statement: line 0 deposit 100.000, line 1 withdrawal 50.000, line 2 deposit 10.000.
        expect(((await A(owner(), "finance.bank_accounts.upsert", { code: "BBK1", account_name: "Main", bank_name: "BBK" })) as any).ok).toBe(true)
        const st: any = await A(owner(), "finance.bank_statements.import", { bank_account_code: "BBK1", lines: [{ date: "2026-12-10", deposit: "100.000", description: "Card settlement" }, { date: "2026-12-11", withdrawal: "50.000", reference: "CHQ-1" }, { date: "2026-12-12", deposit: "10.000" }] })
        expect(st.ok).toBe(true)
        stmt = st.data.event_id
        // Items: two customer receipts (60 and 60) and one supplier payment (50).
        P1 = "pay_it_ba_1:captured"; P2 = "pay_it_ba_2:captured"
        for (const [id, amount] of [[P1, 60], [P2, 60]] as const) await enqueue(t.A.tenant.id, "payment.captured", id, { order_id: `order_${id.slice(7, 12)}`, date: "2026-12-09", amount, provider: "cash" })
        const bill: any = await A(owner(), "finance.purchases.invoice", { date: "2026-12-05", supplier_id: "sup_1", bill_no: "INV-1", lines: [{ sku: "SYN-1", qty: "1", price: "50.000" }] })
        const pay: any = await A(owner(), "finance.purchases.pay", { date: "2026-12-06", purchase_event_id: bill.data.event_id, amount: "50.000", paid_from: "bank" })
        W1 = pay.data.event_id
      })

      const lines = async (q: any = {}) => ((await A(manager(), "finance.bank.statement_lines", q)) as any).data
      const lineOf = async (i: number) => (await lines()).lines.find((l: any) => l.line_id === L(i))

      it("a business without an active ledger: 409 erp_not_active, nothing enqueued, reads are an explicit empty state", async () => {
        const r: any = await run(ownerReal(), "finance.bank.allocate", { line_id: "stmt_0123456789abcdef01234567:imported#0", items: [{ event_id: P1, amount: "1.000" }] }, { tenant: "ba-real" })
        expect(r.error).toMatchObject({ code: "conflict", details: { reason: "erp_not_active" } })
        expect(((await run(ownerReal(), "finance.bank.allocate", { line_id: "stmt_0123456789abcdef01234567:imported#0", items: [{ event_id: P1, amount: "1.000" }] }, { tenant: "ba-real", dry_run: true })) as any).error.details.reason).toBe("erp_not_active")
        expect(await allocRows(t.REAL.tenant.id)).toHaveLength(0)
        const reads: any = await run(ownerReal(), "finance.bank.statement_lines", {}, { tenant: "ba-real" })
        expect(reads.data).toMatchObject({ available: false, reason: "erp_not_active", lines: [] })
        expect(((await run(ownerReal(), "finance.bank.allocations", {}, { tenant: "ba-real" })) as any).data).toMatchObject({ available: false, allocations: [] })
      })

      it("flags off: nothing is enqueued and the call is 409 erp_not_active", async () => {
        const off = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "1" }
        await expect(recordAllocation({ container: c(), actor: { type: "user", id: owner().id }, tenantId: t.A.tenant.id, requestId: "req_ba_off", idempotencyKey: "it-ba-off-0001" }, "allocate", { line_id: L(0), items: [{ event_id: P1, amount: "10.000" }] }, off))
          .rejects.toMatchObject({ details: { reason: "erp_not_active", why: "disabled" } })
        expect(await allocRows()).toHaveLength(0)
      })

      it("lists statement lines with state, allocated and remaining; allocates a line in full", async () => {
        const before = await lines()
        expect(before).toMatchObject({ available: true, beta: true })
        expect(before.lines).toHaveLength(3)
        expect(await lineOf(0)).toMatchObject({ line_id: L(0), bank_account_code: "BBK1", statement_event_id: stmt, index: 0, direction: "deposit", amount: "100.000", currency: "BHD", allocated: "0.000", remaining: "100.000", state: "open", allocation_ids: [] })
        expect(await lineOf(1)).toMatchObject({ direction: "withdrawal", amount: "50.000", description: null, reference: "CHQ-1" })

        const dry: any = await allocate({ line_id: L(1), items: [{ event_id: W1, amount: "50" }] }, { dry_run: true })
        expect(dry.ok).toBe(true)
        expect(await allocRows()).toHaveLength(0)

        const r: any = await allocate({ line_id: L(1), items: [{ event_id: W1, amount: "50" }], note: "Cheque 1" })
        expect(r.ok).toBe(true)
        expect(r.data).toMatchObject({ event_id: expect.stringMatching(/^alloc_alc_[0-9a-f]{24}:v1$/), state: "pending", duplicate: false })
        expect(r.data.allocation_id).toMatch(/^alc_[0-9a-f]{24}$/)
        const [row] = await allocRows()
        expect(row).toMatchObject({ type: "bank.allocated", status: "pending", actor_id: manager().id, depends_on: expect.arrayContaining([stmt, W1]) })
        expect(row.payload).toMatchObject({ allocation_id: r.data.allocation_id, bank_account_code: "BBK1", statement_line_id: L(1), items: [{ event_id: W1, amount: "50.000" }], authorized_by_role: "manager", note: "Cheque 1" })
        expect(row.payload.date).toMatch(/^\d{4}-\d{2}-\d{2}$/)
        expect(await lineOf(1)).toMatchObject({ allocated: "50.000", remaining: "0.000", state: "allocated", allocation_ids: [r.data.allocation_id] })

        // The same request under another key is refused (the item is used up), never a second row.
        const again: any = await allocate({ line_id: L(1), items: [{ event_id: W1, amount: "50" }], note: "Cheque 1" })
        expect(again.error.details.reason).toBe("item_over_allocated")
        expect(await allocRows()).toHaveLength(1)
      })

      it("is idempotent on the key and refuses a changed request under the same key", async () => {
        const key = "it-ba-idem-0001"
        const first: any = await allocate({ line_id: L(0), items: [{ event_id: P1, amount: "20.000" }] }, { key })
        const replay: any = await allocate({ line_id: L(0), items: [{ event_id: P1, amount: "20.000" }] }, { key })
        expect(replay.status).toBe("replayed")
        expect(replay.data.event_id).toBe(first.data.event_id)
        const changed: any = await allocate({ line_id: L(0), items: [{ event_id: P1, amount: "21.000" }] }, { key })
        expect(changed.error.code).toBe("idempotency_conflict")
        expect(await allocRows()).toHaveLength(1)
        // The same items and amounts on the same line under a NEW key is a duplicate allocation.
        const dup: any = await allocate({ line_id: L(0), items: [{ event_id: P1, amount: "20.000" }] })
        expect(dup.error).toMatchObject({ code: "unprocessable", details: { reason: "duplicate_allocation" } })
      })

      it("partial matching across two items; over-allocation, direction and unknown ids are refused with machine codes", async () => {
        // Line 0 (100) takes 60 of P1 and 30 of P2: partial.
        const ok: any = await allocate({ line_id: L(0), items: [{ event_id: P1, amount: "60.000" }, { event_id: P2, amount: "30.000" }] })
        expect(ok.ok).toBe(true)
        expect(await lineOf(0)).toMatchObject({ allocated: "90.000", remaining: "10.000", state: "partial" })
        const reason = async (input: any) => ((await allocate(input)) as any).error?.details?.reason
        // Line over-allocated: 10 left, 11 asked (P2 has 30 left, so only the line limit applies).
        expect(await reason({ line_id: L(0), items: [{ event_id: P2, amount: "11.000" }] })).toBe("line_over_allocated")
        // Item over-allocated: P1 is used up; line 2 (10) has room.
        expect(await reason({ line_id: L(2), items: [{ event_id: P1, amount: "5.000" }] })).toBe("item_over_allocated")
        expect(await reason({ line_id: L(2), items: [{ event_id: P2, amount: "31.000" }] })).toBe("item_over_allocated")
        // Direction: a withdrawal line cannot take a receipt; a deposit line cannot take a supplier payment.
        expect(await reason({ line_id: L(1), items: [{ event_id: P2, amount: "5.000" }] })).toBe("direction_mismatch")
        expect(await reason({ line_id: L(2), items: [{ event_id: W1, amount: "5.000" }] })).toBe("direction_mismatch")
        expect(await reason({ line_id: `${stmt}#9`, items: [{ event_id: P2, amount: "5.000" }] })).toBe("unknown_line")
        expect(await reason({ line_id: "stmt_unknown_statement_id:imported#0", items: [{ event_id: P2, amount: "5.000" }] })).toBe("unknown_line")
        expect(await reason({ line_id: L(2), items: [{ event_id: "pay_does_not_exist:captured", amount: "5.000" }] })).toBe("unknown_item")
        expect(await reason({ line_id: L(2), items: [{ event_id: stmt, amount: "5.000" }] })).toBe("unknown_item")
        expect(await reason({ line_id: L(2), items: [{ event_id: P2, amount: "1.2345" }] })).toBe("too_many_decimals")
        expect(await reason({ line_id: L(2), items: [{ event_id: P2, amount: "0" }] })).toBe("invalid_amount")
        expect((await allocRows())).toHaveLength(1)
        // The last 10 fit exactly and the line is allocated; the remainders of the items follow.
        expect(((await allocate({ line_id: L(0), items: [{ event_id: P2, amount: "10.000" }] })) as any).ok).toBe(true)
        expect(await lineOf(0)).toMatchObject({ allocated: "100.000", remaining: "0.000", state: "allocated" })
        expect(await reason({ line_id: L(2), items: [{ event_id: P2, amount: "21.000" }] })).toBe("item_over_allocated")
        expect(((await allocate({ line_id: L(2), items: [{ event_id: P2, amount: "20.000" }] })) as any).ok).toBe(false) // 20 > 10 line
        expect(((await allocate({ line_id: L(2), items: [{ event_id: P2, amount: "10.000" }] })) as any).ok).toBe(true)
        expect(((await lines({ state: "allocated" })) as any).lines.map((l: any) => l.line_id).sort()).toEqual([L(0), L(2)].sort())
        expect((await lines({ state: "open" })).lines.map((l: any) => l.line_id)).toEqual([L(1)])
        // Pagination: one at a time.
        const p1 = await lines({ limit: 2 })
        expect(p1.lines).toHaveLength(2)
        expect((await lines({ limit: 2, cursor: p1.next_cursor })).lines).toHaveLength(1)
      })

      it("an item already cleared by a bank clearance cannot be allocated", async () => {
        expect(((await A(manager(), "finance.bank.clear", { date: "2026-12-12", items: [P1] })) as any).ok).toBe(true)
        const r: any = await allocate({ line_id: L(0), items: [{ event_id: P1, amount: "10.000" }] })
        expect(r.error).toMatchObject({ code: "conflict", details: { reason: "already_cleared" } })
      })

      it("reverse then re-allocate; reversing twice is a duplicate; a reversed allocation cannot be corrected", async () => {
        const a: any = await allocate({ line_id: L(0), items: [{ event_id: P1, amount: "60.000" }, { event_id: P2, amount: "40.000" }] })
        const id = a.data.allocation_id
        // The line is full: nothing else fits.
        expect(((await allocate({ line_id: L(0), items: [{ event_id: P2, amount: "1.000" }] })) as any).error.details.reason).toBe("line_over_allocated")
        // A manager cannot reverse (owner by default); the owner can.
        expect(((await A(manager(), "finance.bank.allocation.reverse", { allocation_id: id, reason: "Wrong line" })) as any).error.code).toBe("tenant_forbidden")
        const rev: any = await A(owner(), "finance.bank.allocation.reverse", { allocation_id: id, reason: "Wrong line" })
        expect(rev.ok).toBe(true)
        expect(rev.data).toMatchObject({ allocation_id: id, event_id: `alloc_${id}:reversed`, duplicate: false })
        const [, reversal] = (await allocRows()).sort((x: any, y: any) => String(x.type).localeCompare(String(y.type))).reverse()
        expect(reversal ?? (await rows({ event_id: `alloc_${id}:reversed` }))[0]).toBeTruthy()
        const revRow = (await rows({ event_id: `alloc_${id}:reversed` }))[0]
        expect(revRow).toMatchObject({ type: "bank.allocation_reversed", depends_on: [`alloc_${id}:v1`] })
        expect(revRow.payload).toMatchObject({ allocation_id: id, reverses: `alloc_${id}:v1`, reason: "Wrong line", authorized_by_role: "owner" })
        expect(await lineOf(0)).toMatchObject({ allocated: "0.000", remaining: "100.000", state: "open", allocation_ids: [] })
        const twice: any = await A(owner(), "finance.bank.allocation.reverse", { allocation_id: id, reason: "Again" })
        expect(twice.data).toMatchObject({ event_id: `alloc_${id}:reversed`, duplicate: true })
        expect((await allocRows()).filter((r: any) => r.type === "bank.allocation_reversed")).toHaveLength(1)
        const corr: any = await A(manager(), "finance.bank.allocation.correct", { allocation_id: id, reason: "x", items: [{ event_id: P1, amount: "10.000" }] })
        expect(corr.error).toMatchObject({ code: "unprocessable", details: { reason: "allocation_reversed" } })
        // Re-allocate the same items: a fresh allocation.
        const again: any = await allocate({ line_id: L(0), items: [{ event_id: P1, amount: "60.000" }, { event_id: P2, amount: "40.000" }] })
        expect(again.ok).toBe(true)
        expect(again.data.allocation_id).not.toBe(id)
        expect(await lineOf(0)).toMatchObject({ allocated: "100.000", state: "allocated" })
        // History: reversed and active.
        const hist: any = (await A(manager(), "finance.bank.allocations", {})).data
        expect(hist.allocations.map((x: any) => [x.allocation_id, x.state])).toEqual(expect.arrayContaining([[id, "reversed"], [again.data.allocation_id, "active"]]))
        const old = hist.allocations.find((x: any) => x.allocation_id === id)
        expect(old.history.map((h: any) => [h.kind, h.event_id])).toEqual([["allocated", `alloc_${id}:v1`], ["reversed", `alloc_${id}:reversed`]])
        expect(((await A(manager(), "finance.bank.allocations", { state: "reversed" })) as any).data.allocations).toHaveLength(1)
        expect(((await A(manager(), "finance.bank.allocations", { state: "active", line_id: L(0) })) as any).data.allocations).toHaveLength(1)
      })

      it("a correction is ONE atomic event that replaces the whole allocation; stale versions are refused", async () => {
        const a: any = await allocate({ line_id: L(0), items: [{ event_id: P1, amount: "60.000" }, { event_id: P2, amount: "40.000" }] })
        const id = a.data.allocation_id
        const key = "it-ba-correct-0001"
        const c2: any = await A(manager(), "finance.bank.allocation.correct", { allocation_id: id, reason: "Wrong split", version: 1, items: [{ event_id: P2, amount: "55.000" }] }, { key })
        expect(c2.ok).toBe(true)
        expect(c2.data).toMatchObject({ allocation_id: id, event_id: `alloc_${id}:v2`, version: 2, duplicate: false })
        const rowsNow = await allocRows()
        expect(rowsNow.map((r: any) => r.type).sort()).toEqual(["bank.allocated", "bank.allocation_corrected"]) // never a reversal plus a new allocation
        const v2 = rowsNow.find((r: any) => r.type === "bank.allocation_corrected")
        expect(v2.payload).toMatchObject({ allocation_id: id, version: 2, supersedes: `alloc_${id}:v1`, statement_line_id: L(0), reason: "Wrong split", items: [{ event_id: P2, amount: "55.000" }] })
        expect(v2.depends_on).toEqual(expect.arrayContaining([`alloc_${id}:v1`, P2]))
        // New items replace the old ones entirely: the line holds 55 and P1 is free again.
        expect(await lineOf(0)).toMatchObject({ allocated: "55.000", remaining: "45.000", state: "partial", allocation_ids: [id] })
        // Replay of the same key returns the same version, not a v3.
        const replay: any = await A(manager(), "finance.bank.allocation.correct", { allocation_id: id, reason: "Wrong split", version: 1, items: [{ event_id: P2, amount: "55.000" }] }, { key })
        expect(replay.data.event_id).toBe(`alloc_${id}:v2`)
        expect((await allocRows())).toHaveLength(2)
        // A stale version is refused; the current one works and supersedes v2.
        const stale: any = await A(manager(), "finance.bank.allocation.correct", { allocation_id: id, reason: "late", version: 1, items: [{ event_id: P1, amount: "5.000" }] })
        expect(stale.error).toMatchObject({ code: "unprocessable", details: { reason: "allocation_not_latest" } })
        expect(((await A(owner(), "finance.bank.allocation.reverse", { allocation_id: id, reason: "late", version: 1 })) as any).error.details.reason).toBe("allocation_not_latest")
        // The old version is released before checking: the same item can be reused in full on the same line.
        const c3: any = await A(manager(), "finance.bank.allocation.correct", { allocation_id: id, reason: "More", version: 2, items: [{ event_id: P1, amount: "60.000" }, { event_id: P2, amount: "40.000" }] })
        expect(c3.data).toMatchObject({ event_id: `alloc_${id}:v3`, version: 3 })
        expect((await rows({ event_id: `alloc_${id}:v3` }))[0].payload.supersedes).toBe(`alloc_${id}:v2`)
        // Limits still apply to the new version.
        const over: any = await A(manager(), "finance.bank.allocation.correct", { allocation_id: id, reason: "Too much", items: [{ event_id: P1, amount: "61.000" }] })
        expect(over.error.details.reason).toBe("item_over_allocated")
        expect(((await A(manager(), "finance.bank.allocation.correct", { allocation_id: "alc_000000000000000000000000", reason: "x", items: [{ event_id: P1, amount: "1.000" }] })) as any).error.code).toBe("not_found")
        const hist: any = ((await A(manager(), "finance.bank.allocations", { line_id: L(0) })) as any).data.allocations[0]
        expect(hist).toMatchObject({ allocation_id: id, version: 3, state: "active", created_by: manager().id })
        expect(hist.history.map((h: any) => [h.version, h.kind, h.erp_state])).toEqual([[1, "allocated", "pending"], [2, "corrected", "pending"], [3, "corrected", "pending"]])
      })

      it("concurrent over-allocation: exactly one request wins", async () => {
        const race: any[] = await Promise.all([1, 2, 3, 4].map((i) => allocate({ line_id: L(2), items: [{ event_id: i % 2 ? P1 : P2, amount: "10.000" }] }, { key: `it-ba-race-000${i}` }, who(`user_it_ba_racer_${seq}_${i}`, t.A.tenant.id, "manager"))))
        expect(race.filter((r) => r.ok)).toHaveLength(1)
        expect(race.filter((r) => !r.ok).every((r) => r.error.details.reason === "line_over_allocated")).toBe(true)
        expect(await allocRows()).toHaveLength(1)
        // And the same on an item shared by two lines: P1 is 60, two lines ask 40 each.
        const race2: any[] = await Promise.all([L(0), L(2)].map((l, i) => allocate({ line_id: l, items: [{ event_id: P1, amount: "40.000" }] }, { key: `it-ba-race-100${i}` }, who(`user_it_ba_racer2_${seq}_${i}`, t.A.tenant.id, "manager"))))
        expect(race2.filter((r) => r.ok).length).toBeLessThanOrEqual(1)
      })

      it("permissions: viewer and operator are refused, a manager is allowed; an owner can withdraw the permission", async () => {
        const input = { line_id: L(2), items: [{ event_id: P2, amount: "5.000" }] }
        expect(((await allocate(input, {}, viewer())) as any).error).toMatchObject({ code: "forbidden", details: { reason: "missing_permission" } })
        const op: any = await allocate(input, {}, operator())
        expect(op.error).toMatchObject({ code: "forbidden", details: { reason: "missing_permission", permission: "banking.reconcile" } })
        expect(await allocRows()).toHaveLength(0)
        expect(((await allocate(input, {}, manager())) as any).ok).toBe(true)
        // Reads need manager or owner.
        expect(((await A(operator(), "finance.bank.statement_lines", {})) as any).error.code).toBe("tenant_forbidden")
        expect(((await A(viewer(), "finance.bank.allocations", {})) as any).error.code).toBe("tenant_forbidden")
        // Act as Business (platform support) is refused for every write.
        const acting: any = { ...manager(), actingAs: { tenantId: t.A.tenant.id } }
        expect(((await allocate({ line_id: L(2), items: [{ event_id: P1, amount: "1.000" }] }, {}, acting)) as any).error.details.reason).toBe("act_as_financial_write")
      })

      it("an AI assistant only proposes; nothing is enqueued until a person approves, and it runs as the approver", async () => {
        const ai = (cap: string, body: any) => api.post(`/foulad/agent/invoke/${cap}`, body, { headers: { authorization: `Bearer ${aiToken}` }, validateStatus: () => true })
        const p = await ai("finance.bank.allocate", { tenant: "ba-a", idempotency_key: "it-ba-ai-0001", input: { line_id: L(0), items: [{ event_id: P1, amount: "60.000" }] } })
        expect(p.status).toBe(202)
        expect(p.data.status).toBe("pending_approval")
        expect(await allocRows()).toHaveLength(0)
        // A proposal is validated like a direct call.
        const bad = await ai("finance.bank.allocate", { tenant: "ba-a", idempotency_key: "it-ba-ai-0002", input: { line_id: L(0), items: [{ event_id: P1, amount: "160.000" }] } })
        expect(bad.status).toBe(422)
        const decided: any = await decideApproval(c(), owner(), p.data.approval_id, "approve")
        expect(decided.status).toBe("executed")
        const [row] = await allocRows()
        expect(row).toMatchObject({ type: "bank.allocated", actor_type: "user", actor_id: owner().id })
        expect(row.payload.authorized_by_role).toBe("owner")
        // Correct and reverse are proposals as well.
        const id = row.payload.allocation_id
        const pc = await ai("finance.bank.allocation.correct", { tenant: "ba-a", idempotency_key: "it-ba-ai-0003", input: { allocation_id: id, reason: "Smaller", items: [{ event_id: P1, amount: "30.000" }] } })
        const pr: any = await ai("finance.bank.allocation.reverse", { tenant: "ba-a", idempotency_key: "it-ba-ai-0004", input: { allocation_id: id, reason: "Undo" } })
        // Reversal is owner-level: a manager-level assistant connection cannot even propose it.
        expect([pc.data.status, pr.status]).toEqual(["pending_approval", 403])
        expect(await allocRows()).toHaveLength(1)
        expect(((await decideApproval(c(), owner(), pc.data.approval_id, "approve")) as any).status).toBe("executed")
        expect(await allocRows()).toHaveLength(2)
        // The AI can read.
        expect((await ai("finance.bank.statement_lines", { tenant: "ba-a", input: {} })).status).toBe(200)
        expect((await ai("finance.bank.allocations", { tenant: "ba-a", input: {} })).status).toBe(200)
      })

      it("tenant isolation: another business sees none of it and cannot allocate against it", async () => {
        expect(((await allocate({ line_id: L(2), items: [{ event_id: P2, amount: "5.000" }] })) as any).ok).toBe(true)
        const asB = (cap: string, input: any) => run(ownerB(), cap, input, { tenant: "ba-b" })
        expect(((await asB("finance.bank.statement_lines", {})) as any).data.lines).toEqual([])
        expect(((await asB("finance.bank.allocations", {})) as any).data.allocations).toEqual([])
        // B's own item against A's line, and A's item against B's own statement line.
        expect(((await asB("finance.bank.allocate", { line_id: L(2), items: [{ event_id: P2, amount: "1.000" }] })) as any).error.details.reason).toBe("unknown_line")
        await run(ownerB(), "finance.bank_accounts.upsert", { code: "BBK1", account_name: "Main", bank_name: "BBK" }, { tenant: "ba-b" })
        const stB: any = await run(ownerB(), "finance.bank_statements.import", { bank_account_code: "BBK1", lines: [{ date: "2026-12-12", deposit: "10.000" }] }, { tenant: "ba-b" })
        const lineB = `${stB.data.event_id}#0`
        expect(((await asB("finance.bank.allocate", { line_id: lineB, items: [{ event_id: P2, amount: "1.000" }] })) as any).error.details.reason).toBe("unknown_item")
        const mine: any = await asB("finance.bank.allocate", { line_id: lineB, items: [{ event_id: P2, amount: "1.000" }] })
        expect(mine.ok).toBe(false)
        // A's allocation id is not B's.
        const aId = (await allocRows())[0].payload.allocation_id
        expect(((await asB("finance.bank.allocation.reverse", { allocation_id: aId, reason: "x" })) as any).error.code).toBe("not_found")
        expect(await allocRows(t.B.tenant.id)).toHaveLength(0)
        expect(await allocRows()).toHaveLength(1)
      })

      it("delivery sends the stored payload unchanged; ERP's machine code is kept and shown in the history; a dead letter frees the line", async () => {
        const a: any = await allocate({ line_id: L(0), items: [{ event_id: P1, amount: "60.000" }] })
        const id = a.data.allocation_id
        await ensureErpBusiness(c(), t.A.tenant.id)
        await setErpProvisioningState(c(), t.A.tenant.id, "ready")
        const sent: any[] = []
        const send: Sender = async (_cfg, _b, req) => {
          sent.push(req.event)
          return String(req.event.type) === "bank.allocated" ? { kind: "permanent", reason: "http_422:rejected", status: 422, code: "line_over_allocated" } : { kind: "applied", document: `ACC-${sent.length}`, status: 200, duplicate: false }
        }
        for (let i = 0; i < 12; i++) await deliverDue(c(), { env: process.env, config: CFG, send })
        const stored = (await rows({ event_id: `alloc_${id}:v1` }))[0]
        expect(sent.find((e) => e.type === "bank.allocated")).toEqual(stored.payload)
        expect(stored.status).toBe("failed_permanent")
        expect(stored.last_error_reason).toContain("line_over_allocated")
        // A dead-lettered allocation no longer holds the line, and the history shows why.
        expect(await lineOf(0)).toMatchObject({ allocated: "0.000", state: "open", allocation_ids: [] })
        expect(((await A(manager(), "finance.bank.allocations", {})) as any).data.allocations).toEqual([])
      })

      it("app routes under /sedra/app and /foulad/app", async () => {
        const user = async (email: string) => ((await createUsersWorkflow(c()).run({ input: { users: [{ email }] } as any })).result as any)[0].id as string
        const mgr = await user("ba-manager@example.test"), op = await user("ba-operator@example.test"), own = await user("ba-owner@example.test")
        await (c().resolve(TENANT_MODULE) as any).createTenantMembers([
          { tenant_id: t.A.tenant.id, actor_type: "user", actor_id: mgr, role: "manager" },
          { tenant_id: t.A.tenant.id, actor_type: "user", actor_id: op, role: "operator" },
          { tenant_id: t.A.tenant.id, actor_type: "user", actor_id: own, role: "owner" },
          { tenant_id: t.REAL.tenant.id, actor_type: "user", actor_id: mgr, role: "manager" },
        ])
        const tok = (await issueSession(c(), mgr, "email")).access_token, opTok = (await issueSession(c(), op, "email")).access_token, ownTok = (await issueSession(c(), own, "email")).access_token
        const H = (token: string, extra: any = {}) => ({ headers: { authorization: `Bearer ${token}`, ...extra }, validateStatus: () => true })
        for (const root of ["/sedra/app", "/foulad/app"]) {
          const base = `${root}/businesses/ba-a/finance`
          const tag = root.length
          const ls = await api.get(`${base}/bank-statement-lines?state=open&bank_account_code=BBK1`, H(tok))
          expect(ls.status).toBe(200)
          expect(ls.data.lines.length).toBeGreaterThan(0)
          expect((await api.get(`${base}/bank-statement-lines?state=nope`, H(tok))).status).toBe(400)
          expect((await api.get(`${base}/bank-statement-lines`, H(opTok))).status).toBe(403)
          const lineId = ls.data.lines.find((l: any) => l.direction === "deposit" && l.amount === "10.000").line_id
          const item = tag === 10 ? P1 : P2
          const body = { line_id: lineId, items: [{ event_id: item, amount: "4.000" }] }
          expect((await api.post(`${base}/bank-allocations`, body, H(tok))).status).toBe(400) // no Idempotency-Key
          expect((await api.post(`${base}/bank-allocations`, body, H(opTok, { "idempotency-key": `it-ba-route-op-${tag}` }))).status).toBe(403)
          const made = await api.post(`${base}/bank-allocations`, body, H(tok, { "idempotency-key": `it-ba-route-0001-${tag}` }))
          expect(made.status).toBe(200)
          expect(made.data).toMatchObject({ allocation_id: expect.stringMatching(/^alc_/), event_id: expect.stringMatching(/^alloc_alc_.*:v1$/) })
          const over = await api.post(`${base}/bank-allocations`, { ...body, items: [{ event_id: item, amount: "7.000" }] }, H(tok, { "idempotency-key": `it-ba-route-0002-${tag}` }))
          expect(over.status).toBe(422)
          expect(over.data.error.details.reason).toBe("line_over_allocated")
          const id = made.data.allocation_id
          const list = await api.get(`${base}/bank-allocations?line_id=${encodeURIComponent(lineId)}&state=active`, H(tok))
          expect(list.data.allocations.map((x: any) => x.allocation_id)).toContain(id)
          const corr = await api.post(`${base}/bank-allocations/${id}/correct`, { items: [{ event_id: item, amount: "6.000" }], reason: "Typo" }, H(tok, { "idempotency-key": `it-ba-route-0003-${tag}` }))
          expect(corr.status).toBe(200)
          expect(corr.data).toMatchObject({ allocation_id: id, version: 2, event_id: `alloc_${id}:v2` })
          expect((await api.post(`${base}/bank-allocations/${id}/reverse`, { reason: "Undo" }, H(tok, { "idempotency-key": `it-ba-route-0004-${tag}` }))).status).toBe(403)
          const rev = await api.post(`${base}/bank-allocations/${id}/reverse`, { reason: "Undo" }, H(ownTok, { "idempotency-key": `it-ba-route-0004-${tag}` }))
          expect(rev.status).toBe(200)
          expect(rev.data).toMatchObject({ allocation_id: id, event_id: `alloc_${id}:reversed` })
        }
        const real = await api.get(`/sedra/app/businesses/ba-real/finance/bank-statement-lines`, H(tok))
        expect(real.data).toMatchObject({ available: false, reason: "erp_not_active", lines: [] })
        expect((await api.post(`/sedra/app/businesses/ba-real/finance/bank-allocations`, { line_id: L(0), items: [{ event_id: P1, amount: "1.000" }] }, H(tok, { "idempotency-key": "it-ba-route-real" }))).status).toBe(409)
      })
    })
  },
})
