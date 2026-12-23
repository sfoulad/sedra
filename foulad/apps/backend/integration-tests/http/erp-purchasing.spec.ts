import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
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
import { purchasingStatus, recordPurchasing } from "../../src/lib/foulad/erp/purchasing"

jest.setTimeout(240 * 1000)

/**
 * Purchasing and bank clearing writes through the ERP outbox, on real Postgres with a fake gateway (a stub sender and a fake
 * fetch; no ERP is ever contacted): 409 erp_not_active without a binding, 422 for input ERP would refuse, idempotency, bill
 * ownership, AI proposals that run as the approver, permissions, status (pending, applied, failed with a reason) and routes.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("ERP purchasing and bank clearing", () => {
      const CFG = { url: "http://erp-gateway.invalid", keyId: "core-test", secret: "not-a-real-secret", timeoutMs: 2000 }
      const t: Record<string, any> = {}
      let aiToken: string
      let n = 0
      const c = () => getContainer()
      const erp = () => c().resolve(ERP_MODULE) as any
      const rows = async (filter: any = {}) => erp().listErpOutboxEvents(filter, { take: 200 })
      const who = (id: string, tenant: string, role: any) => ({ type: "user" as const, id, scopes: "*" as const, platformAdmin: false, memberships: { [tenant]: role } })
      let seq = 0 // a fresh owner id per test: the per-actor write rate limit (30 a minute) is process-wide
      const owner = () => who(`user_it_pur_owner_${seq}`, t.A.tenant.id, "owner")
      const viewer = () => who("user_it_pur_viewer", t.A.tenant.id, "viewer")
      const ownerB = () => who(`user_it_pur_owner_b_${seq}`, t.B.tenant.id, "owner")
      const ownerReal = () => who("user_it_pur_owner_r", t.REAL.tenant.id, "owner")
      const run = (actor: any, capability: string, input: any, opts: { key?: string; dry_run?: boolean; tenant: string }) =>
        invokeCapability(c(), actor, { capability, tenant: opts.tenant, input, idempotency_key: opts.key ?? `it-pur-${++n}-${Date.now()}`, dry_run: opts.dry_run }, { channel: "test" } as any)
      const A = (cap: string, input: any, o: any = {}) => run(owner(), cap, input, { tenant: "pur-a", ...o })
      const bill = (over: any = {}) => ({ date: "2026-12-05", supplier_id: "sup_1", supplier_name: "Gulf Supplies WLL", bill_no: "INV-77", lines: [{ sku: "SYN-WIDGET", qty: "2", price: "1.250" }], ...over })

      beforeEach(async () => {
        seq++
        const mk = async (handle: string, flagged: boolean) => {
          const r = await provisionTenant(c(), { handle, name: handle })
          if (flagged) await (c().resolve(TENANT_MODULE) as any).updateTenants({ id: r.tenant.id, settings: { ...(r.tenant.settings ?? {}), test_business: true } })
          return r
        }
        t.A = await mk("pur-a", true)
        t.B = await mk("pur-b", true)
        t.REAL = await mk("pur-real", false)
        const svc: any = c().resolve(TENANT_MODULE)
        const s = generateSecret("fos_ai")
        const client = await svc.createApiClients({ name: "pur-agent", key_prefix: s.prefix, key_hash: s.hash, scopes: { scopes: ALL_SCOPES.filter((x) => x !== "payments:sensitive") } })
        await svc.createTenantMembers({ tenant_id: t.A.tenant.id, actor_type: "api_client", actor_id: client.id, role: "manager" })
        aiToken = s.token
      })

      it("a business without an active ERP binding: writes are 409 erp_not_active, nothing is enqueued, reads are an explicit empty state", async () => {
        for (const [cap, input] of [["finance.purchases.invoice", bill()], ["finance.purchases.pay", { date: "2026-12-06", purchase_event_id: "pur_0123456789abcdef01234567:invoiced", amount: "1" }], ["finance.bank.clear", { date: "2026-12-06", items: ["pay_order_1:captured"] }]] as const) {
          const r: any = await run(ownerReal(), cap, input, { tenant: "pur-real" })
          expect(r.error).toMatchObject({ code: "conflict", details: { reason: "erp_not_active", why: "not_live_business" } })
        }
        const dry: any = await run(ownerReal(), "finance.purchases.invoice", bill(), { tenant: "pur-real", dry_run: true })
        expect(dry.error.details.reason).toBe("erp_not_active")
        expect(await rows()).toHaveLength(0)
        expect(await erp().listErpBusinesses({}, { take: 5 })).toHaveLength(0)
        const st: any = await run(ownerReal(), "finance.purchases.status", {}, { tenant: "pur-real" })
        expect(st.data).toEqual({ available: false, reason: "erp_not_active", why: "not_live_business", beta: true, events: [], count: 0 })
        const off: any = await purchasingStatus(c(), t.A.tenant.id, {}, { env: { ...process.env, SEDRA_DISABLE_ERP_SYNC: "1" } })
        expect(off).toMatchObject({ available: false, reason: "erp_not_active", why: "disabled" })
      })

      it("records a bill, pays it and clears it; the outbox holds the events in dependency order", async () => {
        const inv: any = await A("finance.purchases.invoice", bill())
        expect(inv.ok).toBe(true)
        expect(inv.data).toMatchObject({ type: "purchase.invoiced", state: "pending", duplicate: false, bill_no: "INV-77", lines: 1, beta: true })
        const billId = inv.data.event_id
        expect(billId).toMatch(/^pur_[0-9a-f]{24}:invoiced$/)
        const [row] = await rows({ event_id: billId })
        expect(row).toMatchObject({ tenant_id: t.A.tenant.id, type: "purchase.invoiced", status: "pending", actor_type: "user", actor_id: owner().id })
        expect(row.payload).toMatchObject({ supplier_id: "sup_1", supplier_name: "Gulf Supplies WLL", vat: true, lines: [{ sku: "SYN-WIDGET", qty: 2, price: 1.25 }] })

        const pay: any = await A("finance.purchases.pay", { date: "2026-12-06", purchase_event_id: billId, amount: "1.250", paid_from: "cash" })
        expect(pay.data).toMatchObject({ type: "purchase.paid", state: "pending", waits_for: [billId], amount: "1.250", paid_from: "cash" })
        const clr: any = await A("finance.bank.clear", { date: "2026-12-07", items: [pay.data.event_id] })
        expect(clr.data).toMatchObject({ type: "bank.cleared", waits_for: [pay.data.event_id], items: 1 })

        // Delivery order follows depends_on: one pass sends only the bill.
        await ensureErpBusiness(c(), t.A.tenant.id)
        await setErpProvisioningState(c(), t.A.tenant.id, "ready")
        const sent: string[] = []
        const send: Sender = async (_cfg, _b, req) => { sent.push(String(req.event.type)); return { kind: "applied", document: `ACC-${sent.length}`, status: 200, duplicate: false } }
        await deliverDue(c(), { env: process.env, config: CFG, send })
        expect(sent).toEqual(["purchase.invoiced"])
        await deliverDue(c(), { env: process.env, config: CFG, send })
        await deliverDue(c(), { env: process.env, config: CFG, send })
        expect(sent).toEqual(["purchase.invoiced", "purchase.paid", "bank.cleared"])
        const st: any = (await A("finance.purchases.status", {})).data
        expect(st).toMatchObject({ available: true, beta: true, count: 3 })
        expect(st.events.map((e: any) => [e.type, e.state, e.erp_document])).toEqual(expect.arrayContaining([["purchase.invoiced", "applied", "ACC-1"], ["purchase.paid", "applied", "ACC-2"], ["bank.cleared", "applied", "ACC-3"]]))
        expect(((await A("finance.purchases.status", { type: "purchase.paid" })).data as any).count).toBe(1)
        expect(((await A("finance.purchases.status", { state: "pending" })).data as any).count).toBe(0)
      })

      it("is idempotent: the same key returns the same event, a changed request under the same key is refused", async () => {
        const first: any = await A("finance.purchases.invoice", bill(), { key: "it-pur-key-0001" })
        const again: any = await A("finance.purchases.invoice", bill(), { key: "it-pur-key-0001" })
        expect(again.status).toBe("replayed")
        expect(again.data.event_id).toBe(first.data.event_id)
        const changed: any = await A("finance.purchases.invoice", bill({ bill_no: "INV-78" }), { key: "it-pur-key-0001" })
        expect(changed.error.code).toBe("idempotency_conflict")
        // A different key is a different bill.
        const other: any = await A("finance.purchases.invoice", bill({ bill_no: "INV-OTHER" }), { key: "it-pur-key-0002" })
        expect(other.data.event_id).not.toBe(first.data.event_id)
        expect(await rows()).toHaveLength(2)
      })

      it("one live bill per supplier and bill number: 409 duplicate_bill, replay of the same key is not a duplicate, a failed bill can be re-recorded, concurrent requests cannot both pass", async () => {
        const first: any = await A("finance.purchases.invoice", bill(), { key: "it-pur-dup-0001" })
        const dup: any = await A("finance.purchases.invoice", bill(), { key: "it-pur-dup-0002" })
        expect(dup.error).toMatchObject({ code: "conflict", details: { reason: "duplicate_bill", event_id: first.data.event_id } })
        const dry: any = await A("finance.purchases.invoice", bill(), { key: "it-pur-dup-0003", dry_run: true })
        expect(dry.error.details.reason).toBe("duplicate_bill")
        // Same key again: the pipeline replays, and a direct handler call returns the original event, never 409.
        expect(((await A("finance.purchases.invoice", bill(), { key: "it-pur-dup-0001" })) as any).data.event_id).toBe(first.data.event_id)
        const direct = await recordPurchasing({ container: c(), actor: { type: "user", id: owner().id }, tenantId: t.A.tenant.id, requestId: "req_it_dup_1", idempotencyKey: "it-pur-dup-0001" }, "purchase.invoiced", bill())
        expect(direct).toMatchObject({ event_id: first.data.event_id, duplicate: true })
        // Another supplier or another bill number is a different bill; another business may reuse both.
        expect(((await A("finance.purchases.invoice", bill({ supplier_id: "sup_2" }))) as any).ok).toBe(true)
        expect(((await A("finance.purchases.invoice", bill({ bill_no: "INV-78" }))) as any).ok).toBe(true)
        expect(((await run(ownerB(), "finance.purchases.invoice", bill(), { tenant: "pur-b" })) as any).ok).toBe(true)
        // Concurrent requests with different keys: exactly one wins.
        const race: any[] = await Promise.all([1, 2, 3, 4].map((i) => A("finance.purchases.invoice", bill({ bill_no: "INV-RACE" }), { key: `it-pur-race-000${i}` })))
        expect(race.filter((r) => r.ok)).toHaveLength(1)
        expect(race.filter((r) => !r.ok).every((r) => r.error.details.reason === "duplicate_bill")).toBe(true)
        expect(await rows({ tenant_id: t.A.tenant.id, type: "purchase.invoiced" })).toHaveLength(4)
        // A failed bill does not block the same number: it can be recorded again.
        await erp().updateErpOutboxEvents({ id: (await rows({ event_id: first.data.event_id }))[0].id, status: "failed_permanent", last_error_reason: "http_422" })
        const again: any = await A("finance.purchases.invoice", bill(), { key: "it-pur-dup-0004" })
        expect(again.ok).toBe(true)
        expect(again.data.event_id).not.toBe(first.data.event_id)
        // The route answers 409.
        const user = ((await createUsersWorkflow(c()).run({ input: { users: [{ email: "pur-dup@example.test" }] } as any })).result as any)[0].id as string
        await (c().resolve(TENANT_MODULE) as any).createTenantMembers([{ tenant_id: t.A.tenant.id, actor_type: "user", actor_id: user, role: "manager" }])
        const tok = (await issueSession(c(), user, "email")).access_token
        const res = await api.post("/sedra/app/businesses/pur-a/finance/purchases", bill(), { headers: { authorization: `Bearer ${tok}`, "idempotency-key": "it-pur-dup-route" }, validateStatus: () => true })
        expect(res.status).toBe(409)
        expect(res.data.error.details.reason).toBe("duplicate_bill")
      })

      it("a dead-lettered payment cannot be cleared: 409 item_failed lists the ids", async () => {
        const inv: any = await A("finance.purchases.invoice", bill())
        const p1: any = await A("finance.purchases.pay", { date: "2026-12-06", purchase_event_id: inv.data.event_id, amount: "1" })
        const p2: any = await A("finance.purchases.pay", { date: "2026-12-06", purchase_event_id: inv.data.event_id, amount: "0.500" })
        await erp().updateErpOutboxEvents({ id: (await rows({ event_id: p1.data.event_id }))[0].id, status: "failed_permanent", last_error_reason: "http_422" })
        const r: any = await A("finance.bank.clear", { date: "2026-12-07", items: [p1.data.event_id, p2.data.event_id] })
        expect(r.error).toMatchObject({ code: "conflict", details: { reason: "item_failed", items: [p1.data.event_id] } })
        expect((await rows({ type: "bank.cleared" }))).toHaveLength(0)
        expect(((await A("finance.bank.clear", { date: "2026-12-07", items: [p2.data.event_id] })) as any).ok).toBe(true)
      })

      it("schema limits: 201 lines or 201 items is a schema error (400 invalid_input), nothing is enqueued", async () => {
        const many = Array.from({ length: 201 }, () => ({ sku: "A", qty: "1", price: "1" }))
        const r: any = await A("finance.purchases.invoice", bill({ lines: many }))
        expect(r.error.code).toBe("invalid_input")
        const k: any = await A("finance.bank.clear", { date: "2026-12-07", items: Array.from({ length: 201 }, (_, i) => `pay_order_${String(i).padStart(4, "0")}:captured`) })
        expect(k.error.code).toBe("invalid_input")
        expect(await rows()).toHaveLength(0)
      })

      it("input ERP would refuse is 422 and nothing is enqueued", async () => {
        const bad: any[] = [
          await A("finance.purchases.invoice", bill({ lines: [{ sku: "A", qty: "1", price: "1.2345" }] })),
          await A("finance.purchases.invoice", bill({ date: "2026-02-30" })),
          await A("finance.purchases.invoice", bill({ supplier_id: "no spaces" })),
          await A("finance.purchases.invoice", bill({ lines: [] })),
          await A("finance.purchases.pay", { date: "2026-12-06", purchase_event_id: "pur_0123456789abcdef01234567:invoiced", amount: "0" }),
          await A("finance.bank.clear", { date: "2026-12-06", items: [] }),
        ]
        for (const r of bad) expect(r.error).toMatchObject({ code: "unprocessable", details: { reason: "erp_contract_violation" } })
        expect(await rows()).toHaveLength(0)
      })

      it("a payment needs this business's own bill; bank items must be this business's own payments", async () => {
        const mine: any = await A("finance.purchases.invoice", bill())
        const theirs: any = await run(ownerB(), "finance.purchases.invoice", bill(), { tenant: "pur-b" })
        const ghost: any = await A("finance.purchases.pay", { date: "2026-12-06", purchase_event_id: "pur_ffffffffffffffffffffffff:invoiced", amount: "1" })
        expect(ghost.error).toMatchObject({ code: "not_found", details: { reason: "bill_not_found" } })
        const foreign: any = await A("finance.purchases.pay", { date: "2026-12-06", purchase_event_id: theirs.data.event_id, amount: "1" })
        expect(foreign.error).toMatchObject({ code: "not_found", details: { reason: "bill_not_found" } })
        // A bill is not a payment, and another business's payment is unknown here.
        const payB: any = await run(ownerB(), "finance.purchases.pay", { date: "2026-12-06", purchase_event_id: theirs.data.event_id, amount: "1" }, { tenant: "pur-b" })
        const notClearable: any = await A("finance.bank.clear", { date: "2026-12-07", items: [mine.data.event_id] })
        expect(notClearable.error).toMatchObject({ code: "unprocessable", details: { reason: "not_clearable" } })
        const unknown: any = await A("finance.bank.clear", { date: "2026-12-07", items: [payB.data.event_id] })
        expect(unknown.error).toMatchObject({ code: "unprocessable", details: { reason: "unknown_items", items: [payB.data.event_id] } })
        expect((await rows({ tenant_id: t.A.tenant.id })).map((r: any) => r.type)).toEqual(["purchase.invoiced"])
      })

      it("status shows a failed event with its reason and a retryable one as pending; verify uses the read-only reconcile with a fake fetch", async () => {
        const inv: any = await A("finance.purchases.invoice", bill())
        await ensureErpBusiness(c(), t.A.tenant.id)
        await setErpProvisioningState(c(), t.A.tenant.id, "ready")
        await deliverDue(c(), { env: process.env, config: CFG, send: async () => ({ kind: "permanent", reason: "http_422", status: 422 }) })
        const failed: any = (await A("finance.purchases.status", { event_id: inv.data.event_id })).data
        expect(failed.events[0]).toMatchObject({ state: "failed", failure_reason: "http_422", erp_document: null })
        // The bill is dead: paying it is refused until it is fixed.
        const pay: any = await A("finance.purchases.pay", { date: "2026-12-06", purchase_event_id: inv.data.event_id, amount: "1" })
        expect(pay.error).toMatchObject({ code: "conflict", details: { reason: "bill_failed" } })
        const inv2: any = await A("finance.purchases.invoice", bill({ bill_no: "INV-79" }))
        await deliverDue(c(), { env: process.env, config: CFG, send: async () => ({ kind: "retryable", reason: "http_503", status: 503 }) })
        const pend: any = (await A("finance.purchases.status", { event_id: inv2.data.event_id })).data
        expect(pend.events[0]).toMatchObject({ state: "pending", retry_reason: "http_503" })

        const fetchImpl: any = async () => ({ status: 200, text: async () => JSON.stringify({ ok: true, found: { [inv2.data.event_id]: { doctype: "Purchase Invoice", document: "ACC-PINV-1", docstatus: 1, outstanding: 2.5 } }, missing: [inv.data.event_id] }) })
        const v: any = await purchasingStatus(c(), t.A.tenant.id, { verify: true }, { cfg: CFG, send: { fetchImpl } })
        expect(v.erp_check).toEqual({ state: "checked" })
        expect(v.events.find((e: any) => e.event_id === inv2.data.event_id).erp).toEqual({ found: true, document: "ACC-PINV-1", doctype: "Purchase Invoice", docstatus: 1, outstanding: "2.500" })
        expect(v.events.find((e: any) => e.event_id === inv.data.event_id).erp).toEqual({ found: false })
        const down: any = await purchasingStatus(c(), t.A.tenant.id, { verify: true }, { cfg: CFG, send: { fetchImpl: async () => ({ status: 503, text: async () => "{}" }) as any } })
        expect(down).toMatchObject({ available: true, erp_check: { state: "unavailable", reason: "http_503" } })
        expect(((await purchasingStatus(c(), t.A.tenant.id, { verify: true }, { cfg: null })) as any).erp_check).toEqual({ state: "unavailable", reason: "gateway_not_configured" })
      })

      it("an AI assistant only proposes; the approved record runs as the approver; viewers cannot record", async () => {
        const ai = (cap: string, body: any) => api.post(`/foulad/agent/invoke/${cap}`, body, { headers: { authorization: `Bearer ${aiToken}` }, validateStatus: () => true })
        const p = await ai("finance.purchases.invoice", { tenant: "pur-a", idempotency_key: "it-pur-ai-0001", input: bill() })
        expect(p.status).toBe(202)
        expect(p.data.status).toBe("pending_approval")
        expect(await rows()).toHaveLength(0)
        const decided: any = await decideApproval(c(), owner(), p.data.approval_id, "approve")
        expect(decided.status).toBe("executed")
        const [row] = await rows()
        expect(row).toMatchObject({ type: "purchase.invoiced", actor_type: "user", actor_id: owner().id, status: "pending" })
        // Same for a payment and a clearance proposal.
        const pp = await ai("finance.purchases.pay", { tenant: "pur-a", idempotency_key: "it-pur-ai-0002", input: { date: "2026-12-06", purchase_event_id: row.event_id, amount: "2.500" } })
        expect(pp.data.status).toBe("pending_approval")
        // A proposal is validated like a direct call: items that are not this business's payments are refused (422), nothing is proposed.
        const unknown = await ai("finance.bank.clear", { tenant: "pur-a", idempotency_key: "it-pur-ai-0004", input: { date: "2026-12-07", items: ["pay_order_1:captured"] } })
        expect(unknown.status).toBe(422)
        const direct: any = await A("finance.purchases.pay", { date: "2026-12-06", purchase_event_id: row.event_id, amount: "0.500" })
        const pc = await ai("finance.bank.clear", { tenant: "pur-a", idempotency_key: "it-pur-ai-0003", input: { date: "2026-12-07", items: [direct.data.event_id] } })
        expect(pc.data.status).toBe("pending_approval")
        expect(await rows()).toHaveLength(2)
        // The AI can read status.
        expect((await ai("finance.purchases.status", { tenant: "pur-a", input: {} })).status).toBe(200)
        // A viewer has neither the permission nor the role.
        const v: any = await run(viewer(), "finance.purchases.invoice", bill({ bill_no: "INV-V" }), { tenant: "pur-a" })
        expect(v.error.code).toMatch(/forbidden/)
        // An approved proposal is refused (nothing enqueued) when accounting sync is off by the time it runs. (An existing
        // ledger is never cut off by a business or plan change, so the platform switch is what removes the binding.)
        const prevSync = process.env.SEDRA_DISABLE_ERP_SYNC
        process.env.SEDRA_DISABLE_ERP_SYNC = "1"
        let late: any
        try {
          late = await decideApproval(c(), owner(), pp.data.approval_id, "approve")
        } finally {
          if (prevSync === undefined) delete process.env.SEDRA_DISABLE_ERP_SYNC
          else process.env.SEDRA_DISABLE_ERP_SYNC = prevSync
        }
        expect(JSON.stringify(late)).toMatch(/erp_not_active/)
        expect(await rows()).toHaveLength(2)
      })

      const seed = async (tenant: string, type: string, eventId: string, event: Record<string, unknown>) =>
        (await enqueueErpEvent(c(), { tenantId: tenant, type: type as any, eventId, sourceId: eventId, event: { type, event_id: eventId, ...event }, actor: actorFrom("system:it", null), dependsOn: [] })) as any
      const clearable = async (input: any = {}, actor: any = owner(), tenant = "pur-a") => run(actor, "finance.bank.clearable", input, { tenant }) as any

      it("clearable items: lists this business's payments newest first with party, state and cleared flags; cleared items are refused again (409 already_cleared); isolation holds", async () => {
        await seed(t.A.tenant.id, "payment.captured", "pay_it_clr_1:captured", { order_id: "order_it_1", date: "2026-12-01", amount: 12.5, provider: "tap" })
        await seed(t.A.tenant.id, "deposit.received", "dep_it_clr_2:received", { date: "2026-12-02", amount: 3, customer_id: "cus_1", customer_name: "Aisha Ali" })
        await seed(t.B.tenant.id, "payment.captured", "pay_it_clr_b:captured", { order_id: "order_b", date: "2026-12-03", amount: 99, provider: "tap" })
        const inv: any = await A("finance.purchases.invoice", bill())
        const pay: any = await A("finance.purchases.pay", { date: "2026-12-06", purchase_event_id: inv.data.event_id, amount: "1.250" })
        const all: any = await clearable()
        expect(all.ok).toBe(true)
        expect(all.data).toMatchObject({ available: true, beta: true, count: 3, next_cursor: null })
        expect(all.meta.untrusted_content).toBe(true)
        expect(all.data.items.map((i: any) => i.event_id)).toEqual([pay.data.event_id, "dep_it_clr_2:received", "pay_it_clr_1:captured"])
        expect(all.data.items[0]).toEqual({
          event_id: pay.data.event_id, type: "purchase.paid", amount: "1.250", currency: "BHD", date: "2026-12-06", party: "Gulf Supplies WLL", state: "pending",
          cleared: false, cleared_on: null, cleared_by_event_id: null, clearable: true, reason: null, allocated: "0.000", remaining: "1.250",
        })
        expect(all.data.items[1]).toMatchObject({ party: "Aisha Ali", amount: "3.000" })
        expect(all.data.items[2]).toMatchObject({ party: null, amount: "12.500", currency: "BHD" })
        expect(JSON.stringify(all.data)).not.toMatch(/order_b|pay_it_clr_b/)

        // Clear two of them: they leave the default list and show under cleared=true with the statement date and the clearance.
        const clr: any = await A("finance.bank.clear", { date: "2026-12-08", items: [pay.data.event_id, "pay_it_clr_1:captured"] })
        expect(clr.error).toBeUndefined()
        const open: any = await clearable()
        expect(open.data.items.map((i: any) => i.event_id)).toEqual(["dep_it_clr_2:received"])
        const done: any = await clearable({ cleared: true })
        expect(done.data.items.map((i: any) => [i.event_id, i.cleared, i.cleared_on, i.cleared_by_event_id, i.clearable, i.reason])).toEqual([
          [pay.data.event_id, true, "2026-12-08", clr.data.event_id, false, "already_cleared"],
          ["pay_it_clr_1:captured", true, "2026-12-08", clr.data.event_id, false, "already_cleared"],
        ])

        // A second clearance of a cleared item is refused; nothing is enqueued; a replay of the same key is not refused.
        const again: any = await A("finance.bank.clear", { date: "2026-12-09", items: ["dep_it_clr_2:received", "pay_it_clr_1:captured"] })
        expect(again.error).toMatchObject({ code: "conflict", details: { reason: "already_cleared", items: ["pay_it_clr_1:captured"] } })
        const dry: any = await A("finance.bank.clear", { date: "2026-12-09", items: ["pay_it_clr_1:captured"] }, { dry_run: true })
        expect(dry.error.details.reason).toBe("already_cleared")
        expect(await rows({ type: "bank.cleared" })).toHaveLength(1)
        const k = { date: "2026-12-11", items: ["dep_it_clr_2:received"] }
        const first: any = await run(owner(), "finance.bank.clear", k, { tenant: "pur-a", key: "it-pur-clr-replay-1" })
        const replay: any = await run(owner(), "finance.bank.clear", k, { tenant: "pur-a", key: "it-pur-clr-replay-1" })
        expect(first.ok).toBe(true)
        expect(replay.ok).toBe(true)
        expect(replay.data.event_id).toBe(first.data.event_id)

        // A clearance in another business never marks this business's items, and a dead-lettered clearance does not count.
        await seed(t.B.tenant.id, "bank.cleared", "bnk_it_foreign:cleared", { date: "2026-12-10", items: ["pay_it_clr_b:captured", "pay_it_clr_1:captured"] })
        expect((await clearable({ cleared: true }, owner())).data.items.filter((i: any) => i.cleared_by_event_id === "bnk_it_foreign:cleared")).toEqual([])
        await erp().updateErpOutboxEvents({ id: (await rows({ event_id: first.data.event_id }))[0].id, status: "failed_permanent", last_error_reason: "http_422" })
        expect((await clearable()).data.items.map((i: any) => i.event_id)).toEqual(["dep_it_clr_2:received"])
        expect(((await A("finance.bank.clear", { date: "2026-12-12", items: ["dep_it_clr_2:received"] })) as any).ok).toBe(true)
      })

      it("suppliers: one row per supplier_id of this business's bills (party_id for the supplier statement), failed bills excluded, q and isolation", async () => {
        // Real bills through finance.purchases.invoice (the only writer of supplier ids).
        const pb = async (bill_no: string, date: string, supplier_id: string, supplier_name?: string) =>
          (await A("finance.purchases.invoice", bill({ bill_no, date, supplier_id, supplier_name }))) as any
        await pb("S-1", "2026-12-01", "sup_gulf", "Gulf Supplies WLL")
        await pb("S-2", "2026-12-03", "sup_gulf", "Renamed later")
        await pb("S-3", "2026-12-02", "sup_noname")
        const dead: any = await pb("S-4", "2026-12-04", "sup_dead", "Failed Co")
        const [deadRow] = await rows({ event_id: dead.data.event_id })
        await erp().updateErpOutboxEvents({ id: deadRow.id, status: "failed_permanent", last_error_reason: "http_422" })
        await run(ownerB(), "finance.purchases.invoice", bill({ supplier_id: "sup_other", supplier_name: "Other", bill_no: "B1" }), { tenant: "pur-b" })
        const r: any = await run(owner(), "finance.purchases.suppliers", {}, { tenant: "pur-a" })
        expect(r.data.suppliers).toMatchObject([
          { supplier_id: "sup_gulf", party_id: "sup_gulf", name: "Gulf Supplies WLL", bills: 2, last_bill_date: "2026-12-03" },
          { supplier_id: "sup_noname", party_id: "sup_noname", name: null, bills: 1, last_bill_date: "2026-12-02" },
        ])
        const q: any = await run(owner(), "finance.purchases.suppliers", { q: "GULF" }, { tenant: "pur-a" })
        expect(q.data.suppliers.map((x: any) => x.supplier_id)).toEqual(["sup_gulf"])
        const none: any = await run(owner(), "finance.purchases.suppliers", { q: "100%_" }, { tenant: "pur-a" })
        expect(none.data.suppliers).toEqual([])
        expect(((await run(viewer(), "finance.purchases.suppliers", {}, { tenant: "pur-a" })) as any).error.code).toMatch(/forbidden/)
      })

      it("supplier master, credit notes and refunds: flag off 409, permissions, key rules, replay, AI only proposes, a save never blanks omitted fields", async () => {
        const inv: any = await A("finance.purchases.invoice", bill())
        const ret: any = await A("finance.purchases.return", { date: "2026-12-08", purchase_event_id: inv.data.event_id, lines: [{ sku: "SYN-WIDGET", qty: "1" }], reason: "damaged" })
        expect(ret.ok).toBe(true)
        expect(ret.data).toMatchObject({ type: "purchase.returned", state: "pending" })
        const ref: any = await A("finance.purchases.refund", { date: "2026-12-09", purchase_return_event_id: ret.data.event_id, amount: "1.250", paid_to: "bank" })
        expect(ref.ok).toBe(true)
        expect(ref.data).toMatchObject({ type: "purchase.refunded", state: "pending" })
        const inputs: Record<string, any> = {
          "finance.purchases.suppliers.upsert": { supplier_id: "sup_1", name_en: "Gulf Supplies WLL" },
          "finance.purchases.return": { date: "2026-12-08", purchase_event_id: inv.data.event_id, lines: [{ sku: "SYN-WIDGET", qty: "1" }] },
          "finance.purchases.refund": { date: "2026-12-09", purchase_return_event_id: ret.data.event_id, amount: "0.500" },
        }
        const before = (await rows()).length
        // Flag off (a business with no active ERP binding): 409 erp_not_active, nothing enqueued. A viewer is refused (403-class forbidden).
        for (const [cap, input] of Object.entries(inputs)) {
          const off: any = await run(ownerReal(), cap, input, { tenant: "pur-real" })
          expect(off.error).toMatchObject({ code: "conflict", details: { reason: "erp_not_active" } })
          expect(((await run(viewer(), cap, input, { tenant: "pur-a" })) as any).error.code).toMatch(/forbidden/)
        }
        expect(await rows()).toHaveLength(before)

        // Idempotency: the same key and the same content replays; the same key with different content is idempotency_conflict.
        for (const [cap, input] of [["finance.purchases.suppliers.upsert", { supplier_id: "sup_k", name_en: "Key Co" }], ["finance.purchases.return", { ...inputs["finance.purchases.return"], lines: [{ sku: "SYN-WIDGET", qty: "0.500" }] }]] as const) {
          const key = `it-pur-key-${cap}`
          const first: any = await A(cap, input, { key })
          expect(first.ok).toBe(true)
          const replay: any = await A(cap, input, { key })
          expect(replay.ok).toBe(true)
          const changed: any = await A(cap, cap.endsWith("upsert") ? { ...input, name_en: "Other Co" } : { ...input, lines: [{ sku: "SYN-WIDGET", qty: "0.250" }] }, { key })
          expect(changed.error.code).toBe("idempotency_conflict")
        }
        // The same guard below the pipeline: a direct caller reusing a key with other content is refused, never silently answered with the first event.
        const direct = (input: any) => recordPurchasing({ container: c(), actor: { type: "user", id: owner().id }, tenantId: t.A.tenant.id, requestId: "req_it_key", idempotencyKey: "it-pur-direct-key" }, "purchase.refunded", input)
        const one = await direct({ date: "2026-12-09", purchase_return_event_id: ret.data.event_id, amount: "0.100" })
        expect((await direct({ date: "2026-12-09", purchase_return_event_id: ret.data.event_id, amount: "0.100" })).duplicate).toBe(true)
        await expect(direct({ date: "2026-12-09", purchase_return_event_id: ret.data.event_id, amount: "0.200" })).rejects.toMatchObject({ code: "idempotency_conflict" })
        expect(one.duplicate).toBe(false)

        // AI assistants only propose (202 pending_approval), nothing is enqueued until a person approves.
        const ai = (cap: string, body: any) => api.post(`/foulad/agent/invoke/${cap}`, body, { headers: { authorization: `Bearer ${aiToken}` }, validateStatus: () => true })
        const mid = (await rows()).length
        const proposals: any[] = []
        for (const [i, [cap, input]] of Object.entries(inputs).entries()) {
          const p = await ai(cap, { tenant: "pur-a", idempotency_key: `it-pur-ai-new-${i}`, input })
          expect(p.status).toBe(202)
          expect(p.data.status).toBe("pending_approval")
          proposals.push(p.data.approval_id)
        }
        expect(await rows()).toHaveLength(mid)
        const decided: any = await decideApproval(c(), owner(), proposals[0], "approve")
        expect(decided.status).toBe("executed")
        expect((await rows({ type: "supplier.upserted" })).filter((r: any) => r.actor_id === owner().id)).toHaveLength(2)

        // A save never blanks what it leaves out: omitted fields keep their value, null clears one, the preview shows the full record.
        await A("finance.purchases.suppliers.upsert", { supplier_id: "sup_m", name_en: "Merge Co", email: "ap@merge.example", vat_number: "200012345600003" })
        const second: any = await A("finance.purchases.suppliers.upsert", { supplier_id: "sup_m", name_en: "Merge Co 2", phone: "+973 1700 0000" })
        expect(second.ok).toBe(true)
        const live = async () => (await rows({ type: "supplier.upserted" })).filter((r: any) => r.payload.supplier_id === "sup_m").sort((a: any, b: any) => a.payload.version - b.payload.version)
        let [v1, v2] = await live()
        expect(v2.payload).toMatchObject({ version: 2, name_en: "Merge Co 2", email: "ap@merge.example", vat_number: "200012345600003", phone: "+973 1700 0000" })
        expect(v2.depends_on).toEqual([v1.event_id])
        const dry: any = await A("finance.purchases.suppliers.upsert", { supplier_id: "sup_m", name_en: "Merge Co 2", email: null }, { dry_run: true })
        expect(dry.data.preview?.would_enqueue?.event ?? dry.data.would_enqueue?.event).toMatchObject({ vat_number: "200012345600003", phone: "+973 1700 0000" })
        expect((dry.data.preview?.would_enqueue?.event ?? dry.data.would_enqueue?.event).email).toBeUndefined()
        expect(await live()).toHaveLength(2)
        await A("finance.purchases.suppliers.upsert", { supplier_id: "sup_m", name_en: "Merge Co 2", email: null })
        const v3 = (await live())[2]
        expect(v3.payload.email).toBeUndefined()
        expect(v3.payload).toMatchObject({ version: 3, vat_number: "200012345600003", phone: "+973 1700 0000" })

        // Routes: the Idempotency-Key header is required (400); an operator without purchasing.manage is refused (403).
        const user = async (email: string) => ((await createUsersWorkflow(c()).run({ input: { users: [{ email }] } as any })).result as any)[0].id as string
        const mgr = await user("pur2-manager@example.test"), op = await user("pur2-operator@example.test")
        await (c().resolve(TENANT_MODULE) as any).createTenantMembers([
          { tenant_id: t.A.tenant.id, actor_type: "user", actor_id: mgr, role: "manager" },
          { tenant_id: t.A.tenant.id, actor_type: "user", actor_id: op, role: "operator" },
        ])
        const tok = (await issueSession(c(), mgr, "email")).access_token, opTok = (await issueSession(c(), op, "email")).access_token
        const H = (token: string, extra: any = {}) => ({ headers: { authorization: `Bearer ${token}`, ...extra }, validateStatus: () => true })
        const paths: [string, any][] = [["finance/purchasing/suppliers", inputs["finance.purchases.suppliers.upsert"]], ["finance/purchases/returns", inputs["finance.purchases.return"]], ["finance/purchases/refunds", inputs["finance.purchases.refund"]]]
        for (const root of ["/sedra/app", "/foulad/app"]) {
          for (const [path, body] of paths) {
            const url = `${root}/businesses/pur-a/${path}`
            expect((await api.post(url, body, H(tok))).status).toBe(400)
            expect((await api.post(url, body, H(opTok, { "idempotency-key": `it-pur-route-op-${root.length}-${path.length}` }))).status).toBe(403)
          }
        }
        const okRoute = await api.post("/sedra/app/businesses/pur-a/finance/purchasing/suppliers", { supplier_id: "sup_route", name_en: "Route Co" }, H(tok, { "idempotency-key": "it-pur-route-0001" }))
        expect(okRoute.status).toBe(200)
        expect(okRoute.data).toMatchObject({ type: "supplier.upserted", state: "pending" })
      })

      it("purchase orders: held until procurement is confirmed, chained to the order, receipts need an open, bills may name the order; viewers and unbound businesses are refused", async () => {
        const po: any = await A("finance.purchase_orders.create", { date: "2026-12-05", required_by: "2026-12-20", supplier_id: "sup_po", supplier_name: "PO Co", lines: [{ sku: "SKU-1", qty: "6", price: "2.500" }] })
        expect(po.ok).toBe(true)
        expect(po.data).toMatchObject({ type: "purchase_order.create", state: "pending", retry_reason: "erp_procurement_unconfirmed", supplier_id: "sup_po", lines: 1 })
        expect((await rows({ event_id: po.data.event_id }))[0]).toMatchObject({ status: "held", last_error_reason: "erp_procurement_unconfirmed" })
        const noOpen: any = await A("finance.purchase_orders.receive", { po_id: po.data.event_id, received_at: "2026-12-08", lines: [{ sku: "SKU-1", quantity: "2" }] })
        expect(noOpen.error).toMatchObject({ code: "conflict", details: { reason: "purchase_order_not_open" } })
        const open: any = await A("finance.purchase_orders.open", { po_id: po.data.event_id })
        expect(open.data.waits_for).toEqual([po.data.event_id])
        const rcv: any = await A("finance.purchase_orders.receive", { po_id: po.data.event_id, received_at: "2026-12-08", lines: [{ sku: "SKU-1", quantity: "2.500" }] })
        expect([...rcv.data.waits_for].sort()).toEqual([po.data.event_id, open.data.event_id].sort())
        const billed: any = await A("finance.purchases.invoice", bill({ bill_no: "PO-B1", supplier_id: "sup_po", date: "2026-12-09", purchase_order_event_id: po.data.event_id }))
        expect([...billed.data.waits_for].sort()).toEqual([po.data.event_id, open.data.event_id].sort())
        expect((await rows({ event_id: billed.data.event_id }))[0].payload.purchase_order_event_id).toBe(po.data.event_id)
        const foreign: any = await run(ownerB(), "finance.purchase_orders.open", { po_id: po.data.event_id }, { tenant: "pur-b" })
        expect(foreign.error).toMatchObject({ details: { reason: "purchase_order_not_found" } })
        const input = { date: "2026-12-05", supplier_id: "sup_po", lines: [{ sku: "SKU-1", qty: "1", price: "1" }] }
        expect(((await run(viewer(), "finance.purchase_orders.create", input, { tenant: "pur-a" })) as any).error.code).toMatch(/forbidden/)
        expect(((await run(ownerReal(), "finance.purchase_orders.create", input, { tenant: "pur-real" })) as any).error).toMatchObject({ code: "conflict", details: { reason: "erp_not_active" } })
      })

      it("supplier advances: an advance, its allocation to a bill and advances on a bill wait for what they name; foreign, failed and other-supplier ones are refused", async () => {
        const adv: any = await A("finance.purchases.advance", { date: "2026-12-05", supplier_id: "sup_adv", supplier_name: "Advance Co", amount: "10.000", paid_from: "cash", reference: "ADV-1" })
        expect(adv.ok).toBe(true)
        expect(adv.data).toMatchObject({ type: "supplier.advance_paid", state: "pending", supplier_id: "sup_adv", amount: "10.000", paid_from: "cash" })
        const billA: any = await A("finance.purchases.invoice", bill({ bill_no: "ADV-B1", supplier_id: "sup_adv", date: "2026-12-06" }))
        const alloc: any = await A("finance.purchases.advance_allocate", { date: "2026-12-06", advance_event_id: adv.data.event_id, purchase_event_id: billA.data.event_id, amount: "4.000" })
        expect(alloc.ok).toBe(true)
        expect(alloc.data).toMatchObject({ type: "supplier.advance_allocated", state: "pending", amount: "4.000" })
        expect([...alloc.data.waits_for].sort()).toEqual([adv.data.event_id, billA.data.event_id].sort())
        const withAdv: any = await A("finance.purchases.invoice", bill({ bill_no: "ADV-B2", supplier_id: "sup_adv", date: "2026-12-07", advances: [{ advance_event_id: adv.data.event_id, amount: "1.500" }] }))
        expect(withAdv.ok).toBe(true)
        expect(withAdv.data.waits_for).toEqual([adv.data.event_id])
        expect((await rows({ event_id: withAdv.data.event_id }))[0].payload.advances).toEqual([{ advance_event_id: adv.data.event_id, amount: 1.5 }])

        // A bill of another supplier, a bill id used as an advance, another business's advance and a failed advance are refused; nothing is enqueued.
        const other: any = await A("finance.purchases.invoice", bill({ bill_no: "ADV-B3", supplier_id: "sup_else", date: "2026-12-06" }))
        const before = (await rows()).length
        expect(((await A("finance.purchases.advance_allocate", { date: "2026-12-06", advance_event_id: adv.data.event_id, purchase_event_id: other.data.event_id, amount: "1" })) as any).error).toMatchObject({ details: { reason: "advance_supplier_mismatch" } })
        expect(((await A("finance.purchases.advance_allocate", { date: "2026-12-06", advance_event_id: billA.data.event_id, purchase_event_id: billA.data.event_id, amount: "1" })) as any).error).toMatchObject({ details: { reason: "advance_not_found" } })
        const foreign: any = await run(ownerB(), "finance.purchases.advance", { date: "2026-12-05", supplier_id: "sup_adv", amount: "2.000" }, { tenant: "pur-b" })
        expect(((await A("finance.purchases.advance_allocate", { date: "2026-12-06", advance_event_id: foreign.data.event_id, purchase_event_id: billA.data.event_id, amount: "1" })) as any).error).toMatchObject({ details: { reason: "advance_not_found" } })
        await erp().updateErpOutboxEvents({ id: (await rows({ event_id: adv.data.event_id }))[0].id, status: "failed_permanent", last_error_reason: "http_422" })
        expect(((await A("finance.purchases.advance_allocate", { date: "2026-12-06", advance_event_id: adv.data.event_id, purchase_event_id: billA.data.event_id, amount: "1" })) as any).error).toMatchObject({ details: { reason: "advance_failed" } })
        expect(await rows()).toHaveLength(before + 1) // only the other business's advance
        // Viewers are refused; a business without an active ERP binding gets 409 erp_not_active.
        const input = { date: "2026-12-05", supplier_id: "sup_adv", amount: "1.000" }
        expect(((await run(viewer(), "finance.purchases.advance", input, { tenant: "pur-a" })) as any).error.code).toMatch(/forbidden/)
        expect(((await run(ownerReal(), "finance.purchases.advance", input, { tenant: "pur-real" })) as any).error).toMatchObject({ code: "conflict", details: { reason: "erp_not_active" } })
      })

      it("clearable items: dead letters are listed as not clearable, filters, paging, viewers and a business without ERP", async () => {
        const base = [["pay_it_clr_p1:captured", "2026-12-01"], ["pay_it_clr_p2:captured", "2026-12-02"], ["pay_it_clr_p3:captured", "2026-12-03"]]
        for (const [id, date] of base) await seed(t.A.tenant.id, "payment.captured", id, { order_id: "order_it_1", date, amount: 1, provider: "tap" })
        const dead: any = await seed(t.A.tenant.id, "payment.captured", "pay_it_clr_dead:captured", { order_id: "order_it_1", date: "2026-12-04", amount: 2, provider: "tap" })
        await erp().updateErpOutboxEvents({ id: dead.row.id, status: "failed_permanent", last_error_reason: "http_422" })
        await seed(t.A.tenant.id, "order.invoiced", "ord_it_clr:invoiced", { date: "2026-12-04" })
        const all: any = await clearable()
        expect(all.data.items).toHaveLength(4) // the order invoice is not a clearable type
        expect(all.data.items[0]).toMatchObject({ event_id: "pay_it_clr_dead:captured", state: "failed", clearable: false, reason: "item_failed", cleared: false })
        expect(all.data.items.slice(1).map((i: any) => [i.event_id, i.clearable, i.state])).toEqual(["p3", "p2", "p1"].map((n) => [`pay_it_clr_${n}:captured`, true, "pending"]))
        expect(((await A("finance.bank.clear", { date: "2026-12-08", items: ["pay_it_clr_dead:captured"] })) as any).error.details.reason).toBe("item_failed")
        const range: any = await clearable({ from: "2026-12-02", to: "2026-12-03", cleared: false })
        expect(range.data.items.map((i: any) => i.event_id)).toEqual(["pay_it_clr_p3:captured", "pay_it_clr_p2:captured"])
        const p1: any = await clearable({ limit: 3 })
        expect(p1.data.items).toHaveLength(3)
        expect(p1.data.next_cursor).toEqual(expect.any(String))
        const p2: any = await clearable({ limit: 3, cursor: p1.data.next_cursor })
        expect([...p1.data.items, ...p2.data.items].map((i: any) => i.event_id)).toEqual(all.data.items.map((i: any) => i.event_id))
        expect(p2.data.next_cursor).toBeNull()
        expect((await clearable({ limit: 201 })).error.code).toBe("invalid_input")
        expect((await clearable({ from: "2026-13-01" })).error).toBeTruthy()
        expect((await clearable({ cursor: "not-a-cursor" })).error).toBeTruthy()
        expect((await clearable({}, viewer())).error.code).toMatch(/forbidden/)
        expect((await clearable({}, ownerB())).error.code).toMatch(/forbidden/)
        expect((await clearable({}, ownerB(), "pur-b")).data.items).toEqual([])
        const real: any = await clearable({}, ownerReal(), "pur-real")
        expect(real.data).toEqual({ available: false, reason: "erp_not_active", why: "not_live_business", beta: true, items: [], count: 0, next_cursor: null })
      })

      it("app routes: sedra and foulad paths, idempotency header, 409, 422, status", async () => {
        const user = async (email: string) => ((await createUsersWorkflow(c()).run({ input: { users: [{ email }] } as any })).result as any)[0].id as string
        const mgr = await user("pur-manager@example.test")
        const op = await user("pur-operator@example.test")
        const tenants: any = c().resolve(TENANT_MODULE)
        await tenants.createTenantMembers([
          { tenant_id: t.A.tenant.id, actor_type: "user", actor_id: mgr, role: "manager" },
          { tenant_id: t.A.tenant.id, actor_type: "user", actor_id: op, role: "operator" },
          { tenant_id: t.REAL.tenant.id, actor_type: "user", actor_id: mgr, role: "manager" },
        ])
        const tok = (await issueSession(c(), mgr, "email")).access_token
        const opTok = (await issueSession(c(), op, "email")).access_token
        const H = (token: string, extra: any = {}) => ({ headers: { authorization: `Bearer ${token}`, ...extra }, validateStatus: () => true })
        const base = "/sedra/app/businesses/pur-a"
        const made = await api.post(`${base}/finance/purchases`, bill(), H(tok, { "idempotency-key": "it-pur-app-0001" }))
        expect(made.status).toBe(200)
        expect(made.data).toMatchObject({ type: "purchase.invoiced", state: "pending", bill_no: "INV-77" })
        const replay = await api.post(`/foulad/app/businesses/pur-a/finance/purchases`, bill(), H(tok, { "idempotency-key": "it-pur-app-0001" }))
        expect(replay.status).toBe(200)
        expect(replay.data.event_id).toBe(made.data.event_id)
        expect((await api.post(`${base}/finance/purchases`, bill({ bill_no: "INV-2" }), H(tok))).status).toBe(400) // no Idempotency-Key
        const bad = await api.post(`${base}/finance/purchases/payments`, { date: "2026-12-06", purchase_event_id: made.data.event_id, amount: "1.2345" }, H(tok, { "idempotency-key": "it-pur-app-0002" }))
        expect(bad.status).toBe(422)
        expect(bad.data.error).toMatchObject({ code: "unprocessable", details: { reason: "erp_contract_violation" } })
        const paid = await api.post(`${base}/finance/purchases/payments`, { date: "2026-12-06", purchase_event_id: made.data.event_id, amount: "1.250" }, H(tok, { "idempotency-key": "it-pur-app-0003" }))
        expect(paid.status).toBe(200)
        const cleared = await api.post(`${base}/finance/bank-clearances`, { date: "2026-12-07", items: [paid.data.event_id] }, H(tok, { "idempotency-key": "it-pur-app-0004" }))
        expect(cleared.status).toBe(200)
        const st = await api.get(`${base}/finance/purchasing/status?type=bank.cleared`, H(tok))
        expect(st.status).toBe(200)
        expect(st.data).toMatchObject({ available: true, count: 1 })
        // Without a binding: 409 on writes, 200 empty state on reads.
        const real = "/sedra/app/businesses/pur-real"
        const w = await api.post(`${real}/finance/purchases`, bill(), H(tok, { "idempotency-key": "it-pur-app-0005" }))
        expect(w.status).toBe(409)
        expect(w.data.error.details.reason).toBe("erp_not_active")
        const r = await api.get(`${real}/finance/purchasing/status`, H(tok))
        expect(r.status).toBe(200)
        expect(r.data).toMatchObject({ available: false, reason: "erp_not_active", events: [] })
        // An operator without the permission cannot record.
        expect((await api.post(`${base}/finance/purchases`, bill({ bill_no: "INV-O" }), H(opTok, { "idempotency-key": "it-pur-app-0006" }))).status).toBe(403)
        // Another business's member cannot reach this business.
        expect((await api.get(`/sedra/app/businesses/pur-b/finance/purchasing/status`, H(opTok))).status).toBe(403)
        // Clearable items over both paths: the cleared payment is not offered again, and clearing it again is 409 already_cleared.
        const open = await api.get(`${base}/finance/bank-clearances/clearable`, H(tok))
        expect(open.status).toBe(200)
        expect(open.data).toMatchObject({ available: true, count: 0, items: [] })
        const done = await api.get(`/foulad/app/businesses/pur-a/finance/bank-clearances/clearable?cleared=true&limit=5`, H(tok))
        expect(done.data.items).toEqual([expect.objectContaining({ event_id: paid.data.event_id, cleared: true, cleared_on: "2026-12-07", cleared_by_event_id: cleared.data.event_id, clearable: false, reason: "already_cleared" })])
        const twice = await api.post(`${base}/finance/bank-clearances`, { date: "2026-12-08", items: [paid.data.event_id] }, H(tok, { "idempotency-key": "it-pur-app-0007" }))
        expect(twice.status).toBe(409)
        expect(twice.data.error.details.reason).toBe("already_cleared")
        expect((await api.get(`${base}/finance/bank-clearances/clearable?cleared=maybe`, H(tok))).status).toBe(400)
        expect((await api.get(`/sedra/app/businesses/pur-real/finance/bank-clearances/clearable`, H(tok))).data).toMatchObject({ available: false, reason: "erp_not_active", items: [] })
        expect((await api.get(`${base}/finance/bank-clearances/clearable`, H(opTok))).status).toBe(403)
      })
    })
  },
})
