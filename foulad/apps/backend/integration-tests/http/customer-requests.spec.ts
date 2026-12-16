import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { Modules } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { decideApproval, invoke } from "../../src/lib/foulad/pipeline"
import "../../src/lib/foulad/capabilities"
import { getOrder, requestOnOrder } from "../../src/lib/foulad/account-center"
import { notifyCustomerRequest } from "../../src/lib/foulad/customer-request-notify"
import { redactStoreOrderBody } from "../../src/lib/foulad/store-order-redaction"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { MARKETPLACE_MODULE } from "../../src/modules/marketplace"
import { APP_ACCESS_MODULE } from "../../src/modules/app-access"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"

jest.setTimeout(240 * 1000)

/**
 * Customer requests reach the business (D1 defect): a shopper's cancellation or return request is notified once to
 * the right specialist, visible to the merchant (app and MCP through the same capabilities), tracked with an
 * append-only history and audit, decided only by people (AI proposes), accepted cancellations go through
 * orders.cancel, scoped per business and vendor seat, and the shopper sees the status but never internal notes.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("customer requests lifecycle", () => {
      let tenantId: string, orderId: string, order2Id: string, customerId: string
      const OWNER = "user_it_creq_owner"
      const owner = () => ({ type: "user" as const, id: OWNER, scopes: "*" as const, platformAdmin: false, memberships: { [tenantId]: "owner" as const } })
      const ai = () => ({ type: "api_client" as const, id: "apic_it_creq", scopes: "*" as const, platformAdmin: false, memberships: { [tenantId]: "manager" as const } })
      const viewer = () => ({ type: "user" as const, id: "user_it_creq_viewer", scopes: "*" as const, platformAdmin: false, memberships: { [tenantId]: "viewer" as const } })
      let n = 0
      const run = (actor: any, capability: string, input: any, channel: any = "app", tenant = tenantId) =>
        invoke(getContainer(), actor, { capability, tenant, input, idempotency_key: `it-creq-${++n}-${Date.now()}` }, { channel }) as Promise<any>
      const notifications = async (requestId: string) => (getContainer().resolve(APP_ACCESS_MODULE) as any).listAppNotifications({ action_ref: `customer_request:${requestId}` }, { take: 50 })

      beforeEach(async () => {
        const c = getContainer()
        const t = await provisionTenant(c, { handle: `creq${Date.now()}`, name: "Creq Shop" })
        tenantId = t.tenant.id
        await (c.resolve(TENANT_MODULE) as any).createTenantMembers([{ tenant_id: tenantId, actor_type: "user", actor_id: OWNER, role: "owner" }])
        const [cu] = await c.resolve(Modules.CUSTOMER).createCustomers([{ email: `creq-${Date.now()}@example.com`, first_name: "Creq", has_account: true }])
        customerId = cu.id
        const mk = (title: string, metadata: any = {}) => ({
          email: cu.email, currency_code: "bhd", customer_id: customerId, sales_channel_id: (t as any).sales_channel_id, region_id: (t as any).region_id, status: "pending",
          items: [{ title, quantity: 1, unit_price: 2 }], metadata,
        })
        // Order 2 carries a return request stored before tracking existed (legacy shape, no staff entry).
        // Created one at a time: a batch create does not guarantee the order of the returned rows.
        const [o1] = await c.resolve(Modules.ORDER).createOrders([mk("Creq item", { keep_me: "yes" })] as any)
        const [o2] = await c.resolve(Modules.ORDER).createOrders([mk("Legacy item", { customer_requests: [{ id: "creq_legacyret01", kind: "return", reason: "Too small", status: "requested", at: "2026-11-20T10:00:00.000Z" }] })] as any)
        orderId = o1.id
        order2Id = o2.id
      })

      it("a shopper request: one notification to sales, visible to app and MCP, AI reviews, people decide, cancel via orders.cancel", async () => {
        const c = getContainer()
        const req = await requestOnOrder(c, customerId, orderId, "cancel", "Ordered by mistake", tenantId)

        // Exactly one notification, whoever wins (the subscriber may also be running): sender = sales, requires action.
        await Promise.all([notifyCustomerRequest(c, { order_id: orderId, request_id: req.id }), notifyCustomerRequest(c, { order_id: orderId, request_id: req.id })])
        await notifyCustomerRequest(c, { order_id: orderId, request_id: req.id })
        await new Promise((r) => setTimeout(r, 1500))
        let rows = await notifications(req.id)
        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({ user_id: OWNER, tenant_id: tenantId, type: "customer_request", specialist: "sales", requires_action: true })
        expect(rows[0].data).toMatchObject({ order_id: orderId, request_id: req.id, kind: "cancel", sender: { key: "sales", display_name: "Sara" }, target: { kind: "customer_request", id: req.id } })
        expect(rows[0].data.text.ar.title).toContain("طلب إلغاء")
        expect(JSON.stringify(rows[0])).not.toContain("Ordered by mistake")

        // Merchant: app (person) and MCP (assistant) read the same capability.
        const app = await run(owner(), "orders.customer_requests.list", { kind: "cancel" })
        expect(app.ok).toBe(true)
        // The legacy return request on order 2 is open too (support).
        expect(app.data).toMatchObject({ count: 1, open_count: 2, open_by_assignee: { sales: 1, support: 1 } })
        expect(app.data.requests[0]).toMatchObject({ id: req.id, order_id: orderId, kind: "cancel", status: "requested", reason: "Ordered by mistake", assigned_to: { key: "sales", display_name: "Sara" } })
        const mcp = await run(ai(), "orders.customer_requests.get", { request_id: req.id }, "mcp")
        expect(mcp).toMatchObject({ ok: true, data: { id: req.id, status: "requested", allowed_next: ["in_review", "accepted", "declined"] }, meta: { untrusted_content: true } })

        // orders.get / orders.list carry the additive summary.
        const got = await run(owner(), "orders.get", { id: orderId })
        expect(got.data).toMatchObject({ open_customer_requests: 1, customer_requests: [{ id: req.id, status: "requested", assigned_to: { key: "sales" } }] })
        const list = await run(ai(), "orders.list", {}, "mcp")
        expect(list.data.orders.find((o: any) => o.id === orderId)).toMatchObject({ open_customer_requests: 1 })
        expect(list.data.orders.find((o: any) => o.id === orderId).customer_requests[0].assigned_to.display_name).toBe("Sara")
        // Both per-page batches on one row: payment_summary (#130) and the customer requests summary.
        const ownerRow = (await run(owner(), "orders.list", {})).data.orders.find((o: any) => o.id === orderId)
        expect(ownerRow).toMatchObject({ open_customer_requests: 1, customer_requests: [{ id: req.id }] })
        expect(ownerRow).toHaveProperty("payment_summary")

        // AI reviews and adds an internal note; that does not clear the person's notification.
        const review = await run(ai(), "orders.customer_requests.update", { order_id: orderId, request_id: req.id, status: "in_review", note: "Customer asked twice; stock is still reserved" }, "mcp")
        expect(review).toMatchObject({ ok: true, data: { status: "in_review", already: false } })
        expect((await notifications(req.id))[0].requires_action).toBe(true)

        // A viewer cannot change it.
        expect(await run(viewer(), "orders.customer_requests.update", { order_id: orderId, request_id: req.id, note: "x" })).toMatchObject({ ok: false, error: { code: "tenant_forbidden" } })

        // AI cannot decide: it only creates an approval; nothing changes.
        const proposal = await run(ai(), "orders.customer_requests.decide", { order_id: orderId, request_id: req.id, decision: "accept", reason: "Customer changed their mind" }, "mcp")
        expect(proposal).toMatchObject({ ok: true, status: "pending_approval" })
        expect((await run(owner(), "orders.customer_requests.get", { request_id: req.id })).data.status).toBe("in_review")
        const [ord0] = await c.resolve(Modules.ORDER).listOrders({ id: orderId }, { select: ["id", "status"] })
        expect((ord0 as any).status).toBe("pending")

        // The shopper sees "in review", never the internal note or staff ids.
        const mine = await getOrder(c, customerId, orderId, tenantId)
        expect(mine.requests).toEqual([expect.objectContaining({ id: req.id, status: "in_review", open: true, status_label: { en: "In review", ar: "قيد المراجعة" } })])
        expect(mine.can_request_cancel).toBe(false)
        const [stored] = await c.resolve(Modules.ORDER).listOrders({ id: orderId }, { select: ["id", "metadata"] })
        const storeBody = JSON.stringify(redactStoreOrderBody({ order: stored }))
        for (const s of [JSON.stringify(mine), storeBody]) for (const secret of ["stock is still reserved", "apic_it_creq", OWNER, "sedra_customer_requests"]) expect(s).not.toContain(secret)
        expect(JSON.parse(storeBody).order.metadata).toMatchObject({ keep_me: "yes", customer_requests: [{ id: req.id, status: "in_review" }] })

        // A person approves: it runs as that person through orders.cancel; the order is canceled and the request resolved.
        const decided: any = await decideApproval(c, owner(), proposal.approval_id, "approve")
        expect(decided).toMatchObject({ status: "executed" })
        const [ord] = await c.resolve(Modules.ORDER).listOrders({ id: orderId }, { select: ["id", "status", "metadata"] })
        expect((ord as any).status).toBe("canceled")
        expect((ord as any).metadata.keep_me).toBe("yes")
        const after = (await run(owner(), "orders.customer_requests.get", { request_id: req.id })).data
        expect(after.status).toBe("resolved")
        expect(after.history.map((h: any) => [h.from, h.to, h.actor])).toEqual([
          [null, "requested", "customer"], ["requested", "in_review", "api_client:apic_it_creq"], ["in_review", "accepted", `user:${OWNER}`], ["accepted", "resolved", `user:${OWNER}`],
        ])
        expect(after.history[2].reason).toBe("Customer changed their mind")
        expect(after.notes).toEqual([expect.objectContaining({ actor: "api_client:apic_it_creq", text: "Customer asked twice; stock is still reserved" })])
        // The person acted: requires_action is cleared.
        rows = await notifications(req.id)
        expect(rows[0]).toMatchObject({ requires_action: false })
        expect(rows[0].action_resolved_at).toBeTruthy()

        // Audited: filing, each transition, the note and the orders.cancel run.
        const logs = await (c.resolve(AGENT_GOVERNANCE_MODULE) as any).listAuditLogs({ tenant_id: tenantId }, { take: 200 })
        const caps = logs.map((l: any) => l.capability)
        for (const cap of ["orders.customer_request.cancel", "orders.customer_request.in_review", "orders.customer_request.note", "orders.customer_request.accepted", "orders.customer_request.resolved", "orders.cancel", "orders.customer_requests.decide"]) expect(caps).toContain(cap)
        expect(logs.find((l: any) => l.capability === "orders.cancel" && l.status === "success")).toMatchObject({ actor_id: OWNER })

        // Closed: no longer open; the shopper sees "resolved".
        expect((await run(owner(), "orders.customer_requests.list", {})).data.requests.map((r: any) => r.id)).not.toContain(req.id)
        expect((await getOrder(c, customerId, orderId, tenantId)).requests[0]).toMatchObject({ status: "resolved", open: false })
      })

      it("existing stored requests appear; return: accept -> resolve by a person; invalid transitions refused", async () => {
        const c = getContainer()
        const open = await run(owner(), "orders.customer_requests.list", { kind: "return" })
        expect(open.data.requests).toEqual([expect.objectContaining({ id: "creq_legacyret01", order_id: order2Id, status: "requested", legacy_record: true, assigned_to: expect.objectContaining({ key: "support", display_name: "Maryam" }), history: [expect.objectContaining({ to: "requested", actor: "customer" })] })])

        const dry = await invoke(c, owner(), { capability: "orders.customer_requests.decide", tenant: tenantId, input: { order_id: order2Id, request_id: "creq_legacyret01", decision: "accept", reason: "Within 7 days" }, dry_run: true }, { channel: "app" }) as any
        expect(dry.data.preview).toMatchObject({ from: "requested", to: "accepted", money_movement: "none", customer_message: "none" })

        const acc = await run(owner(), "orders.customer_requests.decide", { order_id: order2Id, request_id: "creq_legacyret01", decision: "accept", reason: "Within 7 days" })
        expect(acc.data).toMatchObject({ status: "accepted", open: true, legacy_record: false })
        const bad = await run(owner(), "orders.customer_requests.decide", { order_id: order2Id, request_id: "creq_legacyret01", decision: "decline", reason: "changed my mind" })
        expect(bad).toMatchObject({ ok: false, error: { code: "conflict", details: { reason: "invalid_transition", current_status: "accepted", allowed_next: ["resolved"] } } })
        const res = await run(owner(), "orders.customer_requests.decide", { order_id: order2Id, request_id: "creq_legacyret01", decision: "resolve", reason: "Item received back, refund recorded" })
        expect(res.data.status).toBe("resolved")
        // The original shopper record is kept (id, reason, at); only status and updated_at change.
        const [o] = await c.resolve(Modules.ORDER).listOrders({ id: order2Id }, { select: ["id", "metadata"] })
        expect((o as any).metadata.customer_requests[0]).toMatchObject({ id: "creq_legacyret01", kind: "return", reason: "Too small", at: "2026-11-20T10:00:00.000Z", status: "resolved" })
        expect((o as any).metadata.sedra_customer_requests.creq_legacyret01.history).toHaveLength(3)
      })

      it("concurrent transitions and notes never lose each other", async () => {
        const c = getContainer()
        const req = await requestOnOrder(c, customerId, orderId, "cancel", "Race", tenantId)
        const calls = [
          ...Array.from({ length: 6 }, (_, i) => run(ai(), "orders.customer_requests.update", { order_id: orderId, request_id: req.id, note: `note ${i}` }, "mcp")),
          run(ai(), "orders.customer_requests.update", { order_id: orderId, request_id: req.id, status: "in_review" }, "mcp"),
          run(ai(), "orders.customer_requests.update", { order_id: orderId, request_id: req.id, status: "in_review" }, "mcp"),
        ]
        const res = await Promise.all(calls)
        expect(res.every((r) => r.ok)).toBe(true)
        const got = (await run(owner(), "orders.customer_requests.get", { request_id: req.id })).data
        expect(got.notes).toHaveLength(6)
        expect(got.history.filter((h: any) => h.to === "in_review")).toHaveLength(1)
      })

      it("another business cannot see or act on it; vendor seats see only their orders, without notes", async () => {
        const c = getContainer()
        const req = await requestOnOrder(c, customerId, orderId, "cancel", "Isolation", tenantId)
        await run(owner(), "orders.customer_requests.update", { order_id: orderId, request_id: req.id, note: "internal only" })
        const other = await provisionTenant(c, { handle: `creqother${Date.now()}`, name: "Other" })
        const foreign = { type: "user" as const, id: "user_it_other", scopes: "*" as const, platformAdmin: false, memberships: { [other.tenant.id]: "owner" as const } }
        expect(await run(foreign, "orders.customer_requests.get", { request_id: req.id }, "app", other.tenant.id)).toMatchObject({ ok: false, error: { code: "not_found" } })
        expect((await run(foreign, "orders.customer_requests.list", { status: "all" }, "app", other.tenant.id)).data.requests).toEqual([])
        expect(await run(foreign, "orders.customer_requests.decide", { order_id: orderId, request_id: req.id, decision: "decline", reason: "not mine" }, "app", other.tenant.id)).toMatchObject({ ok: false, error: { code: "not_found" } })
        // Not a member of this business at all.
        expect(await run(foreign, "orders.customer_requests.list", {})).toMatchObject({ ok: false, error: { code: "tenant_forbidden" } })

        await (c.resolve(MARKETPLACE_MODULE) as any).createVendorOrders({ tenant_id: tenantId, vendor_id: "ven_it_alpha", order_id: orderId, item_ids: [], currency_code: "bhd", subtotal: 0, commission: 0, payout: 0, status: "open" })
        const seat = (v: string) => ({ ...owner(), id: `user_it_${v}`, memberships: { [tenantId]: "manager" as const }, vendorScopes: { [tenantId]: v } })
        const alpha = await run(seat("ven_it_alpha"), "orders.customer_requests.list", { status: "all" })
        expect(alpha.data.requests.map((r: any) => r.id)).toEqual([req.id])
        expect(alpha.data.requests[0].notes).toEqual([])
        expect(JSON.stringify(alpha.data)).not.toContain(OWNER)
        const beta = await run(seat("ven_it_beta"), "orders.customer_requests.list", { status: "all" })
        expect(beta.data.requests).toEqual([])
        expect(await run(seat("ven_it_beta"), "orders.customer_requests.get", { request_id: req.id })).toMatchObject({ ok: false, error: { code: "not_found" } })
        // Vendor seats never decide or update (business decisions).
        expect(await run(seat("ven_it_alpha"), "orders.customer_requests.update", { order_id: orderId, request_id: req.id, status: "in_review" })).toMatchObject({ ok: false, error: { code: "forbidden" } })
      })

      it("an order canceled directly with orders.cancel resolves its open cancellation request", async () => {
        const c = getContainer()
        const req = await requestOnOrder(c, customerId, orderId, "cancel", "Please cancel", tenantId)
        const r = await run(owner(), "orders.cancel", { order_id: orderId, reason: "Customer asked by phone" })
        expect(r).toMatchObject({ ok: true, data: { status: "canceled", resolved_customer_requests: [req.id] } })
        expect((await getOrder(c, customerId, orderId, tenantId)).requests[0]).toMatchObject({ status: "resolved" })
      })
    })
  },
})
