import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules, generateJwtToken } from "@medusajs/framework/utils"
import { createOrderWorkflow } from "@medusajs/medusa/core-flows"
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

      beforeAll(async () => {
        setRootContainer(c())
        for (const h of ["a", "b"]) {
          t[h] = await provisionTenant(c(), { handle: `order-mut-${h}`, name: `order-mut-${h}` })
          await ensureErpBusiness(c(), t[h].tenant.id, { booksStartAt: new Date(Date.now() - 864e5) })
          await setErpProvisioningState(c(), t[h].tenant.id, "ready")
        }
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

      it("barrier: POST /store/returns with receive_now waits for the order lock; without receive_now it is not held", async () => {
        const o = await order(t.a)
        const [pk] = await c().resolve(Modules.API_KEY).createApiKeys([{ title: "om", type: "publishable", created_by: "it" }])
        const store = { headers: { "x-publishable-api-key": pk.token }, validateStatus: () => true }
        const body = (receive_now: boolean) => ({ order_id: o.id, items: [{ id: "ordli_x", quantity: 1 }], return_shipping: { option_id: "so_x" }, receive_now })
        const h = await hold(t.a, o.id)
        const held = api.post("/store/returns", body(true), store as any)
        expect(await settledWithin(held, BARRIER_MS)).toBe(PENDING)
        const free = await settledWithin(api.post("/store/returns", body(false), store as any), 8000)
        expect(free).not.toBe(PENDING) // the request without receive_now answered (its own validation) while the key was held
        await h.release()
        expect((await held).status).toBeLessThan(500)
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
