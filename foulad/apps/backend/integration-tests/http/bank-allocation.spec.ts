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
import { BANK_ALLOCATION_ENV } from "../../src/lib/foulad/erp/bank-allocation-state"

jest.setTimeout(240 * 1000)

/**
 * Bank statement allocation (contracts issue 39, final v1; Guardian decision 2026-12-22) on real Postgres with a fake ERP gateway (a stub sender; no ERP is ever
 * contacted): the lesser-of amount rule (amount_not_expressible before anything is enqueued), over-allocation and direction refusals with machine codes,
 * failed and held allocations visible, mutual exclusion with bank.cleared, dependsOn for pending releases, the default-OFF flag, reverse and re-allocate, one-step correction, concurrent requests, permissions, AI proposals that run as the approver, tenant isolation, nothing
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
        process.env[BANK_ALLOCATION_ENV] = "1"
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


      afterAll(() => { delete process.env[BANK_ALLOCATION_ENV] })
      const reasonOf = async (input: any, o: any = {}) => ((await allocate(input, o)) as any).error?.details?.reason
      const setRow = async (eventId: string, patch: any) => { const [r] = await rows({ event_id: eventId }); await erp().updateErpOutboxEvents({ id: r.id, ...patch }) }
      const strip = (eventId: string, type: string, reason = "closed_period") => ({ status: "skipped", last_error_reason: reason, payload: { event_id: eventId, type, source_id: eventId.split(":")[0].replace("alloc_", ""), skipped: reason } })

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
        await expect(recordAllocation({ container: c(), actor: manager(), tenantId: t.A.tenant.id, requestId: "req_ba_off", idempotencyKey: "it-ba-off-0001" }, "allocate", { line_id: L(0), items: [{ event_id: P1, amount: "60.000" }] }, off))
          .rejects.toMatchObject({ details: { reason: "erp_not_active", why: "disabled" } })
        expect(await allocRows()).toHaveLength(0)
      })

      it("B4: SEDRA_ERP_BANK_ALLOCATION unset (the default) refuses the three writes, previews and reads, and enqueues nothing", async () => {
        delete process.env[BANK_ALLOCATION_ENV]
        const body = { line_id: L(0), items: [{ event_id: P1, amount: "60.000" }] }
        for (const dry_run of [false, true]) expect(((await allocate(body, { dry_run })) as any).error).toMatchObject({ code: "conflict", details: { reason: "bank_allocation_disabled" } })
        expect(((await A(manager(), "finance.bank.allocation.correct", { allocation_id: "alc_000000000000000000000000", reason: "x", items: body.items })) as any).error.details.reason).toBe("bank_allocation_disabled")
        expect(((await A(owner(), "finance.bank.allocation.reverse", { allocation_id: "alc_000000000000000000000000", reason: "x" })) as any).error.details.reason).toBe("bank_allocation_disabled")
        expect(((await A(manager(), "finance.bank.statement_lines", {})) as any).data).toMatchObject({ available: false, reason: "bank_allocation_disabled", lines: [] })
        expect(((await A(manager(), "finance.bank.allocations", {})) as any).data).toMatchObject({ available: false, reason: "bank_allocation_disabled", allocations: [] })
        const route = await api.get(`/sedra/app/businesses/ba-a/finance/bank-statement-lines`, { headers: { authorization: `Bearer ${(await issueSession(c(), (await createUsersWorkflow(c()).run({ input: { users: [{ email: "ba-off@example.test" }] } as any })).result[0].id, "email")).access_token}` }, validateStatus: () => true })
        expect([200, 403, 404]).toContain(route.status)
        expect(await allocRows()).toHaveLength(0)
      })

      it("lists statement lines with state, allocated and remaining; allocates a line in full", async () => {
        const before = await lines()
        expect(before).toMatchObject({ available: true, beta: true })
        expect(before.lines).toHaveLength(3)
        expect(await lineOf(0)).toMatchObject({ line_id: L(0), bank_account_code: "BBK1", statement_event_id: stmt, index: 0, direction: "deposit", amount: "100.000", currency: "BHD", allocated: "0.000", remaining: "100.000", state: "open", allocation_ids: [], needs_attention: 0 })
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

        // The same request under another key is refused (the item is on this line already), never a second row.
        const again: any = await allocate({ line_id: L(1), items: [{ event_id: W1, amount: "50" }], note: "Cheque 1" })
        expect(again.error.details.reason).toBe("duplicate_allocation")
        expect(await allocRows()).toHaveLength(1)
      })

      it("is idempotent on the key and refuses a changed request under the same key", async () => {
        const key = "it-ba-idem-0001"
        const first: any = await allocate({ line_id: L(0), items: [{ event_id: P1, amount: "60.000" }] }, { key })
        const replay: any = await allocate({ line_id: L(0), items: [{ event_id: P1, amount: "60.000" }] }, { key })
        expect(replay.status).toBe("replayed")
        expect(replay.data.event_id).toBe(first.data.event_id)
        const changed: any = await allocate({ line_id: L(0), items: [{ event_id: P2, amount: "60.000" }] }, { key })
        expect(changed.error.code).toBe("idempotency_conflict")
        expect(await allocRows()).toHaveLength(1)
        // The same items and amounts on the same line under a NEW key is a duplicate allocation.
        const dup: any = await allocate({ line_id: L(0), items: [{ event_id: P1, amount: "60.000" }] })
        expect(dup.error).toMatchObject({ code: "unprocessable", details: { reason: "duplicate_allocation" } })
      })

      it("amount rule: exactly the lesser of the line's and the item's remaining; anything else is refused before it is enqueued", async () => {
        // Line 0 is 100 and P1 is 60: a free sub-lesser partial is amount_not_expressible, with the amount to send.
        const free: any = await allocate({ line_id: L(0), items: [{ event_id: P1, amount: "10.000" }] })
        expect(free.error).toMatchObject({ code: "unprocessable", details: { reason: "amount_not_expressible", expected: "60.000", line_remaining: "100.000", item_remaining: "60.000", items: [P1] } })
        expect((await allocate({ line_id: L(0), items: [{ event_id: P1, amount: "10.000" }] }, { dry_run: true }) as any).error.details.reason).toBe("amount_not_expressible")
        expect(await allocRows()).toHaveLength(0)
        // Above the lesser: the specific over-allocation codes.
        expect(await reasonOf({ line_id: L(0), items: [{ event_id: P1, amount: "60.001" }] })).toBe("item_over_allocated")
        expect(await reasonOf({ line_id: L(2), items: [{ event_id: P1, amount: "11.000" }] })).toBe("line_over_allocated")
        expect(await reasonOf({ line_id: L(2), items: [{ event_id: P1, amount: "5.000" }] })).toBe("amount_not_expressible")
        // The room falls item by item within one event: 60 of P1, then 40 (not 60) of P2.
        expect(await reasonOf({ line_id: L(0), items: [{ event_id: P1, amount: "60.000" }, { event_id: P2, amount: "60.000" }] })).toBe("line_over_allocated")
        expect(await reasonOf({ line_id: L(0), items: [{ event_id: P1, amount: "60.000" }, { event_id: P2, amount: "30.000" }] })).toBe("amount_not_expressible")
        expect(await allocRows()).toHaveLength(0)
        const ok: any = await allocate({ line_id: L(0), items: [{ event_id: P1, amount: "60.000" }, { event_id: P2, amount: "40.000" }] })
        expect(ok.ok).toBe(true)
        expect(await lineOf(0)).toMatchObject({ allocated: "100.000", remaining: "0.000", state: "allocated" })
        // P2 has 20 left: line 2 (10) takes exactly 10, and 20 would be above the line.
        expect(await reasonOf({ line_id: L(2), items: [{ event_id: P2, amount: "20.000" }] })).toBe("line_over_allocated")
        expect(await reasonOf({ line_id: L(2), items: [{ event_id: P2, amount: "4.000" }] })).toBe("amount_not_expressible")
        expect(((await allocate({ line_id: L(2), items: [{ event_id: P2, amount: "10.000" }] })) as any).ok).toBe(true)
        expect(await reasonOf({ line_id: L(2), items: [{ event_id: P1, amount: "1.000" }] })).toBe("item_over_allocated") // P1 is used up (ERP judges the item first)
        // A voucher already on this line under another allocation is not added again.
        expect(await reasonOf({ line_id: L(0), items: [{ event_id: P2, amount: "10.000" }] })).toBe("duplicate_allocation")
        // The AI-visible read carries each item's remaining so a client derives the amount.
        const clearable: any = ((await A(manager(), "finance.bank.clearable", {})) as any).data
        expect(clearable.items.find((i: any) => i.event_id === P1)).toMatchObject({ amount: "60.000", allocated: "60.000", remaining: "0.000", clearable: false, reason: "allocated" })
        expect(clearable.items.find((i: any) => i.event_id === P2)).toMatchObject({ allocated: "50.000", remaining: "10.000" })
        expect(clearable.items.find((i: any) => i.event_id === W1)).toMatchObject({ allocated: "0.000", remaining: "50.000", clearable: true, reason: null })
      })

      it("direction, unknown ids and malformed amounts are refused with machine codes; pagination and filters", async () => {
        expect(await reasonOf({ line_id: L(1), items: [{ event_id: P2, amount: "5.000" }] })).toBe("direction_mismatch")
        expect(await reasonOf({ line_id: L(2), items: [{ event_id: W1, amount: "5.000" }] })).toBe("direction_mismatch")
        expect(await reasonOf({ line_id: `${stmt}#9`, items: [{ event_id: P2, amount: "5.000" }] })).toBe("unknown_line")
        expect(await reasonOf({ line_id: "stmt_unknown_statement_id:imported#0", items: [{ event_id: P2, amount: "5.000" }] })).toBe("unknown_line")
        expect(await reasonOf({ line_id: L(2), items: [{ event_id: "pay_does_not_exist:captured", amount: "5.000" }] })).toBe("unknown_item")
        expect(await reasonOf({ line_id: L(2), items: [{ event_id: stmt, amount: "5.000" }] })).toBe("unknown_item")
        expect(await reasonOf({ line_id: L(2), items: [{ event_id: P2, amount: "1.2345" }] })).toBe("too_many_decimals")
        expect(await reasonOf({ line_id: L(2), items: [{ event_id: P2, amount: "0" }] })).toBe("invalid_amount")
        expect(await allocRows()).toHaveLength(0)
        expect(((await allocate({ line_id: L(0), items: [{ event_id: P1, amount: "60.000" }, { event_id: P2, amount: "40.000" }] })) as any).ok).toBe(true)
        expect(((await allocate({ line_id: L(2), items: [{ event_id: P2, amount: "10.000" }] })) as any).ok).toBe(true)
        expect(((await lines({ state: "allocated" })) as any).lines.map((l: any) => l.line_id).sort()).toEqual([L(0), L(2)].sort())
        expect((await lines({ state: "open" })).lines.map((l: any) => l.line_id)).toEqual([L(1)])
        const p1 = await lines({ limit: 2 })
        expect(p1.lines).toHaveLength(2)
        expect((await lines({ limit: 2, cursor: p1.next_cursor })).lines).toHaveLength(1)
      })

      it("B2: allocation and bank.cleared exclude each other, both ways, under one lock", async () => {
        // Cleared first: the item cannot be allocated.
        expect(((await A(manager(), "finance.bank.clear", { date: "2026-12-12", items: [P1] })) as any).ok).toBe(true)
        expect((await allocate({ line_id: L(0), items: [{ event_id: P1, amount: "60.000" }] }) as any).error).toMatchObject({ code: "conflict", details: { reason: "already_cleared" } })
        // Allocated first: the item cannot be cleared (preview and write), and it shows as not clearable.
        const a: any = await allocate({ line_id: L(0), items: [{ event_id: P2, amount: "60.000" }] })
        expect(a.ok).toBe(true)
        const clear: any = await A(manager(), "finance.bank.clear", { date: "2026-12-13", items: [P2] })
        expect(clear.error).toMatchObject({ code: "conflict", details: { reason: "already_allocated", items: [P2] } })
        expect(((await A(manager(), "finance.bank.clear", { date: "2026-12-13", items: [P2] }, { dry_run: true })) as any).error.details.reason).toBe("already_allocated")
        expect((await rows({ tenant_id: t.A.tenant.id, type: "bank.cleared" })).filter((r: any) => r.payload.items.includes(P2))).toHaveLength(0)
        // After the reversal is recorded the item is free again for a clearance.
        expect(((await A(owner(), "finance.bank.allocation.reverse", { allocation_id: a.data.allocation_id, reason: "Clear it instead" })) as any).ok).toBe(true)
        expect(((await A(manager(), "finance.bank.clear", { date: "2026-12-13", items: [P2] })) as any).ok).toBe(true)
        // Concurrent: one clearance and one allocation of the same item, exactly one wins.
        const race: any[] = await Promise.all([
          A(manager(), "finance.bank.clear", { date: "2026-12-14", items: [W1] }, { key: "it-ba-b2-race-0001" }),
          allocate({ line_id: L(1), items: [{ event_id: W1, amount: "50.000" }] }, { key: "it-ba-b2-race-0002" }),
        ])
        expect(race.filter((r) => r.ok)).toHaveLength(1)
      })

      it("reverse then re-allocate; reversing twice is a duplicate; a reversed allocation cannot be corrected", async () => {
        const a: any = await allocate({ line_id: L(0), items: [{ event_id: P1, amount: "60.000" }, { event_id: P2, amount: "40.000" }] })
        const id = a.data.allocation_id
        expect(await reasonOf({ line_id: L(0), items: [{ event_id: P2, amount: "20.000" }] })).toBe("duplicate_allocation")
        // A manager cannot reverse (owner by default); the owner can.
        expect(((await A(manager(), "finance.bank.allocation.reverse", { allocation_id: id, reason: "Wrong line" })) as any).error.code).toBe("tenant_forbidden")
        const rev: any = await A(owner(), "finance.bank.allocation.reverse", { allocation_id: id, reason: "Wrong line" })
        expect(rev.ok).toBe(true)
        expect(rev.data).toMatchObject({ allocation_id: id, event_id: `alloc_${id}:reversed`, duplicate: false })
        const revRow = (await rows({ event_id: `alloc_${id}:reversed` }))[0]
        expect(revRow).toMatchObject({ type: "bank.allocation_reversed", depends_on: expect.arrayContaining([`alloc_${id}:v1`]) })
        expect(revRow.payload).toMatchObject({ allocation_id: id, reverses: `alloc_${id}:v1`, reason: "Wrong line", authorized_by_role: "owner" })
        expect(await lineOf(0)).toMatchObject({ allocated: "0.000", remaining: "100.000", state: "open", allocation_ids: [] })
        const twice: any = await A(owner(), "finance.bank.allocation.reverse", { allocation_id: id, reason: "Again" })
        expect(twice.data).toMatchObject({ event_id: `alloc_${id}:reversed`, duplicate: true })
        expect((await allocRows()).filter((r: any) => r.type === "bank.allocation_reversed")).toHaveLength(1)
        const corr: any = await A(manager(), "finance.bank.allocation.correct", { allocation_id: id, reason: "x", items: [{ event_id: P1, amount: "60.000" }] })
        expect(corr.error).toMatchObject({ code: "unprocessable", details: { reason: "allocation_reversed" } })
        const again: any = await allocate({ line_id: L(0), items: [{ event_id: P1, amount: "60.000" }, { event_id: P2, amount: "40.000" }] })
        expect(again.ok).toBe(true)
        expect(again.data.allocation_id).not.toBe(id)
        expect(await lineOf(0)).toMatchObject({ allocated: "100.000", state: "allocated" })
        const hist: any = (await A(manager(), "finance.bank.allocations", {})).data
        expect(hist.allocations.map((x: any) => [x.allocation_id, x.state])).toEqual(expect.arrayContaining([[id, "reversed"], [again.data.allocation_id, "active"]]))
        const old = hist.allocations.find((x: any) => x.allocation_id === id)
        expect(old.history.map((h: any) => [h.kind, h.event_id])).toEqual([["allocated", `alloc_${id}:v1`], ["reversed", `alloc_${id}:reversed`]])
        expect(((await A(manager(), "finance.bank.allocations", { state: "reversed" })) as any).data.allocations).toHaveLength(1)
        expect(((await A(manager(), "finance.bank.allocations", { state: "active", line_id: L(0) })) as any).data.allocations).toHaveLength(1)
      })

      it("a correction is ONE atomic event that replaces the whole allocation; stale versions are refused; the amount rule holds with the old version released", async () => {
        const a: any = await allocate({ line_id: L(0), items: [{ event_id: P1, amount: "60.000" }, { event_id: P2, amount: "40.000" }] })
        const id = a.data.allocation_id
        const key = "it-ba-correct-0001"
        // P2 alone: its own previous share is released, so the lesser of 100 and 60 is 60 (not 55, not 40).
        const free: any = await A(manager(), "finance.bank.allocation.correct", { allocation_id: id, reason: "Wrong split", version: 1, items: [{ event_id: P2, amount: "55.000" }] })
        expect(free.error).toMatchObject({ details: { reason: "amount_not_expressible", expected: "60.000" } })
        const c2: any = await A(manager(), "finance.bank.allocation.correct", { allocation_id: id, reason: "Wrong split", version: 1, items: [{ event_id: P2, amount: "60.000" }] }, { key })
        expect(c2.ok).toBe(true)
        expect(c2.data).toMatchObject({ allocation_id: id, event_id: `alloc_${id}:v2`, version: 2, duplicate: false })
        const rowsNow = await allocRows()
        expect(rowsNow.map((r: any) => r.type).sort()).toEqual(["bank.allocated", "bank.allocation_corrected"]) // never a reversal plus a new allocation
        const v2 = rowsNow.find((r: any) => r.type === "bank.allocation_corrected")
        expect(v2.payload).toMatchObject({ allocation_id: id, version: 2, supersedes: `alloc_${id}:v1`, statement_line_id: L(0), reason: "Wrong split", items: [{ event_id: P2, amount: "60.000" }] })
        expect(v2.depends_on).toEqual(expect.arrayContaining([`alloc_${id}:v1`, P2]))
        expect(await lineOf(0)).toMatchObject({ allocated: "60.000", remaining: "40.000", state: "partial", allocation_ids: [id] })
        const replay: any = await A(manager(), "finance.bank.allocation.correct", { allocation_id: id, reason: "Wrong split", version: 1, items: [{ event_id: P2, amount: "60.000" }] }, { key })
        expect(replay.data.event_id).toBe(`alloc_${id}:v2`)
        expect(await allocRows()).toHaveLength(2)
        const stale: any = await A(manager(), "finance.bank.allocation.correct", { allocation_id: id, reason: "late", version: 1, items: [{ event_id: P1, amount: "60.000" }] })
        expect(stale.error).toMatchObject({ code: "unprocessable", details: { reason: "allocation_not_latest" } })
        expect(((await A(owner(), "finance.bank.allocation.reverse", { allocation_id: id, reason: "late", version: 1 })) as any).error.details.reason).toBe("allocation_not_latest")
        const c3: any = await A(manager(), "finance.bank.allocation.correct", { allocation_id: id, reason: "More", version: 2, items: [{ event_id: P1, amount: "60.000" }, { event_id: P2, amount: "40.000" }] })
        expect(c3.data).toMatchObject({ event_id: `alloc_${id}:v3`, version: 3 })
        expect((await rows({ event_id: `alloc_${id}:v3` }))[0].payload.supersedes).toBe(`alloc_${id}:v2`)
        const over: any = await A(manager(), "finance.bank.allocation.correct", { allocation_id: id, reason: "Too much", items: [{ event_id: P1, amount: "61.000" }] })
        expect(over.error.details.reason).toBe("item_over_allocated")
        expect(((await A(manager(), "finance.bank.allocation.correct", { allocation_id: "alc_000000000000000000000000", reason: "x", items: [{ event_id: P1, amount: "60.000" }] })) as any).error.code).toBe("not_found")
        const hist: any = ((await A(manager(), "finance.bank.allocations", { line_id: L(0) })) as any).data.allocations[0]
        expect(hist).toMatchObject({ allocation_id: id, version: 3, state: "active", erp_state: "pending", attention: null, created_by: manager().id })
        expect(hist.history.map((h: any) => [h.version, h.kind, h.erp_state])).toEqual([[1, "allocated", "pending"], [2, "corrected", "pending"], [3, "corrected", "pending"]])
      })

      it("B3: capacity freed by a pending reversal or correction is only reused behind it (dependsOn)", async () => {
        const a: any = await allocate({ line_id: L(0), items: [{ event_id: P1, amount: "60.000" }, { event_id: P2, amount: "40.000" }] })
        const id = a.data.allocation_id
        expect(((await A(owner(), "finance.bank.allocation.reverse", { allocation_id: id, reason: "Free it" })) as any).ok).toBe(true)
        // P2's capacity is free in Core's books, but ERP has not applied the reversal: the new allocation waits for it.
        const b: any = await allocate({ line_id: L(2), items: [{ event_id: P2, amount: "10.000" }] })
        expect(b.ok).toBe(true)
        const [bRow] = await rows({ event_id: b.data.event_id })
        expect(bRow.depends_on).toEqual(expect.arrayContaining([`alloc_${id}:reversed`, `alloc_${id}:v1`, stmt]))
        expect(new Set(bRow.depends_on).size).toBe(bRow.depends_on.length)
        // Once ERP has applied the earlier rows, a later allocation waits for nothing it already has.
        for (const ev of [`alloc_${id}:v1`, `alloc_${id}:reversed`, b.data.event_id]) await setRow(ev, { status: "applied" })
        const c2: any = await allocate({ line_id: L(0), items: [{ event_id: P1, amount: "60.000" }] })
        const [cRow] = await rows({ event_id: c2.data.event_id })
        expect(cRow.depends_on).not.toContain(`alloc_${id}:reversed`)
        // A correction behind a pending correction waits for it too.
        const cid = c2.data.allocation_id
        const k: any = await A(manager(), "finance.bank.allocation.correct", { allocation_id: cid, reason: "Add P2", items: [{ event_id: P1, amount: "60.000" }, { event_id: P2, amount: "40.000" }] })
        expect(k.ok).toBe(true)
        expect((await rows({ event_id: k.data.event_id }))[0].depends_on).toContain(`alloc_${cid}:v1`)
      })

      it("B1: a failed allocation is visible with erp_state and code, and keeps its event id; a correction on it is refused", async () => {
        const a: any = await allocate({ line_id: L(0), items: [{ event_id: P1, amount: "60.000" }] }, { key: "it-ba-fail-0001" })
        const id = a.data.allocation_id
        await setRow(`alloc_${id}:v1`, { status: "failed_permanent", last_error_reason: "http_422:rejected:line_over_allocated" })
        const list: any = ((await A(manager(), "finance.bank.allocations", {})) as any).data
        expect(list.allocations).toHaveLength(1)
        expect(list.allocations[0]).toMatchObject({ allocation_id: id, state: "failed", erp_state: "failed", code: "line_over_allocated", attention: "failed", items: [{ event_id: P1, amount: "60.000" }] })
        expect(list.allocations[0].history[0]).toMatchObject({ kind: "allocated", erp_state: "failed", code: "line_over_allocated" })
        expect(((await A(manager(), "finance.bank.allocations", { state: "failed" })) as any).data.allocations).toHaveLength(1)
        expect(await lineOf(0)).toMatchObject({ allocated: "0.000", needs_attention: 1 })
        const corr: any = await A(manager(), "finance.bank.allocation.correct", { allocation_id: id, reason: "x", items: [{ event_id: P1, amount: "60.000" }] })
        expect(corr.error).toMatchObject({ code: "conflict", details: { reason: "allocation_version_failed" } })
        // The same request again reports the failure with ERP's code instead of a misleading contract violation.
        await expect(recordAllocation({ container: c(), actor: manager(), tenantId: t.A.tenant.id, requestId: "req_ba_fail", idempotencyKey: "it-ba-fail-0001" }, "allocate", { line_id: L(0), items: [{ event_id: P1, amount: "60.000" }] }))
          .rejects.toMatchObject({ code: "conflict", details: { reason: "allocation_failed", code: "line_over_allocated" } })
        // A fresh allocation is possible (ERP applied nothing) and the failed one stays listed.
        expect(((await allocate({ line_id: L(0), items: [{ event_id: P1, amount: "60.000" }] })) as any).ok).toBe(true)
        expect(((await A(manager(), "finance.bank.allocations", {})) as any).data.allocations).toHaveLength(2)
      })

      it("B1: a held allocation (closed period, payload stripped) is listed, keeps its capacity, and is never silently dropped or reused", async () => {
        // Held v1: listed as held with period_closed; the line cannot be allocated again behind it.
        const a: any = await allocate({ line_id: L(0), items: [{ event_id: P1, amount: "60.000" }] }, { key: "it-ba-held-0001" })
        const id = a.data.allocation_id
        await setRow(`alloc_${id}:v1`, strip(`alloc_${id}:v1`, "bank.allocated"))
        const h1: any = ((await A(manager(), "finance.bank.allocations", {})) as any).data.allocations[0]
        expect(h1).toMatchObject({ allocation_id: id, state: "held", erp_state: "held", code: "period_closed", attention: "held" })
        expect(await reasonOf({ line_id: L(0), items: [{ event_id: P2, amount: "60.000" }] })).toBe("allocation_held")
        expect(((await A(manager(), "finance.bank.allocation.correct", { allocation_id: id, reason: "x", items: [{ event_id: P1, amount: "60.000" }] })) as any).error.details.reason).toBe("allocation_held")
        await expect(recordAllocation({ container: c(), actor: manager(), tenantId: t.A.tenant.id, requestId: "req_ba_held", idempotencyKey: "it-ba-held-0001" }, "allocate", { line_id: L(0), items: [{ event_id: P1, amount: "60.000" }] }))
          .rejects.toMatchObject({ details: { reason: "allocation_held" } })
        // Another line is not blocked by it.
        expect(((await allocate({ line_id: L(2), items: [{ event_id: P2, amount: "10.000" }] })) as any).ok).toBe(true)
      })

      it("B1: a held v2 reuses no event id (the retry is refused, not dropped) and a held reversal leaves the allocation in force", async () => {
        const a: any = await allocate({ line_id: L(0), items: [{ event_id: P1, amount: "60.000" }] })
        const id = a.data.allocation_id
        await setRow(`alloc_${id}:v1`, { status: "applied" })
        const c2: any = await A(manager(), "finance.bank.allocation.correct", { allocation_id: id, reason: "Add P2", items: [{ event_id: P1, amount: "60.000" }, { event_id: P2, amount: "40.000" }] })
        expect(c2.ok).toBe(true)
        await setRow(`alloc_${id}:v2`, strip(`alloc_${id}:v2`, "bank.allocation_corrected"))
        const list: any = ((await A(manager(), "finance.bank.allocations", {})) as any).data.allocations[0]
        expect(list).toMatchObject({ version: 1, state: "active", attention: "held", erp_state: "held", code: "period_closed" })
        expect(list.history.map((h: any) => [h.version, h.erp_state])).toEqual([[1, "applied"], [2, "held"]])
        expect(await lineOf(0)).toMatchObject({ allocated: "60.000", needs_attention: 1 }) // v1 still holds the line; the held v2 is not applied
        const retry: any = await A(manager(), "finance.bank.allocation.correct", { allocation_id: id, reason: "Retry", items: [{ event_id: P1, amount: "60.000" }, { event_id: P2, amount: "40.000" }] })
        expect(retry.error).toMatchObject({ details: { reason: "allocation_held", allocation_id: id } })
        expect(((await A(owner(), "finance.bank.allocation.reverse", { allocation_id: id, reason: "x" })) as any).error.details.reason).toBe("allocation_held")
        expect((await rows({ event_id: `alloc_${id}:v3` })).length).toBe(0)
        // Held reversal: the allocation stays in force and its capacity is not freed.
        const b: any = await allocate({ line_id: L(2), items: [{ event_id: P2, amount: "10.000" }] })
        await setRow(b.data.event_id, { status: "applied" })
        expect(((await A(owner(), "finance.bank.allocation.reverse", { allocation_id: b.data.allocation_id, reason: "Undo" })) as any).ok).toBe(true)
        await setRow(`alloc_${b.data.allocation_id}:reversed`, strip(`alloc_${b.data.allocation_id}:reversed`, "bank.allocation_reversed"))
        expect(await lineOf(2)).toMatchObject({ allocated: "10.000", state: "allocated", needs_attention: 1 })
        const back: any = ((await A(manager(), "finance.bank.allocations", { line_id: L(2) })) as any).data.allocations[0]
        expect(back).toMatchObject({ state: "active", attention: "held", erp_state: "held" })
      })

      it("an allocation dated inside a filed VAT period is refused with period_closed and stores nothing", async () => {
        expect(((await A(owner(), "finance.vat.close_period", { period_start: "2026-12-01", period_end: "2026-12-15", return_reference: "VAT-IT-1" })) as any).ok).toBe(true)
        const refused: any = await allocate({ line_id: L(0), items: [{ event_id: P1, amount: "60.000" }], date: "2026-12-12" })
        expect(refused.error).toMatchObject({ code: "unprocessable", details: { reason: "period_closed", period_start: "2026-12-01", period_end: "2026-12-15" } })
        expect(await allocRows()).toHaveLength(0)
        expect(await reasonOf({ line_id: L(0), items: [{ event_id: P1, amount: "60.000" }], date: "2026-12-12" })).toBe("period_closed")
        expect(await lineOf(0)).toMatchObject({ allocated: "0.000", needs_attention: 0 })
        expect(((await allocate({ line_id: L(0), items: [{ event_id: P1, amount: "60.000" }], date: "2026-12-20" })) as any).ok).toBe(true)
      })

      it("concurrent over-allocation: exactly one request wins", async () => {
        const race: any[] = await Promise.all([1, 2, 3, 4].map((i) => allocate({ line_id: L(2), items: [{ event_id: i % 2 ? P1 : P2, amount: "10.000" }] }, { key: `it-ba-race-000${i}` }, who(`user_it_ba_racer_${seq}_${i}`, t.A.tenant.id, "manager"))))
        expect(race.filter((r) => r.ok)).toHaveLength(1)
        for (const r of race.filter((x) => !x.ok)) expect(["line_over_allocated", "duplicate_allocation"]).toContain(r.error.details.reason) // the same voucher twice on the line is a duplicate
        expect(await allocRows()).toHaveLength(1)
        // An item shared by two lines: each amount is fixed by the rule (60 on line 0, 10 on line 2); whichever commits second is refused.
        const race2: any[] = await Promise.all([[L(0), "60.000"], [L(1 + 1), "10.000"]].map(([l, amount], i) => allocate({ line_id: l, items: [{ event_id: P1, amount }] }, { key: `it-ba-race-100${i}` }, who(`user_it_ba_racer2_${seq}_${i}`, t.A.tenant.id, "manager"))))
        expect(race2.filter((r) => r.ok).length).toBeLessThanOrEqual(1)
      })

      it("permissions: viewer and operator are refused, a manager is allowed; reads need manager; act as business is refused", async () => {
        const input = { line_id: L(2), items: [{ event_id: P2, amount: "10.000" }] }
        expect(((await allocate(input, {}, viewer())) as any).error).toMatchObject({ code: "forbidden", details: { reason: "missing_permission" } })
        const op: any = await allocate(input, {}, operator())
        expect(op.error).toMatchObject({ code: "forbidden", details: { reason: "missing_permission", permission: "banking.reconcile" } })
        expect(await allocRows()).toHaveLength(0)
        expect(((await allocate(input, {}, manager())) as any).ok).toBe(true)
        expect(((await A(operator(), "finance.bank.statement_lines", {})) as any).error.code).toBe("tenant_forbidden")
        expect(((await A(viewer(), "finance.bank.allocations", {})) as any).error.code).toBe("tenant_forbidden")
        const acting: any = { ...manager(), actingAs: { tenantId: t.A.tenant.id } }
        expect(((await allocate({ line_id: L(0), items: [{ event_id: P1, amount: "60.000" }] }, {}, acting)) as any).error.details.reason).toBe("act_as_financial_write")
      })

      it("an AI assistant only proposes (N1: it binds the version and a fixed date); nothing is enqueued until a person approves, and it runs as the approver", async () => {
        const ai = (cap: string, body: any) => api.post(`/foulad/agent/invoke/${cap}`, body, { headers: { authorization: `Bearer ${aiToken}` }, validateStatus: () => true })
        const date = "2026-12-12"
        // A proposal without a fixed date is refused up front.
        const nodate = await ai("finance.bank.allocate", { tenant: "ba-a", idempotency_key: "it-ba-ai-0000", input: { line_id: L(0), items: [{ event_id: P1, amount: "60.000" }] } })
        expect(nodate.status).toBe(400)
        expect(JSON.stringify(nodate.data)).toContain("date")
        const p = await ai("finance.bank.allocate", { tenant: "ba-a", idempotency_key: "it-ba-ai-0001", input: { line_id: L(0), date, items: [{ event_id: P1, amount: "60.000" }] } })
        expect(p.status).toBe(202)
        expect(p.data.status).toBe("pending_approval")
        expect(await allocRows()).toHaveLength(0)
        // A proposal is validated like a direct call, including the amount rule.
        const bad = await ai("finance.bank.allocate", { tenant: "ba-a", idempotency_key: "it-ba-ai-0002", input: { line_id: L(0), date, items: [{ event_id: P1, amount: "160.000" }] } })
        expect(bad.status).toBe(422)
        const free = await ai("finance.bank.allocate", { tenant: "ba-a", idempotency_key: "it-ba-ai-0005", input: { line_id: L(0), date, items: [{ event_id: P1, amount: "30.000" }] } })
        expect(free.status).toBe(422)
        expect(free.data.error.details.reason).toBe("amount_not_expressible")
        const decided: any = await decideApproval(c(), owner(), p.data.approval_id, "approve")
        expect(decided.status).toBe("executed")
        const [row] = await allocRows()
        expect(row).toMatchObject({ type: "bank.allocated", actor_type: "user", actor_id: owner().id })
        expect(row.payload).toMatchObject({ authorized_by_role: "owner", date })
        const id = row.payload.allocation_id
        // A correction proposal must name the version it saw.
        const nover = await ai("finance.bank.allocation.correct", { tenant: "ba-a", idempotency_key: "it-ba-ai-0006", input: { allocation_id: id, reason: "Other item", date, items: [{ event_id: P2, amount: "60.000" }] } })
        expect(nover.status).toBe(400)
        const pc = await ai("finance.bank.allocation.correct", { tenant: "ba-a", idempotency_key: "it-ba-ai-0003", input: { allocation_id: id, reason: "Other item", version: 1, date, items: [{ event_id: P2, amount: "60.000" }] } })
        const pr: any = await ai("finance.bank.allocation.reverse", { tenant: "ba-a", idempotency_key: "it-ba-ai-0004", input: { allocation_id: id, reason: "Undo", version: 1, date } })
        expect([pc.data.status, pr.status]).toEqual(["pending_approval", 403]) // reversal is owner-level: a manager-level connection cannot even propose it
        expect(await allocRows()).toHaveLength(1)
        // The proposal was made against version 1; if the allocation moves on before approval, the approval is refused (not applied blindly).
        const moved: any = await A(manager(), "finance.bank.allocation.correct", { allocation_id: id, reason: "Person got there first", version: 1, items: [{ event_id: P1, amount: "60.000" }, { event_id: P2, amount: "40.000" }] })
        expect(moved.ok).toBe(true)
        const late: any = await decideApproval(c(), owner(), pc.data.approval_id, "approve")
        expect(JSON.stringify(late)).toContain("allocation_not_latest")
        expect(await allocRows()).toHaveLength(2)
        expect((await ai("finance.bank.statement_lines", { tenant: "ba-a", input: {} })).status).toBe(200)
        expect((await ai("finance.bank.allocations", { tenant: "ba-a", input: {} })).status).toBe(200)
      })

      it("tenant isolation: another business sees none of it and cannot allocate against it", async () => {
        expect(((await allocate({ line_id: L(2), items: [{ event_id: P2, amount: "10.000" }] })) as any).ok).toBe(true)
        const asB = (cap: string, input: any) => run(ownerB(), cap, input, { tenant: "ba-b" })
        expect(((await asB("finance.bank.statement_lines", {})) as any).data.lines).toEqual([])
        expect(((await asB("finance.bank.allocations", {})) as any).data.allocations).toEqual([])
        expect(((await asB("finance.bank.allocate", { line_id: L(2), items: [{ event_id: P2, amount: "1.000" }] })) as any).error.details.reason).toBe("unknown_line")
        await run(ownerB(), "finance.bank_accounts.upsert", { code: "BBK1", account_name: "Main", bank_name: "BBK" }, { tenant: "ba-b" })
        const stB: any = await run(ownerB(), "finance.bank_statements.import", { bank_account_code: "BBK1", lines: [{ date: "2026-12-12", deposit: "10.000" }] }, { tenant: "ba-b" })
        const lineB = `${stB.data.event_id}#0`
        expect(((await asB("finance.bank.allocate", { line_id: lineB, items: [{ event_id: P2, amount: "1.000" }] })) as any).error.details.reason).toBe("unknown_item")
        const aId = (await allocRows())[0].payload.allocation_id
        expect(((await asB("finance.bank.allocation.reverse", { allocation_id: aId, reason: "x" })) as any).error.code).toBe("not_found")
        // A's items never count in B's capacity and B's clearable read does not show A's allocation.
        expect(((await asB("finance.bank.clearable", {})) as any).data.items).toEqual([])
        expect(await allocRows(t.B.tenant.id)).toHaveLength(0)
        expect(await allocRows()).toHaveLength(1)
      })

      it("delivery sends the stored payload unchanged; ERP's machine code is kept and shown with erp_state failed", async () => {
        const a: any = await allocate({ line_id: L(0), items: [{ event_id: P1, amount: "60.000" }] })
        const id = a.data.allocation_id
        await ensureErpBusiness(c(), t.A.tenant.id)
        await setErpProvisioningState(c(), t.A.tenant.id, "ready")
        const sent: any[] = []
        const send: Sender = async (_cfg, _b, req) => {
          sent.push(req.event)
          return String(req.event.type) === "bank.allocated" ? { kind: "permanent", reason: "http_422:rejected", status: 422, code: "bank_alloc_amount_mismatch" } : { kind: "applied", document: `ACC-${sent.length}`, status: 200, duplicate: false }
        }
        for (let i = 0; i < 12; i++) await deliverDue(c(), { env: process.env, config: CFG, send })
        const stored = (await rows({ event_id: `alloc_${id}:v1` }))[0]
        expect(sent.find((e) => e.type === "bank.allocated")).toEqual(stored.payload)
        expect(stored.status).toBe("failed_permanent")
        expect(stored.last_error_reason).toContain("bank_alloc_amount_mismatch")
        expect(await lineOf(0)).toMatchObject({ allocated: "0.000", state: "open", allocation_ids: [], needs_attention: 1 })
        const listed: any = ((await A(manager(), "finance.bank.allocations", {})) as any).data.allocations
        expect(listed).toHaveLength(1)
        expect(listed[0]).toMatchObject({ allocation_id: id, state: "failed", erp_state: "failed", code: "bank_alloc_amount_mismatch", attention: "failed" })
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
          const item = tag === 10 ? P1 : P2, other = tag === 10 ? P2 : P1
          const body = { line_id: lineId, items: [{ event_id: item, amount: "10.000" }] }
          expect((await api.post(`${base}/bank-allocations`, body, H(tok))).status).toBe(400) // no Idempotency-Key
          expect((await api.post(`${base}/bank-allocations`, body, H(opTok, { "idempotency-key": `it-ba-route-op-${tag}` }))).status).toBe(403)
          const made = await api.post(`${base}/bank-allocations`, body, H(tok, { "idempotency-key": `it-ba-route-0001-${tag}` }))
          expect(made.status).toBe(200)
          expect(made.data).toMatchObject({ allocation_id: expect.stringMatching(/^alc_/), event_id: expect.stringMatching(/^alloc_alc_.*:v1$/) })
          const over = await api.post(`${base}/bank-allocations`, { ...body, items: [{ event_id: other, amount: "10.000" }] }, H(tok, { "idempotency-key": `it-ba-route-0002-${tag}` }))
          expect(over.status).toBe(422)
          expect(over.data.error.details.reason).toBe("line_over_allocated")
          const free = await api.post(`${base}/bank-allocations`, { ...body, items: [{ event_id: other, amount: "3.000" }] }, H(tok, { "idempotency-key": `it-ba-route-0005-${tag}` }))
          expect(free.status).toBe(422)
          const id = made.data.allocation_id
          const list = await api.get(`${base}/bank-allocations?line_id=${encodeURIComponent(lineId)}&state=active`, H(tok))
          expect(list.data.allocations.map((x: any) => x.allocation_id)).toContain(id)
          const corr = await api.post(`${base}/bank-allocations/${id}/correct`, { items: [{ event_id: other, amount: "10.000" }], reason: "Typo" }, H(tok, { "idempotency-key": `it-ba-route-0003-${tag}` }))
          expect(corr.status).toBe(200)
          expect(corr.data).toMatchObject({ allocation_id: id, version: 2, event_id: `alloc_${id}:v2` })
          expect((await api.post(`${base}/bank-allocations/${id}/reverse`, { reason: "Undo" }, H(tok, { "idempotency-key": `it-ba-route-0004-${tag}` }))).status).toBe(403)
          const rev = await api.post(`${base}/bank-allocations/${id}/reverse`, { reason: "Undo" }, H(ownTok, { "idempotency-key": `it-ba-route-0004-${tag}` }))
          expect(rev.status).toBe(200)
          expect(rev.data).toMatchObject({ allocation_id: id, event_id: `alloc_${id}:reversed` })
          // The reversed item is free again for the next root: wait for ERP, as the allocation of the next root depends on the reversal.
          for (const ev of [`alloc_${id}:v1`, `alloc_${id}:v2`, `alloc_${id}:reversed`]) await setRow(ev, { status: "applied" })
        }
        const real = await api.get(`/sedra/app/businesses/ba-real/finance/bank-statement-lines`, H(tok))
        expect(real.data).toMatchObject({ available: false, reason: "erp_not_active", lines: [] })
        expect((await api.post(`/sedra/app/businesses/ba-real/finance/bank-allocations`, { line_id: L(0), items: [{ event_id: P1, amount: "1.000" }] }, H(tok, { "idempotency-key": "it-ba-route-real" }))).status).toBe(409)
      })
    })
  },
})
