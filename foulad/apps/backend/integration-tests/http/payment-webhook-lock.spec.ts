import crypto from "crypto"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules, PaymentWebhookEvents } from "@medusajs/framework/utils"
import { createOrderWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { withOrderCreditLock } from "../../src/lib/foulad/order-credit-lock"
import { refundLockKey } from "../../src/lib/foulad/refund-lock"
import { invoke as invokeCapability } from "../../src/lib/foulad/pipeline"
import { setRootContainer } from "../../src/lib/foulad/root-container"
import paymentWebhookLocked from "../../src/subscribers/payment-webhook-locked"

jest.setTimeout(480 * 1000)

/**
 * Inbound payment webhooks take the canonical per-order and per-payment locks AFTER the provider validated the signature
 * (payment-webhook-lock.ts, subscribers/payment-webhook-locked.ts), on real PostgreSQL, on SYNTHETIC businesses and orders only.
 *
 * The webhook is a genuinely signed notification of the Sedra sandbox provider (pp_sedra_sandbox: HMAC-SHA256 of the raw body with
 * SANDBOX_PAYMENT_WEBHOOK_SECRET, header x-foulad-sandbox-signature), delivered to the production subscriber with the same event the
 * stock route enqueues (raw body as the event bus serializes it). The real provider validates it, the real processPaymentWorkflow runs.
 * Barrier tests: the test holds the #409 key through the production helper; the webhook must stay pending and change nothing until the
 * key is released. Nothing contacts a real provider; the merchant gateways (Tap, CrediMax) use the same subscriber and are covered at
 * unit level (their provider calls need live credentials).
 */
const SECRET = () => process.env.SANDBOX_PAYMENT_WEBHOOK_SECRET as string
const RUNS = Number(process.env.SEDRA_CREDIT_RUNS ?? 3)
const dec = (v: unknown) => Math.round(Number(v) * 1000)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const BARRIER_MS = 1500
const PENDING = Symbol("pending")
const settledWithin = (p: Promise<any>, ms: number) => Promise.race([p, sleep(ms).then(() => PENDING)])

medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("payment webhooks under the per-order credit lock (real PostgreSQL)", () => {
      const c = () => getContainer() as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const t: Record<string, any> = {}
      let n = 0

      const order = async (tenant: any) => {
        const { result } = await createOrderWorkflow(c()).run({ input: { region_id: tenant.region_id, sales_channel_id: tenant.sales_channel_id, currency_code: "bhd", status: "pending", items: [{ title: "Widget", quantity: 1, unit_price: 10, tax_lines: [{ code: "VAT", rate: 10, description: "VAT 10%" }] }] } as any })
        return result as any
      }
      /**
       * A sandbox payment of an order: session `payses_<id>`; `payment: true` adds the authorized, uncaptured payment `<id>` (what a vending or
       * deferred-capture checkout leaves); otherwise only the pending session exists (the first authorize creates the payment).
       */
      const sandbox = async (orderId: string, id: string, amount: number, payment = true) => {
        const paymentSvc: any = c().resolve(Modules.PAYMENT)
        const link: any = c().resolve(ContainerRegistrationKeys.LINK)
        const [pc] = await paymentSvc.createPaymentCollections([{ currency_code: "bhd", amount }])
        await link.create({ [Modules.ORDER]: { order_id: orderId }, [Modules.PAYMENT]: { payment_collection_id: pc.id } })
        const raw = JSON.stringify({ value: String(amount), precision: 20 })
        const data = JSON.stringify({ state: "authorized", capture: "manual", amount })
        await pg().raw(`insert into payment_session (id, currency_code, amount, raw_amount, provider_id, data, context, status, payment_collection_id, created_at, updated_at) values (?, 'bhd', ?, ?::jsonb, 'pp_sedra_sandbox', ?::jsonb, '{}', ?, ?, now(), now())`, [`payses_${id}`, amount, raw, data, payment ? "authorized" : "pending", pc.id])
        if (payment) await pg().raw(`insert into payment (id, amount, raw_amount, currency_code, provider_id, data, payment_collection_id, payment_session_id, captured_at, created_at, updated_at) values (?, ?, ?::jsonb, 'bhd', 'pp_sedra_sandbox', ?::jsonb, ?, ?, null, now(), now())`, [id, amount, raw, data, pc.id, `payses_${id}`])
        return `payses_${id}`
      }
      const capturedOn = async (paymentId: string) => dec((await pg().raw(`select coalesce(sum(amount), 0)::text as s from capture where payment_id = ? and deleted_at is null`, [paymentId])).rows[0].s)
      const refundedOn = async (paymentId: string) => dec((await pg().raw(`select coalesce(sum(amount), 0)::text as s from refund where payment_id = ? and deleted_at is null`, [paymentId])).rows[0].s)
      const paymentsOfSession = async (sessionId: string) => Number((await pg().raw(`select count(*)::text as c from payment where payment_session_id = ? and deleted_at is null`, [sessionId])).rows[0].c)
      const capturedAt = async (paymentId: string) => (await pg().raw(`select captured_at, canceled_at from payment where id = ?`, [paymentId])).rows[0]
      const statusOf = async (orderId: string) => (await pg().raw(`select status from "order" where id = ?`, [orderId])).rows[0].status as string
      const owner = (tenant: any) => ({ type: "user" as const, id: `user_wh_${tenant.tenant.id}`, scopes: "*" as const, platformAdmin: false, memberships: { [tenant.tenant.id]: "owner" as const } })

      /** The notification the provider would send, signed with the real scheme. */
      const signed = (type: string, sessionId: string, amount: number, secret = SECRET()) => {
        const body = { type, session_id: sessionId, amount }
        const raw = JSON.stringify(body)
        return { body, raw, sig: crypto.createHmac("sha256", secret).update(raw).digest("hex") }
      }
      /** Delivers it to the production subscriber exactly as the event bus would (raw body serialized as {type:"Buffer"}). */
      const deliver = (w: { body: any; raw: string; sig: string }, provider = "sedra_sandbox") =>
        paymentWebhookLocked({ event: { name: PaymentWebhookEvents.WebhookReceived, data: { provider, payload: { data: w.body, rawData: { type: "Buffer", data: [...Buffer.from(w.raw)] }, headers: { "x-foulad-sandbox-signature": w.sig } } } }, container: c() } as any)
      const settle = (p: Promise<any>) => p.then((x) => ({ ok: true, x }), (e: any) => ({ ok: false, reason: e?.details?.reason ?? e?.message ?? String(e) }))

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

      beforeAll(async () => {
        setRootContainer(c())
        for (const h of ["a", "b"]) t[h] = await provisionTenant(c(), { handle: `webhook-lock-${h}`, name: `webhook-lock-${h}` })
      })

      it("baseline without a holder: a signed capture webhook captures the payment once; a replay changes nothing more", async () => {
        const o = await order(t.a)
        const s = await sandbox(o.id, "pay_wh_base", 11)
        const w = signed("payment.captured", s, 11)
        await deliver(w)
        expect(await capturedOn("pay_wh_base")).toBe(11000)
        expect((await capturedAt("pay_wh_base")).captured_at).toBeTruthy()
        const replay = await settle(deliver(w))
        expect(await capturedOn("pay_wh_base")).toBe(11000)
        expect(replay.ok || /captur/i.test(String((replay as any).reason))).toBe(true) // idempotent, or Medusa's own "already captured" refusal: never a second capture
      })

      it("barrier: a signed capture webhook waits for the order's credit lock, changes nothing meanwhile, then captures once", async () => {
        const o = await order(t.a)
        const s = await sandbox(o.id, "pay_wh_cap", 11)
        const h = await hold(t.a, o.id)
        const req = settle(deliver(signed("payment.captured", s, 11)))
        expect(await settledWithin(req, BARRIER_MS)).toBe(PENDING)
        expect(await capturedOn("pay_wh_cap")).toBe(0)
        expect((await capturedAt("pay_wh_cap")).captured_at).toBeNull()
        await h.release()
        expect((await req).ok).toBe(true)
        expect(await capturedOn("pay_wh_cap")).toBe(11000)
      })

      it("barrier: a signed authorize webhook (the authorize creates and captures the payment of the pending session) waits for the order lock", async () => {
        const o = await order(t.a)
        const s = await sandbox(o.id, "pay_wh_auth", 11, false)
        const h = await hold(t.a, o.id)
        const req = settle(deliver(signed("payment.authorized", s, 11)))
        expect(await settledWithin(req, BARRIER_MS)).toBe(PENDING)
        expect(await paymentsOfSession(s)).toBe(0)
        await h.release()
        expect((await req).ok).toBe(true)
        expect(await paymentsOfSession(s)).toBe(1)
      })

      it("barrier: the payment's refund key ALONE (an older holder that has no order key) also holds the webhook", async () => {
        const o = await order(t.a)
        const s = await sandbox(o.id, "pay_wh_key", 11)
        const h = await holdKeys(t.a.tenant.id, [], [refundLockKey("pay_wh_key")])
        const req = settle(deliver(signed("payment.captured", s, 11)))
        expect(await settledWithin(req, BARRIER_MS)).toBe(PENDING)
        expect(await capturedOn("pay_wh_key")).toBe(0)
        await h.release()
        expect((await req).ok).toBe(true)
        expect(await capturedOn("pay_wh_key")).toBe(11000)
      })

      it("a wait over the 4 s bound is the retryable 409 refund_in_progress out of the subscriber (the event bus re-runs it), nothing changed; the redelivery then succeeds once", async () => {
        const o = await order(t.a)
        const s = await sandbox(o.id, "pay_wh_to", 11)
        const w = signed("payment.captured", s, 11)
        const h = await hold(t.a, o.id)
        const t0 = Date.now()
        const r: any = await settle(deliver(w))
        expect(Date.now() - t0).toBeGreaterThanOrEqual(3500)
        expect([r.ok, r.reason]).toEqual([false, "refund_in_progress"])
        expect(await capturedOn("pay_wh_to")).toBe(0)
        await h.release()
        expect((await settle(deliver(w))).ok).toBe(true) // the redelivery
        expect(await capturedOn("pay_wh_to")).toBe(11000)
        await settle(deliver(w)) // and another redelivery: still one capture
        expect(await capturedOn("pay_wh_to")).toBe(11000)
      })

      it("an invalid signature takes NO lock: it is refused at once even while the key is held, and nothing changes", async () => {
        const o = await order(t.a)
        const s = await sandbox(o.id, "pay_wh_bad", 11)
        const h = await hold(t.a, o.id, [refundLockKey("pay_wh_bad")])
        const forged = signed("payment.captured", s, 11, "not-the-secret")
        const tampered = { ...signed("payment.captured", s, 11), body: { type: "payment.captured", session_id: s, amount: 11 }, raw: JSON.stringify({ type: "payment.captured", session_id: s, amount: 99 }) }
        const unsigned = { ...signed("payment.captured", s, 11), sig: "" }
        for (const w of [forged, tampered, unsigned]) {
          const r = await settledWithin(settle(deliver(w)), BARRIER_MS)
          expect(r).not.toBe(PENDING)
        }
        expect(await capturedOn("pay_wh_bad")).toBe(0)
        expect((await capturedAt("pay_wh_bad")).captured_at).toBeNull()
        await h.release()
      })

      it("an unknown session (no payment, no order) is acknowledged as before: no lock wait, nothing created; a failed notification is ignored with no lock", async () => {
        const o = await order(t.a)
        const s = await sandbox(o.id, "pay_wh_fail", 11)
        const h = await hold(t.a, o.id)
        expect(await settledWithin(settle(deliver(signed("payment.captured", "payses_does_not_exist", 11))), 8000)).not.toBe(PENDING)
        expect(await settledWithin(settle(deliver(signed("payment.failed", s, 11))), BARRIER_MS)).not.toBe(PENDING)
        expect(await capturedOn("pay_wh_fail")).toBe(0)
        await h.release()
      })

      it("another order of the same business and an order of another business are never blocked", async () => {
        const a1 = await order(t.a), a2 = await order(t.a), b1 = await order(t.b)
        const s2 = await sandbox(a2.id, "pay_wh_iso_a2", 11), sb = await sandbox(b1.id, "pay_wh_iso_b1", 11)
        const h = await hold(t.a, a1.id)
        const r2 = await settledWithin(settle(deliver(signed("payment.captured", s2, 11))), 8000)
        const r3 = await settledWithin(settle(deliver(signed("payment.captured", sb, 11))), 8000)
        await h.release()
        expect(r2).not.toBe(PENDING); expect((r2 as any).ok).toBe(true)
        expect(r3).not.toBe(PENDING); expect((r3 as any).ok).toBe(true)
        // The tenant is in the key: another business holding the SAME order id does not hold this business's webhook.
        const s4 = await sandbox(a1.id, "pay_wh_iso_a1", 11)
        const hb = await hold(t.b, a1.id)
        const r4 = await settledWithin(settle(deliver(signed("payment.captured", s4, 11))), 8000)
        await hb.release()
        expect(r4).not.toBe(PENDING); expect((r4 as any).ok).toBe(true)
      })

      it("the stock Medusa route acknowledges (200) and enqueues; a forged notification is acknowledged the same way and changes nothing", async () => {
        const o = await order(t.a)
        const s = await sandbox(o.id, "pay_wh_http", 11)
        const forged = signed("payment.captured", s, 11, "not-the-secret")
        const r = await api.post("/hooks/payment/sedra_sandbox", forged.body, { headers: { "x-foulad-sandbox-signature": forged.sig, "content-type": "application/json" }, validateStatus: () => true } as any)
        expect(r.status).toBe(200)
        await sleep(500)
        expect(await capturedOn("pay_wh_http")).toBe(0)
      })

      it("end to end through the stock route and the event bus: a genuinely signed capture is acknowledged at once and captured exactly once by the locked subscriber (Medusa's stock subscriber stays inert)", async () => {
        const o = await order(t.a)
        const s = await sandbox(o.id, "pay_wh_e2e", 11)
        const w = signed("payment.captured", s, 11)
        const r = await api.post("/hooks/payment/sedra_sandbox", w.body, { headers: { "x-foulad-sandbox-signature": w.sig, "content-type": "application/json" }, validateStatus: () => true } as any)
        expect(r.status).toBe(200)
        let captured = 0
        for (let i = 0; i < 90 && !captured; i++) { await sleep(500); captured = await capturedOn("pay_wh_e2e") }
        expect(captured).toBe(11000)
        await sleep(1500)
        expect(await capturedOn("pay_wh_e2e")).toBe(11000)
      })

      it(`race, ${RUNS} fresh orders: a signed capture webhook (and its replay) against Sedra's orders.cancel: a cancelled order never keeps a captured, unrefunded payment; one capture at most`, async () => {
        for (let k = 0; k < RUNS; k++) {
          const o = await order(t.a)
          const s = await sandbox(o.id, `pay_wh_r1_${k}`, 11)
          const w = signed("payment.captured", s, 11)
          const cancel = () => settle(invokeCapability(c(), owner(t.a), { capability: "orders.cancel", tenant: t.a.tenant.handle, input: { order_id: o.id, reason: "race test" }, idempotency_key: `wh-r1-${k}-${++n}` }, { channel: "test" } as any) as Promise<any>)
          const res: any[] = await Promise.all([settle(deliver(w)), cancel(), settle(deliver(w))])
          const p = await capturedAt(`pay_wh_r1_${k}`)
          const captured = await capturedOn(`pay_wh_r1_${k}`)
          const refunded = await refundedOn(`pay_wh_r1_${k}`)
          expect(captured === 0 || captured === 11000).toBe(true) // never captured twice
          expect(refunded).toBeLessThanOrEqual(captured)
          // The lost-update this lock closes: orders.cancel checked "nothing captured" and cancelled, the webhook captured in between.
          if (await statusOf(o.id) === "canceled") expect(captured === 0 || refunded === captured).toBe(true)
          // A capture that lost against the cancel is refused cleanly (the payment is canceled), never half-applied.
          if (captured === 0) expect(p.captured_at).toBeNull()
          expect(res.map((x) => x.reason).filter((r) => r === "refund_in_progress")).toHaveLength(0) // sequential holders, none waits 4 s
        }
      })
    })
  },
})
