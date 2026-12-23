import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules, generateJwtToken } from "@medusajs/framework/utils"
import { createOrderWorkflow, createShippingOptionsWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { OFFLINE_PROVIDER_ID, recordPayment, recordRefund } from "../../src/lib/foulad/offline-payments"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { emitOrderCancelled, emitPaymentRefunded } from "../../src/lib/foulad/erp/emit"
import { withOrderCreditLock } from "../../src/lib/foulad/order-credit-lock"
import { refundLockKey } from "../../src/lib/foulad/refund-lock"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { setRootContainer } from "../../src/lib/foulad/root-container"

jest.setTimeout(480 * 1000)

/**
 * Medusa's OWN order mutation routes take the canonical per-order credit lock (order-mutation-lock.ts), on real PostgreSQL over real HTTP,
 * on SYNTHETIC businesses and orders only (the offline provider; no gateway is contacted, nothing is delivered).
 *
 * Barrier tests: the test itself holds the #409 key (`withOrderCreditLock`, the helper every Sedra credit path uses), fires the stock route
 * as a platform administrator, asserts that it is still waiting (and changed nothing) after the barrier, then releases the key and asserts the
 * route completed. A route that did not take the lock would answer at once, so each of these fails against the code without the lock.
 * Race tests: Medusa's routes against a Sedra refund of the same order: refunded money never passes what was captured, the stored
 * non-failed credits never pass the invoice, and the other order or the other business is never blocked.
 *
 * This spec holds the lock through the same helper as production (one mechanism, one key). It does not import the middleware.
 */
const ON = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "", SEDRA_ERP_STANDALONE_REFUND: "1" } as NodeJS.ProcessEnv
const RUNS = Number(process.env.SEDRA_CREDIT_RUNS ?? 3)
const dec = (v: unknown) => Math.round(Number(v) * 1000)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const BARRIER_MS = 1500

medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("Medusa order mutation routes under the per-order credit lock (real PostgreSQL)", () => {
      const c = () => getContainer() as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const t: Record<string, any> = {}
      let adminToken = ""
      let n = 0
      const H = () => ({ headers: { authorization: `Bearer ${adminToken}` }, validateStatus: () => true })
      const post = (path: string, body: any = {}) => api.post(path, body, H() as any)

      const order = async (tenant: any) => {
        const { result } = await createOrderWorkflow(c()).run({ input: { region_id: tenant.region_id, sales_channel_id: tenant.sales_channel_id, currency_code: "bhd", status: "pending", items: [{ title: "Widget", quantity: 1, unit_price: 10, tax_lines: [{ code: "VAT", rate: 10, description: "VAT 10%" }] }] } as any })
        return result as any
      }
      /** A captured payment of an order (offline provider). `capture: false` leaves it authorized only. */
      const pay = async (orderId: string, id: string, amount: number, capture = true) => {
        const paymentSvc: any = c().resolve(Modules.PAYMENT)
        const link: any = c().resolve(ContainerRegistrationKeys.LINK)
        const [pc] = await paymentSvc.createPaymentCollections([{ currency_code: "bhd", amount }])
        await link.create({ [Modules.ORDER]: { order_id: orderId }, [Modules.PAYMENT]: { payment_collection_id: pc.id } })
        const raw = JSON.stringify({ value: String(amount), precision: 20 })
        await pg().raw(`insert into payment_session (id, currency_code, amount, raw_amount, provider_id, data, context, status, payment_collection_id, created_at, updated_at) values (?, 'bhd', ?, ?::jsonb, ?, '{}', '{}', 'authorized', ?, now(), now())`, [`payses_${id}`, amount, raw, OFFLINE_PROVIDER_ID, pc.id])
        await pg().raw(`insert into payment (id, amount, raw_amount, currency_code, provider_id, data, payment_collection_id, payment_session_id, captured_at, created_at, updated_at) values (?, ?, ?::jsonb, 'bhd', ?, '{}'::jsonb, ?, ?, ${capture ? "now()" : "null"}, now(), now())`, [id, amount, raw, OFFLINE_PROVIDER_ID, pc.id, `payses_${id}`])
        if (capture) await pg().raw(`insert into capture (id, amount, raw_amount, payment_id, created_by, created_at, updated_at) values (?, ?, ?::jsonb, ?, 'user_x', now(), now())`, [`capt_${id}`, amount, raw, id])
        return pc.id as string
      }
      const refundedOn = async (paymentId: string) => dec((await pg().raw(`select coalesce(sum(amount), 0)::text as s from refund where payment_id = ? and deleted_at is null`, [paymentId])).rows[0].s)
      const capturedOn = async (paymentId: string) => dec((await pg().raw(`select coalesce(sum(amount), 0)::text as s from capture where payment_id = ? and deleted_at is null`, [paymentId])).rows[0].s)
      const statusOf = async (orderId: string) => (await pg().raw(`select status from "order" where id = ?`, [orderId])).rows[0].status as string
      const owner = (tenant: any) => ({ type: "user" as const, id: `user_om_${tenant.tenant.id}`, scopes: "*" as const, platformAdmin: false, memberships: { [tenant.tenant.id]: "owner" as const } })
      const ctx = (tenant: any): any => ({ container: c(), actor: owner(tenant), tenantId: tenant.tenant.id, channel: "app", requestId: `req_om${++n}`, idempotencyKey: `idem-om-${n}`, approvedExecution: null })

      /** Holds the #409 key of an order (and optional extra keys) through the production helper until `release()`. A failing test still releases (afterEach). */
      const open: Array<() => Promise<void>> = []
      afterEach(async () => { for (const r of open.splice(0)) await r() })
      const holdKeys = async (tenantId: string, orderIds: string[], extraKeys: string[] = []) => {
        let release!: () => void
        const gate = new Promise<void>((r) => { release = r })
        let acquired = false
        const done = withOrderCreditLock(c(), tenantId, orderIds, async () => { acquired = true; await gate }, { extraKeys, waitMs: 20000 })
        for (let i = 0; i < 100 && !acquired; i++) await sleep(50)
        const rel = async () => { release(); await done.catch(() => {}) }
        open.push(rel)
        expect(acquired).toBe(true)
        return { release: rel }
      }
      const hold = (tenant: any, orderId: string, extraKeys: string[] = []) => holdKeys(tenant.tenant.id, [orderId], extraKeys)
      const PENDING = Symbol("pending")
      const settledWithin = (p: Promise<any>, ms: number) => Promise.race([p, sleep(ms).then(() => PENDING)])

      /** The barrier protocol: fire while the key is held; still waiting after BARRIER_MS (and `unchanged()` holds); completes after release. */
      const barrier = async (tenant: any, orderId: string, extraKeys: string[], fire: () => Promise<any>, unchanged: () => Promise<void>) => {
        const h = await hold(tenant, orderId, extraKeys)
        const req = fire()
        expect(await settledWithin(req, BARRIER_MS)).toBe(PENDING)
        await unchanged()
        await h.release()
        const res = await req
        expect(res.status).toBeLessThan(500)
        return res
      }

      /** A placed order of 2 delivered units of one line (so a plain public return request is valid), and everything a return request writes to it. */
      let returnOptionId = ""
      // The order's own signed-in customer: a public return request needs none here, but a stacked change that authenticates the route (store-return-security) does,
      // and the same requests must lock either way.
      let shopper = { id: "", token: "" }
      const storeHeaders = (tenant: any) => ({ headers: { "x-publishable-api-key": tenant.publishable_key, ...(shopper.token ? { authorization: `Bearer ${shopper.token}` } : {}) }, validateStatus: () => true }) as any
      const returnable = async (tenant: any) => {
        const { result } = await createOrderWorkflow(c()).run({ input: { region_id: tenant.region_id, sales_channel_id: tenant.sales_channel_id, currency_code: "bhd", status: "pending", email: "om@example.com", customer_id: shopper.id, items: [{ title: "Widget", quantity: 2, unit_price: 10, tax_lines: [{ code: "VAT", rate: 10, description: "VAT 10%" }] }] } as any })
        const o: any = result
        const raw = JSON.stringify({ value: "2", precision: 20 })
        await pg().raw(`update order_item set fulfilled_quantity = 2, raw_fulfilled_quantity = ?::jsonb, shipped_quantity = 2, raw_shipped_quantity = ?::jsonb, delivered_quantity = 2, raw_delivered_quantity = ?::jsonb where item_id = ?`, [raw, raw, raw, o.items[0].id])
        return { id: o.id as string, item: o.items[0].id as string }
      }
      const returnBody = (o: { id: string; item: string }, quantity = 1) => ({ order_id: o.id, items: [{ id: o.item, quantity }], return_shipping: { option_id: returnOptionId } })
      const orderState = async (orderId: string) => {
        const n = async (sql: string) => Number((await pg().raw(sql, [orderId])).rows[0].n)
        const { data: [ord] } = await (c().resolve(ContainerRegistrationKeys.QUERY) as any).graph({ entity: "order", fields: ["id", "total", "items.id", "shipping_methods.id"], filters: { id: orderId } })
        return {
          total: String(ord.total),
          items: ord.items.length,
          shipping_methods: ord.shipping_methods.length,
          returns: await n(`select count(*) as n from "return" where order_id = ? and deleted_at is null`),
          changes: await n(`select count(*) as n from order_change where order_id = ? and deleted_at is null`),
          change_actions: await n(`select count(*) as n from order_change_action where order_id = ? and deleted_at is null`),
        }
      }

      beforeAll(async () => {
        setRootContainer(c())
        for (const h of ["a", "b"]) {
          t[h] = await provisionTenant(c(), { handle: `order-mut-${h}`, name: `order-mut-${h}` })
          await ensureErpBusiness(c(), t[h].tenant.id, { booksStartAt: new Date(Date.now() - 864e5) })
          await setErpProvisioningState(c(), t[h].tenant.id, "ready")
        }
        const { rows: [so] } = await pg().raw(`select service_zone_id, shipping_profile_id from shipping_option where deleted_at is null and shipping_option_type_id in (select id from shipping_option_type where code like 'order-mut-a-%') limit 1`)
        const { result: opts } = await createShippingOptionsWorkflow(c()).run({
          input: [{ name: "Return", price_type: "flat", provider_id: "manual_manual", service_zone_id: so.service_zone_id, shipping_profile_id: so.shipping_profile_id, type: { label: "Return", description: "Return", code: "order-mut-a-return" }, prices: [{ currency_code: "bhd", amount: 1 }, { region_id: t.a.region_id, amount: 1 }], rules: [{ attribute: "enabled_in_store", value: "true", operator: "eq" }, { attribute: "is_return", value: "true", operator: "eq" }] }] as any,
        })
        returnOptionId = (opts as any)[0].id
        const [cu] = await c().resolve(Modules.CUSTOMER).createCustomers([{ email: `om-shopper-${Date.now()}@example.com`, first_name: "om", has_account: true }])
        const [ai] = await c().resolve(Modules.AUTH).createAuthIdentities([{ provider_identities: [{ provider: "sedra_email", entity_id: cu.email, user_metadata: { email: cu.email, email_verified: true } }], app_metadata: { customer_id: cu.id } }] as any)
        shopper = { id: cu.id, token: generateJwtToken({ actor_id: cu.id, actor_type: "customer", auth_identity_id: ai.id, app_metadata: { customer_id: cu.id } }, { secret: ((c().resolve(ContainerRegistrationKeys.CONFIG_MODULE) as any).projectConfig.http.jwtSecret as string), expiresIn: "2h" } as any) }
        const [u] = await c().resolve(Modules.USER).createUsers([{ email: `om-admin-${Date.now()}@example.com` }])
        await (c().resolve(TENANT_MODULE) as any).createPlatformAdmins({ user_id: u.id })
        const { http } = (c().resolve(ContainerRegistrationKeys.CONFIG_MODULE) as any).projectConfig
        adminToken = generateJwtToken({ actor_id: u.id, actor_type: "user", auth_identity_id: "", app_metadata: { user_id: u.id } }, { secret: http.jwtSecret!, expiresIn: "2h" } as any)
      })

      it("baseline without a holder: the stock routes answer as before (cancel refunds what is captured; refund and capture work)", async () => {
        const o = await order(t.a)
        await pay(o.id, "pay_base_1", 11)
        const r = await post(`/admin/payments/pay_base_1/refund`, { amount: 4 })
        expect([r.status, r.data?.message]).toEqual([200, undefined])
        expect(await refundedOn("pay_base_1")).toBe(4000)
        const cancel = await post(`/admin/orders/${o.id}/cancel`)
        expect([cancel.status, cancel.data?.message]).toEqual([200, undefined])
        expect(await statusOf(o.id)).toBe("canceled")
        expect(await refundedOn("pay_base_1")).toBe(11000)
      })

      it("barrier: POST /admin/orders/:id/cancel waits for the order's credit lock, changes nothing meanwhile, then cancels and refunds once", async () => {
        const o = await order(t.a)
        await pay(o.id, "pay_b_cancel", 11)
        await barrier(t.a, o.id, [], () => post(`/admin/orders/${o.id}/cancel`), async () => {
          expect(await statusOf(o.id)).toBe("pending")
          expect(await refundedOn("pay_b_cancel")).toBe(0)
        })
        expect(await statusOf(o.id)).toBe("canceled")
        expect(await refundedOn("pay_b_cancel")).toBe(11000)
      })

      it("barrier: POST /admin/payments/:id/refund waits for the order lock, then refunds once", async () => {
        const o = await order(t.a)
        await pay(o.id, "pay_b_refund", 11)
        await barrier(t.a, o.id, [], () => post(`/admin/payments/pay_b_refund/refund`, { amount: 5 }), async () => { expect(await refundedOn("pay_b_refund")).toBe(0) })
        expect(await refundedOn("pay_b_refund")).toBe(5000)
      })

      it("barrier: the payment's own refund key (taken by orders.refund and every offline refund) also holds the Medusa refund and capture routes", async () => {
        const o = await order(t.a)
        await pay(o.id, "pay_b_key", 11)
        // Only the per-payment key is held (a path that holds it and no order key, such as an old offline refund): the route must wait for it too.
        const h = await holdKeys(t.a.tenant.id, [], [refundLockKey("pay_b_key")])
        const req = post(`/admin/payments/pay_b_key/refund`, { amount: 3 })
        expect(await settledWithin(req, BARRIER_MS)).toBe(PENDING)
        expect(await refundedOn("pay_b_key")).toBe(0)
        await h.release()
        expect((await req).status).toBe(200)
        expect(await refundedOn("pay_b_key")).toBe(3000)
      })

      it("barrier: POST /admin/payments/:id/capture waits for the order lock, then captures", async () => {
        const o = await order(t.a)
        await pay(o.id, "pay_b_capture", 11, false)
        await barrier(t.a, o.id, [], () => post(`/admin/payments/pay_b_capture/capture`, { amount: 11 }), async () => { expect(await capturedOn("pay_b_capture")).toBe(0) })
        expect(await capturedOn("pay_b_capture")).toBe(11000)
      })

      it("barrier: POST /admin/payment-collections/:id/mark-as-paid waits for the order lock", async () => {
        const o = await order(t.a)
        const pcId = (await c().resolve(Modules.PAYMENT).createPaymentCollections([{ currency_code: "bhd", amount: 11 }]))[0].id
        await c().resolve(ContainerRegistrationKeys.LINK).create({ [Modules.ORDER]: { order_id: o.id }, [Modules.PAYMENT]: { payment_collection_id: pcId } })
        await barrier(t.a, o.id, [], () => post(`/admin/payment-collections/${pcId}/mark-as-paid`, { order_id: o.id }), async () => {
          expect(Number((await pg().raw(`select count(*)::text as c from payment where payment_collection_id = ?`, [pcId])).rows[0].c)).toBe(0)
        })
      })

      it("barrier: POST /admin/orders/:id/credit-lines and /admin/order-edits/:id/confirm wait for the order lock", async () => {
        const o = await order(t.a)
        for (const [path, body] of [[`/admin/orders/${o.id}/credit-lines`, { amount: -1, reference: "order", reference_id: o.id }], [`/admin/order-edits/${o.id}/confirm`, {}]] as const) {
          const h = await hold(t.a, o.id)
          const req = post(path, body)
          expect([path, await settledWithin(req, BARRIER_MS)]).toEqual([path, PENDING])
          await h.release()
          expect((await req).status).toBeLessThan(500) // the stock route answers its own validation (no pending difference / no active edit)
        }
      })

      it("barrier: a return, a claim and an exchange of the order are committed/received only after the order lock is free", async () => {
        const o = await order(t.a)
        const orderSvc: any = c().resolve(Modules.ORDER)
        const [ret] = await orderSvc.createReturns([{ order_id: o.id, status: "requested", items: [] }])
        const [claim] = await orderSvc.createOrderClaims([{ order_id: o.id, type: "replace", status: "pending" }]).catch(() => [null])
        const [exch] = await orderSvc.createOrderExchanges([{ order_id: o.id, status: "pending" }]).catch(() => [null])
        const targets: Array<[string, string]> = [[`/admin/returns/${ret.id}/receive/confirm`, "return receive"], [`/admin/returns/${ret.id}/request`, "return request"]]
        if (claim) targets.push([`/admin/claims/${claim.id}/request`, "claim"])
        if (exch) targets.push([`/admin/exchanges/${exch.id}/request`, "exchange"])
        expect(targets.length).toBe(4)
        for (const [path, name] of targets) {
          const h = await hold(t.a, o.id)
          const req = post(path)
          expect([name, await settledWithin(req, BARRIER_MS)]).toEqual([name, PENDING])
          await h.release()
          expect((await req).status).toBeLessThan(500)
        }
      })

      it("barrier: the Sedra offline capture (payments.record on an order) waits for the order lock, then captures once", async () => {
        const o = await order(t.a)
        const captures = async () => Number((await pg().raw(`select count(*)::text as c from capture cp join payment p on p.id = cp.payment_id join order_payment_collection opc on opc.payment_collection_id = p.payment_collection_id where opc.order_id = ?`, [o.id])).rows[0].c)
        const h = await hold(t.a, o.id)
        const req = recordPayment(ctx(t.a), { target: { type: "order", id: o.id }, amount: 5, method: "cash_in_store", note: "cash", idempotency_key: `om-rec-${++n}` }).then((x) => ({ ok: true, x }), (e: any) => ({ ok: false, e }))
        expect(await settledWithin(req, BARRIER_MS)).toBe(PENDING)
        expect(await captures()).toBe(0)
        await h.release()
        const r: any = await req
        expect([r.ok, r.e?.message]).toEqual([true, undefined])
        expect(await captures()).toBe(1)
      })

      it("a wait over the 4 s bound is a retryable 409 refund_in_progress and the stock route changed nothing", async () => {
        const o = await order(t.a)
        await pay(o.id, "pay_b_timeout", 11)
        const h = await hold(t.a, o.id)
        const r = await post(`/admin/orders/${o.id}/cancel`)
        expect([r.status, r.data?.error?.details?.reason, r.data?.error?.details?.retryable]).toEqual([409, "refund_in_progress", true])
        expect(await statusOf(o.id)).toBe("pending")
        expect(await refundedOn("pay_b_timeout")).toBe(0)
        await h.release()
        expect((await post(`/admin/orders/${o.id}/cancel`)).status).toBe(200)
      })

      it("baseline: a plain POST /store/returns without a holder works and writes one return request", async () => {
        const o = await returnable(t.a)
        const before = await orderState(o.id)
        const r = await api.post("/store/returns", returnBody(o), storeHeaders(t.a))
        expect([r.status, r.data?.message]).toEqual([200, undefined])
        const after = await orderState(o.id)
        expect([after.returns, after.changes]).toEqual([before.returns + 1, before.changes + 1])
      })

      it("barrier: a PLAIN POST /store/returns (no receive_now) waits for the order's credit lock, writes nothing meanwhile, then commits once", async () => {
        const o = await returnable(t.a)
        const before = await orderState(o.id)
        const h = await hold(t.a, o.id)
        const req = api.post("/store/returns", returnBody(o), storeHeaders(t.a))
        expect(await settledWithin(req, BARRIER_MS)).toBe(PENDING)
        expect(await orderState(o.id)).toEqual(before) // nothing written (order, total, items, shipping methods, change, actions) while the key is held
        await h.release()
        const r = await req
        expect([r.status, r.data?.message]).toEqual([200, undefined])
        const after = await orderState(o.id)
        expect([after.returns, after.changes]).toEqual([before.returns + 1, before.changes + 1])
      })

      it("a plain POST /store/returns that waits over the 4 s bound is a retryable 409 refund_in_progress and changed nothing", async () => {
        const o = await returnable(t.a)
        const before = await orderState(o.id)
        const h = await hold(t.a, o.id)
        const r = await api.post("/store/returns", returnBody(o), storeHeaders(t.a))
        expect([r.status, r.data?.error?.details?.reason, r.data?.error?.details?.retryable]).toEqual([409, "refund_in_progress", true])
        expect(await orderState(o.id)).toEqual(before)
        await h.release()
        expect((await api.post("/store/returns", returnBody(o), storeHeaders(t.a))).status).toBe(200)
      })

      it("receive_now stays refused first (403 receive_not_allowed, before the lock): it does not even wait for a held key", async () => {
        const o = await returnable(t.a)
        const h = await hold(t.a, o.id)
        const r = await settledWithin(api.post("/store/returns", { ...returnBody(o, 2), receive_now: true }, storeHeaders(t.a)), 3000)
        await h.release()
        expect(r).not.toBe(PENDING)
        expect([(r as any).status, (r as any).data?.error?.details?.reason]).toEqual([403, "receive_not_allowed"])
      })

      it("concurrency (Guardian's finding): 3 concurrent plain return requests on ONE order are serialised by the lock: exactly one commits (one return, one order change, no duplicated items)", async () => {
        for (let k = 0; k < RUNS; k++) {
          const o = await returnable(t.a)
          const before = await orderState(o.id)
          const results = await Promise.all([0, 1, 2].map(() => api.post("/store/returns", returnBody(o, 2), storeHeaders(t.a))))
          const ok = results.filter((r) => r.status === 200)
          const after = await orderState(o.id)
          // One request returns the whole line (2 of 2); the others are refused by Medusa once the first is committed (never a 5xx), or by the wait bound (409).
          expect(results.map((r) => r.status).filter((s) => s !== 200 && s !== 400 && s !== 409 && s !== 404)).toEqual([])
          expect(ok).toHaveLength(1)
          expect([after.items, after.returns, after.changes]).toEqual([before.items, before.returns + 1, before.changes + 1])
          // Not asserted here: Medusa adds the return shipping method BEFORE it validates the quantities, so a REFUSED request still leaves a shipping
          // method on the order (and moves its total). That is blocker 4 of the store-return security PR (#423), which validates before any write and
          // asserts the totals; this PR is only the serialisation: one winner, one return, one order change.
        }
      })

      it("barrier: POST /admin/workflows-executions/cancel-order/run is REFUSED (403 workflow_execution_not_allowed) with the order key held, and after it: the order is never cancelled", async () => {
        const o = await order(t.a)
        await pay(o.id, "pay_wf_cancel", 11)
        const h = await hold(t.a, o.id)
        for (const [path, body] of [
          [`/admin/workflows-executions/cancel-order/run`, { input: { order_id: o.id } }],
          [`/admin/workflows-executions/cancel-order/run`, { transaction_id: "tx_om_1", input: { order_id: o.id } }],
          [`/admin/workflows-executions/capture-payment-workflow/run`, { input: { payment_id: "pay_wf_cancel", amount: 1 } }],
          [`/admin/workflows-executions/cancel-order/steps/success`, { transaction_id: "tx_om_1", step_id: "x", response: {} }],
          [`/admin/workflows-executions/cancel-order/steps/failure`, { transaction_id: "tx_om_1", step_id: "x", response: {} }],
        ] as Array<[string, any]>) {
          const r = await settledWithin(post(path, body), 3000)
          expect([path, r]).not.toEqual([path, PENDING]) // answered at once: refused, not queued behind the lock
          expect([path, (r as any).status, (r as any).data?.error?.details?.reason]).toEqual([path, 403, "workflow_execution_not_allowed"])
        }
        expect(await statusOf(o.id)).toBe("pending")
        expect(await refundedOn("pay_wf_cancel")).toBe(0)
        await h.release()
        // Released: still refused (the refusal is not a lock wait), and still nothing changed.
        const again = await post(`/admin/workflows-executions/cancel-order/run`, { input: { order_id: o.id } })
        expect([again.status, again.data?.error?.details?.reason]).toEqual([403, "workflow_execution_not_allowed"])
        expect(await statusOf(o.id)).toBe("pending")
        expect(await refundedOn("pay_wf_cancel")).toBe(0)
      })

      it("the workflow execution READ routes are untouched (GET lists answer 200)", async () => {
        const r = await api.get("/admin/workflows-executions", H() as any)
        expect(r.status).toBe(200)
      })

      it("another order of the same business and the same order id's namesake in another business are never blocked", async () => {
        const a1 = await order(t.a), a2 = await order(t.a), b1 = await order(t.b)
        await pay(a2.id, "pay_iso_a2", 11); await pay(b1.id, "pay_iso_b1", 11)
        const h = await hold(t.a, a1.id)
        const r2 = await settledWithin(post(`/admin/payments/pay_iso_a2/refund`, { amount: 1 }), 8000)
        const r3 = await settledWithin(post(`/admin/payments/pay_iso_b1/refund`, { amount: 1 }), 8000)
        await h.release()
        expect(r2).not.toBe(PENDING); expect((r2 as any).status).toBe(200)
        expect(r3).not.toBe(PENDING); expect((r3 as any).status).toBe(200)
        // The tenant is in the key: holding business B's key of an order does not hold business A's same order id.
        const hb = await hold(t.b, a1.id)
        const r4 = await settledWithin(post(`/admin/orders/${a1.id}/cancel`), 8000)
        await hb.release()
        expect(r4).not.toBe(PENDING)
      })

      it(`race, ${RUNS} fresh orders: Medusa's refund route, a Sedra offline refund and the ERP emitters of ONE payment never refund more than was captured, nor credit more than the invoice`, async () => {
        for (let k = 0; k < RUNS; k++) {
          const o = await order(t.a)
          await pay(o.id, `pay_r1_${k}`, 11)
          const sedra = () => recordRefund(ctx(t.a), { target: { type: "order", id: o.id }, amount: 6.6, method: "cash_in_store", note: "cash returned", idempotency_key: `om-r1-${k}-${++n}` }).then((x) => ({ ok: true, x }), (e: any) => ({ ok: false, reason: e?.details?.reason }))
          const admin = (amount: number) => post(`/admin/payments/pay_r1_${k}/refund`, { amount }).then((r) => ({ ok: r.status === 200, status: r.status, reason: r.data?.error?.details?.reason ?? r.data?.message }))
          const res = await Promise.all([sedra(), admin(6.6), sedra(), admin(6.6), admin(6.6)])
          // 6.600 fits an 11.000 payment once: exactly one of the five wins, whichever path it came from; the others are refused cleanly (never a 5xx).
          expect(res.filter((x) => x.ok)).toHaveLength(1)
          for (const x of res.filter((y: any) => !y.ok)) expect([409, 400, undefined]).toContain((x as any).status)
          expect(await refundedOn(`pay_r1_${k}`)).toBe(6600)
          await Promise.all([emitPaymentRefunded(c(), `pay_r1_${k}`, null, ON), emitPaymentRefunded(c(), `pay_r1_${k}`, null, ON)])
          const { rows } = await pg().raw(`select payload, status from foulad_erp_outbox where tenant_id = ? and payload->>'order_id' = ? and type = 'payment.refunded' and status not in ('failed_permanent','skipped') and deleted_at is null`, [t.a.tenant.id, o.id])
          expect(rows.reduce((s: number, r: any) => s + (r.payload?.invoice_ref ? dec(r.payload.amount) : 0), 0)).toBeLessThanOrEqual(11000)
        }
      })

      it(`race, ${RUNS} fresh orders: Medusa's cancel route against a Sedra offline refund and the cancellation credit event: refunds total exactly the captured amount, one credit of the invoice`, async () => {
        for (let k = 0; k < RUNS; k++) {
          const o = await order(t.a)
          await pay(o.id, `pay_r2_${k}`, 11)
          const sedra = () => recordRefund(ctx(t.a), { target: { type: "order", id: o.id }, amount: 6.6, method: "cash_in_store", note: "cash returned", idempotency_key: `om-r2-${k}-${++n}` }).then((x) => ({ ok: true }), (e: any) => ({ ok: false, reason: e?.details?.reason }))
          const cancel = () => post(`/admin/orders/${o.id}/cancel`).then((r) => ({ ok: r.status === 200, status: r.status, reason: r.data?.error?.details?.reason }))
          const res = await Promise.all([sedra(), cancel(), sedra(), cancel()])
          // Never a server error from the interleaving; the order ends cancelled (exactly one cancel wins, the other is refused: already canceled).
          for (const x of res) expect((x as any).status ?? 200).toBeLessThan(500)
          expect(res.filter((x: any) => x.status === 200)).toHaveLength(1)
          expect(await statusOf(o.id)).toBe("canceled")
          const refunded = await refundedOn(`pay_r2_${k}`)
          expect(refunded).toBeLessThanOrEqual(11000)
          // Either the cancel refunded the whole 11.000 (the Sedra refund came after, or was refused), or the Sedra refund came first and the cancel refunded the rest.
          expect(refunded === 11000 || (refunded === 6600 && res.some((x: any) => x.ok === false && x.status === undefined))).toBe(true)
          await Promise.all([emitOrderCancelled(c(), o.id, null, ON), emitPaymentRefunded(c(), `pay_r2_${k}`, null, ON)])
          const { rows } = await pg().raw(`select type, payload, status from foulad_erp_outbox where tenant_id = ? and payload->>'order_id' = ? and status not in ('failed_permanent','skipped') and deleted_at is null`, [t.a.tenant.id, o.id])
          const credit = rows.filter((r: any) => r.type === "payment.refunded" && r.payload?.invoice_ref).reduce((s: number, r: any) => s + dec(r.payload.amount), 0) + (rows.some((r: any) => r.type === "order.cancelled") ? 11000 : 0)
          expect(credit).toBeLessThanOrEqual(11000)
        }
      })
    })
  },
})
