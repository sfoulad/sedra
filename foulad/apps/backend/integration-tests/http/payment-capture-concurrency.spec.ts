import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, MedusaError, Modules } from "@medusajs/framework/utils"
import { capturePaymentWorkflow, createOrderWorkflow, processPaymentWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant, SANDBOX_PROVIDER_ID } from "../../src/lib/foulad/provision"
import { recordPayment, recordRefund } from "../../src/lib/foulad/offline-payments"
import { confirmHold } from "../../src/lib/foulad/booking/engine"
import { BOOKING_MODULE } from "../../src/modules/booking"
import { confirmDispensed, confirmVendPayment, registerDevice, startVend } from "../../src/lib/foulad/devices"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { emitOrderCancelled, emitPaymentCaptured } from "../../src/lib/foulad/erp/emit"
import { installPaymentCaptureGuard, capturePaymentGuarded, reconcileOpenCaptures, withCaptureContext } from "../../src/lib/foulad/payment-capture-guard"
import { setRootContainer } from "../../src/lib/foulad/root-container"
import { invoke as invokeCapability } from "../../src/lib/foulad/pipeline"
import { MERCHANT_PAYMENTS_MODULE } from "../../src/modules/merchant-payments"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"
import SandboxProvider from "../../src/modules/payment-sandbox/service"
import * as inquiry from "../../src/lib/foulad/payment-capture-inquiry"
import { processWebhookAction } from "../../src/lib/foulad/payment-webhook-lock"
import { withOrderCreditLock } from "../../src/lib/foulad/order-credit-lock"
import { refundLockKey, withRefundLock } from "../../src/lib/foulad/refund-lock"
import { listOpenCaptureAttempts } from "../../src/lib/foulad/payment-capture-guard"

jest.setTimeout(480 * 1000)
// Sign-in-first is the default; these flows are staff and device flows, not shopper sign-in.
process.env.SEDRA_CUSTOMER_AUTH_V2 = "0"

jest.mock("../../src/lib/foulad/payment-capture-inquiry", () => {
  const real = jest.requireActual("../../src/lib/foulad/payment-capture-inquiry")
  return { ...real, inquireProviderCapture: jest.fn(real.inquireProviderCapture), isGatewayProvider: jest.fn(real.isGatewayProvider) }
})

/**
 * Payment capture on real PostgreSQL (payment-capture-guard.ts), SANDBOX and synthetic records only: no provider is contacted. The provider is a
 * scripted fake (the sandbox provider's capture is replaced by a script with its own ledger of what "the provider" took), and the provider inquiry is
 * a scripted fake too. Every wave fires simultaneous requests (separate connections, Promise.all) through the real entry points and checks the stored
 * rows: one capture, the captured sum equal to the authorised amount, one attempt, one `payment.captured` outbox event, and the provider asked once.
 *
 * Skip proof: removing the guard from an entry point (see the PR) makes the matching test here fail.
 */
const ON = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "" } as NodeJS.ProcessEnv
const RUNS = Number(process.env.SEDRA_CAPTURE_RUNS ?? 4)
const dec = (v: unknown) => Math.round(Number(v) * 1000)
const never = (reason: string) => Object.assign(new Error(reason), { code: "ETIMEDOUT" })

medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("payment capture concurrency, failure injection and recovery (real PostgreSQL)", () => {
      const c = () => getContainer() as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const t: Record<string, any> = {}
      let n = 0

      // The fake provider: what it was asked, what it "took", and what the next answers are.
      const ledger: Record<string, number> = {}
      const asked: string[] = []
      const script: Record<string, string[]> = {}
      const inquiryScript: Record<string, string[]> = {}
      const askedProvider = (ref: string) => asked.filter((x) => x === ref).length

      // A retryable refusal changed nothing: retried, never counted as an outcome.
      const settle = async <T>(fn: () => Promise<T>): Promise<T> => {
        for (let i = 0; ; i++) {
          try { return await fn() } catch (e: any) { if (e?.details?.reason === "refund_in_progress" && i < 12) continue; throw e }
        }
      }
      const reasonOf = (r: PromiseSettledResult<any>) => (r.status === "rejected" ? (r.reason as any)?.details?.reason ?? (r.reason as any)?.message : null)

      const order = async (tenant: any) => {
        const { result } = await createOrderWorkflow(c()).run({ input: { region_id: tenant.region_id, sales_channel_id: tenant.sales_channel_id, currency_code: "bhd", status: "pending", items: [{ title: "Widget", quantity: 1, unit_price: 10, tax_lines: [{ code: "VAT", rate: 10, description: "VAT 10%" }] }] } as any })
        return result as any
      }
      // An AUTHORIZED, not captured sandbox payment of `amount` on the order: the state every capture entry point starts from.
      const authorized = async (tenant: any, orderId: string, tag: string, amount = 11, provider = SANDBOX_PROVIDER_ID) => {
        const paymentSvc: any = c().resolve(Modules.PAYMENT)
        const [pc] = await paymentSvc.createPaymentCollections([{ currency_code: "bhd", amount }])
        await c().resolve(ContainerRegistrationKeys.LINK).create({ [Modules.ORDER]: { order_id: orderId }, [Modules.PAYMENT]: { payment_collection_id: pc.id } })
        const session = await paymentSvc.createPaymentSession(pc.id, { provider_id: provider, currency_code: "bhd", amount, data: { capture: "manual", ref: tag }, context: {} })
        const p = await paymentSvc.authorizePaymentSession(session.id, {})
        return { id: p.id as string, session: session.id as string, ref: tag }
      }
      const captures = async (paymentId: string) => (await pg().raw(`select id, amount::text as amount, created_by from capture where payment_id = ? and deleted_at is null order by created_at`, [paymentId])).rows as any[]
      const sum = (cs: any[]) => cs.reduce((s, x) => s + dec(x.amount), 0)
      const attemptsOf = async (paymentId: string) => (await pg().raw(`select id, state, attempt_no, attempt_key, entry_point, capture_id, resolution, amount from foulad_payment_capture_attempt where payment_id = ? and deleted_at is null order by attempt_no`, [paymentId])).rows as any[]
      const outboxCaptured = async (tenant: any, paymentId: string) => (await pg().raw(`select event_id, status from foulad_erp_outbox where tenant_id = ? and type = 'payment.captured' and source_id = ? and deleted_at is null`, [tenant.tenant.id, paymentId])).rows as any[]
      const state = async (paymentId: string) => (await pg().raw(`select captured_at from payment where id = ?`, [paymentId])).rows[0]
      const owner = (tenant: any) => ({ type: "user" as const, id: `user_cap_${tenant.tenant.id}`, scopes: "*" as const, platformAdmin: false, memberships: { [tenant.tenant.id]: "owner" as const } })
      const ctx = (tenant: any, key?: string): any => ({ container: c(), actor: owner(tenant), tenantId: tenant.tenant.id, channel: "app", requestId: `req_cap${++n}`, idempotencyKey: key ?? `idem-cap-${n}`, approvedExecution: null })

      /** The invariants of one fully authorised payment after any mix of concurrent requests. */
      const expectOneCapture = async (tenant: any, p: { id: string; ref: string }, amount = 11000) => {
        const cs = await captures(p.id)
        expect(cs).toHaveLength(1)
        expect(sum(cs)).toBe(amount)
        expect((await state(p.id)).captured_at).not.toBeNull()
        const at = await attemptsOf(p.id)
        expect(at.filter((a) => a.state === "succeeded")).toHaveLength(1)
        expect(at.filter((a) => a.state === "in_flight" || a.state === "uncertain")).toHaveLength(0)
        expect(at.find((a) => a.state === "succeeded")?.capture_id).toBe(cs[0].id)
        expect(ledger[p.ref] ?? 0).toBe(1)           // the provider took the money once
        // The ERP event is derived from the capture: asked for again and again it is the same single row.
        await Promise.all([1, 2, 3, 4].map(() => settle(() => emitPaymentCaptured(c(), p.id, null, ON))))
        const ob = await outboxCaptured(tenant, p.id)
        expect(ob).toHaveLength(1)
        expect(ob[0].event_id).toBe(`pay_${p.id}:captured`)
      }

      beforeAll(async () => {
        // What the API middleware does on the first request of a process.
        setRootContainer(c())
        installPaymentCaptureGuard(c())
        for (const h of ["a", "b"]) {
          t[h] = await provisionTenant(c(), { handle: `capture-${h}`, name: `capture-${h}` })
          await ensureErpBusiness(c(), t[h].tenant.id, { booksStartAt: new Date(Date.now() - 864e5) })
          await setErpProvisioningState(c(), t[h].tenant.id, "ready")
        }
        jest.spyOn(SandboxProvider.prototype, "capturePayment").mockImplementation(async (input: any) => {
          const ref = String(input.data?.ref ?? "")
          asked.push(ref)
          const step = script[ref]?.shift() ?? "ok"
          if (step === "refuse") throw new MedusaError(MedusaError.Types.NOT_ALLOWED, "The provider declined the capture")
          if (step === "timeout") throw never("provider timeout")
          if (step === "lose_response") { ledger[ref] = (ledger[ref] ?? 0) + 1; throw never("response lost after the provider took the money") }
          ledger[ref] = (ledger[ref] ?? 0) + 1
          return { data: { ...input.data, state: "captured", captured_at: new Date().toISOString() } }
        })
        ;(inquiry.inquireProviderCapture as jest.Mock).mockImplementation(async (_c: any, p: any) => {
          const ref = String(p.data?.ref ?? "")
          const forced = inquiryScript[ref]?.shift()
          if (forced === "unknown") return { state: "unknown", detail: "provider_unreachable" }
          return (ledger[ref] ?? 0) > 0 ? { state: "captured", provider_ref: `prov_${ref}` } : { state: "not_captured" }
        })
      })

      afterAll(() => jest.restoreAllMocks())

      describe("one payment, many simultaneous requests, one entry point", () => {
        it(`${RUNS} fresh payments: concurrent guarded captures of the rest capture once; every later request gets the first result`, async () => {
          for (let k = 0; k < RUNS; k++) {
            const o = await order(t.a)
            const p = await authorized(t.a, o.id, `w1_${k}`)
            const res = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => settle(() => capturePaymentGuarded(c(), { paymentId: p.id, capturedBy: `user_${i}`, entryPoint: "approval", tenantId: t.a.tenant.id }))))
            expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(6)
            const ok = res.map((r) => (r as PromiseFulfilledResult<any>).value)
            expect(ok.filter((r) => !r.replayed)).toHaveLength(1)
            expect(new Set(ok.map((r) => r.capture_id)).size).toBe(1)
            await expectOneCapture(t.a, p)
          }
        })

        it(`${RUNS} fresh payments: partial captures with one idempotency key capture once; with different keys the sum never passes the authorised amount`, async () => {
          for (let k = 0; k < RUNS; k++) {
            const o = await order(t.a)
            const p = await authorized(t.a, o.id, `w1b_${k}`)
            const same = await Promise.allSettled(Array.from({ length: 5 }, () => settle(() => capturePaymentGuarded(c(), { paymentId: p.id, amount: "4.000", capturedBy: "user_x", entryPoint: "approval", idempotencyKey: `same-${k}`, tenantId: t.a.tenant.id }))))
            expect(same.every((r) => r.status === "fulfilled")).toBe(true)
            expect(await captures(p.id)).toHaveLength(1)
            // Five different keys of 4.000 on the 7.000 that is left: one more fits, the rest are refused with the stable reason.
            const diff = await Promise.allSettled(Array.from({ length: 5 }, (_, i) => settle(() => capturePaymentGuarded(c(), { paymentId: p.id, amount: "4.000", capturedBy: "user_x", entryPoint: "approval", idempotencyKey: `diff-${k}-${i}`, tenantId: t.a.tenant.id }))))
            expect(diff.filter((r) => r.status === "fulfilled")).toHaveLength(1)
            for (const r of diff.filter((x) => x.status === "rejected")) expect(reasonOf(r)).toBe("capture_exceeds_authorized")
            const cs = await captures(p.id)
            expect(cs).toHaveLength(2)
            expect(sum(cs)).toBe(8000)
            expect(sum(cs)).toBeLessThanOrEqual(11000)
            expect((await attemptsOf(p.id)).filter((a) => a.state === "succeeded")).toHaveLength(2)
          }
        })
      })

      describe("already captured at authorize", () => {
        it("a fixed-amount capture of exactly what the provider already captured is satisfied (no capture, no event); any other amount is refused", async () => {
          const o = await order(t.a)
          const p = await authorized(t.a, o.id, "auto_cap")
          await capturePaymentGuarded(c(), { paymentId: p.id, entryPoint: "module", tenantId: t.a.tenant.id })
          const again = await capturePaymentGuarded(c(), { paymentId: p.id, amount: "11.000", entryPoint: "booking_deposit", idempotencyKey: "booking:x:deposit", tenantId: t.a.tenant.id })
          expect(again.replayed).toBe(true)
          expect(await captures(p.id)).toHaveLength(1)
          await expect(capturePaymentGuarded(c(), { paymentId: p.id, amount: "4.000", entryPoint: "offline_record", idempotencyKey: "rec-x", tenantId: t.a.tenant.id })).rejects.toMatchObject({ details: { reason: "capture_exceeds_authorized" } })
          expect(await captures(p.id)).toHaveLength(1)
        })
      })

      describe("across entry points", () => {
        it(`${RUNS} fresh payments: admin route, payment webhook (and its redelivery), staff, device-style and approval captures of one payment at once capture once`, async () => {
          for (let k = 0; k < RUNS; k++) {
            const o = await order(t.a)
            const p = await authorized(t.a, o.id, `w2_${k}`)
            const viaAdmin = () => withCaptureContext({ entryPoint: "admin_route" }, () => capturePaymentWorkflow(c()).run({ input: { payment_id: p.id, captured_by: "user_admin" } as any }))
            const viaWebhook = () => withCaptureContext({ entryPoint: "webhook" }, () => processPaymentWorkflow(c()).run({ input: { action: "captured", data: { session_id: p.session, amount: 11 } } as any }))
            const res = await Promise.allSettled([
              settle(viaAdmin), settle(viaWebhook), settle(viaWebhook), settle(viaAdmin),
              settle(() => capturePaymentGuarded(c(), { paymentId: p.id, capturedBy: "device:x", entryPoint: "device_dispense", idempotencyKey: "vend:1", tenantId: t.a.tenant.id })),
              settle(() => capturePaymentGuarded(c(), { paymentId: p.id, capturedBy: "user_staff", entryPoint: "approval", idempotencyKey: `other-key-${k}`, tenantId: t.a.tenant.id })),
            ])
            expect(res.filter((r) => r.status === "rejected").map(reasonOf)).toEqual([])
            await expectOneCapture(t.a, p)
          }
        })

        it(`${RUNS} fresh payments: the LOCKED webhook path (payment-webhook-lock.ts, redelivered) beside the admin route and a staff capture captures once, with no deadlock`, async () => {
          for (let k = 0; k < RUNS; k++) {
            const o = await order(t.a)
            const p = await authorized(t.a, o.id, `wl_${k}`)
            const viaLockedWebhook = () => withCaptureContext({ entryPoint: "webhook" }, () => processWebhookAction(c(), { action: "captured", data: { session_id: p.session, amount: 11 } }))
            const viaAdmin = () => withCaptureContext({ entryPoint: "admin_route" }, () => withOrderCreditLock(c(), t.a.tenant.id, o.id, () => capturePaymentWorkflow(c()).run({ input: { payment_id: p.id, captured_by: "user_admin" } as any }), { extraKeys: [refundLockKey(p.id)] }))
            const started = Date.now()
            const res = await Promise.allSettled([
              settle(viaLockedWebhook), settle(viaLockedWebhook), settle(viaAdmin), settle(viaLockedWebhook),
              settle(() => capturePaymentGuarded(c(), { paymentId: p.id, capturedBy: "user_staff", entryPoint: "offline_record", idempotencyKey: `st-${k}`, tenantId: t.a.tenant.id })),
            ])
            expect(Date.now() - started).toBeLessThan(30_000)
            expect(res.filter((r) => r.status === "rejected").map(reasonOf)).toEqual([])
            await expectOneCapture(t.a, p)
          }
        })

        it(`${RUNS} fresh orders: recordPayment with one idempotency key, sent many times at once, captures and records once`, async () => {
          for (let k = 0; k < RUNS; k++) {
            const o = await order(t.a)
            const res = await Promise.allSettled(Array.from({ length: 6 }, () => settle(() => recordPayment(ctx(t.a, `rec-${k}`), { target: { type: "order", id: o.id }, amount: 4, method: "cash_in_store", idempotency_key: `rec-${k}`, allow_duplicate: true }))))
            expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(6)
            const ids = new Set(res.map((r) => (r as PromiseFulfilledResult<any>).value.record.id))
            expect(ids.size).toBe(1)
            const rows = (await pg().raw(`select medusa_payment_id, medusa_capture_id from foulad_payment_record where tenant_id = ? and target_id = ? and kind = 'payment' and deleted_at is null`, [t.a.tenant.id, o.id])).rows
            expect(rows).toHaveLength(1)
            const cs = await captures(rows[0].medusa_payment_id)
            expect(cs).toHaveLength(1)
            expect(sum(cs)).toBe(4000)
            expect(rows[0].medusa_capture_id).toBe(cs[0].id)
          }
        })

        it(`${RUNS} fresh orders: recordPayment with different keys never takes more than the outstanding amount (11.000), and every capture has its record`, async () => {
          for (let k = 0; k < RUNS; k++) {
            const o = await order(t.a)
            const res = await Promise.allSettled(Array.from({ length: 6 }, (_, i) => settle(() => recordPayment(ctx(t.a), { target: { type: "order", id: o.id }, amount: 4, method: "cash_in_store", idempotency_key: `rec-d-${k}-${i}`, allow_duplicate: true }))))
            const ok = res.filter((r) => r.status === "fulfilled").length
            expect(ok).toBe(2)                              // 4 + 4 fit 11, the third would make 12
            for (const r of res.filter((x) => x.status === "rejected")) expect(reasonOf(r)).toBe("exceeds_outstanding")
            const recs = (await pg().raw(`select medusa_payment_id, medusa_capture_id, amount::text as amount from foulad_payment_record where tenant_id = ? and target_id = ? and kind = 'payment' and deleted_at is null`, [t.a.tenant.id, o.id])).rows
            expect(recs).toHaveLength(2)
            const all = (await pg().raw(`select c.id, c.amount::text as amount from capture c join payment p on p.id = c.payment_id join order_payment_collection opc on opc.payment_collection_id = p.payment_collection_id where opc.order_id = ? and c.deleted_at is null`, [o.id])).rows
            expect(all).toHaveLength(2)
            expect(sum(all)).toBe(8000)
            expect(new Set(recs.map((r: any) => r.medusa_capture_id))).toEqual(new Set(all.map((x: any) => x.id)))
          }
        })

        it("a vending machine's dispense report, sent twice at once, fulfils and captures once", async () => {
          const biz = t.a
          const owner0 = owner(biz)
          const made: any = await invokeCapability(c(), owner0, { capability: "catalog.products.create", tenant: biz.tenant.handle, input: { title: "Mug cap", status: "published", variants: [{ price: 3.5, initial_stock: 50 }] }, idempotency_key: "it-cap-mug" }, { channel: "app" })
          expect(made.ok).toBe(true)
          const { data: [pr] } = await c().resolve("query").graph({ entity: "product", fields: ["variants.id"], filters: { id: made.data.id } })
          const variant = pr.variants[0].id
          const { device } = await registerDevice(c(), biz.tenant.id, { code: "CAPV", name: "Capture machine" })
          const { data: [v] } = await c().resolve("query").graph({ entity: "variant", fields: ["inventory_items.inventory_item_id"], filters: { id: variant } })
          await c().resolve(Modules.INVENTORY).createInventoryLevels([{ inventory_item_id: (v as any).inventory_items[0].inventory_item_id, location_id: device.stock_location_id, stocked_quantity: 50 }])
          for (let k = 0; k < Math.max(2, RUNS - 2); k++) {
            const vend = await startVend(c(), device, [{ variant_id: variant, quantity: 1 }])
            const paid: any = await confirmVendPayment(c(), device, vend.vend_id, `term-${k}`)
            const res = await Promise.allSettled([1, 2, 3].map(() => settle(() => confirmDispensed(c(), device, vend.vend_id))))
            expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(3)
            const caps = (await pg().raw(`select c.id, c.amount::text as amount, c.payment_id from capture c join payment p on p.id = c.payment_id join order_payment_collection opc on opc.payment_collection_id = p.payment_collection_id where opc.order_id = ? and c.deleted_at is null`, [paid.order_id])).rows
            expect(caps).toHaveLength(1)
            const fulfillments = (await pg().raw(`select count(*)::int as n from order_fulfillment where order_id = ? and deleted_at is null`, [paid.order_id])).rows[0].n
            expect(fulfillments).toBe(1)
            const at = await attemptsOf(caps[0].payment_id)
            expect(at.filter((a) => a.state === "succeeded")).toHaveLength(1)
            expect(at[0].entry_point).toBe("device_dispense")
          }
        })
      })

      describe("booking deposit", () => {
        it(`${RUNS} fresh holds: confirming the same hold many times at once captures the deposit once`, async () => {
          for (let k = 0; k < Math.max(2, RUNS - 2); k++) {
            const paymentSvc: any = c().resolve(Modules.PAYMENT)
            const [pc] = await paymentSvc.createPaymentCollections([{ currency_code: "bhd", amount: 5 }])
            const ref = `bk_${k}`
            await paymentSvc.createPaymentSession(pc.id, { provider_id: SANDBOX_PROVIDER_ID, currency_code: "bhd", amount: 5, data: { capture: "manual", ref }, context: {} })
            const at = new Date(Date.now() + 72 * 3_600_000)
            const bk = await (c().resolve(BOOKING_MODULE) as any).createBookings({
              tenant_id: t.a.tenant.id, reference: `BK-CAP-${Date.now()}-${k}`, location_id: "loc_it", service_id: "svc_it", guest: { name: "Guest", email: "guest@sedra-it.invalid" },
              starts_at: at, ends_at: at, block_starts_at: at, block_ends_at: at, status: "hold", hold_expires_at: new Date(Date.now() + 3_600_000), price: 10, currency_code: "bhd", deposit_amount: 5, paid_amount: 0,
              payment_mode: "deposit", payment_status: "unpaid", payment_collection_id: pc.id, policy_snapshot: {},
            })
            const res = await Promise.allSettled(Array.from({ length: 4 }, () => settle(() => confirmHold({ container: c(), tenantId: t.a.tenant.id } as any, bk.id, "user_cap", { acceptPolicy: true, staff: false, online: false } as any))))
            expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1)
            for (const r of res.filter((x) => x.status === "rejected")) expect((r as PromiseRejectedResult).reason?.message).toMatch(/Booking is/)
            const { rows } = await pg().raw(`select p.id from payment p where p.payment_collection_id = ? and p.deleted_at is null`, [pc.id])
            expect(rows).toHaveLength(1)
            const cs = await captures(rows[0].id)
            expect(cs).toHaveLength(1)
            expect(sum(cs)).toBe(5000)
            expect(ledger[ref]).toBe(1)
            const at2 = await attemptsOf(rows[0].id)
            expect(at2.filter((a) => a.state === "succeeded")).toHaveLength(1)
            expect(at2[0].entry_point).toBe("booking_deposit")
          }
        })
      })

      describe("failure injection: the provider and the database fail around the capture", () => {
        const fresh = async (tag: string) => { const o = await order(t.a); return { o, p: await authorized(t.a, o.id, tag) } }
        const cap = (p: { id: string }, entry: any = "approval") => capturePaymentGuarded(c(), { paymentId: p.id, capturedBy: "user_inj", entryPoint: entry, tenantId: t.a.tenant.id })

        it("provider success, response lost: nothing is captured twice; the retry first asks the provider, records the money once and never asks it to capture again", async () => {
          for (let k = 0; k < 2; k++) {
            const { p } = await fresh(`inj_lost_${k}`)
            script[p.ref] = ["lose_response"]
            await expect(cap(p)).rejects.toMatchObject({ details: { reason: "capture_uncertain" } })
            expect(ledger[p.ref]).toBe(1)                                  // the provider did take it
            expect(await captures(p.id)).toHaveLength(0)                   // Medusa removed its capture row with the failed call: no half capture
            expect((await attemptsOf(p.id)).map((a) => a.state)).toEqual(["uncertain"])
            const asks = askedProvider(p.ref)
            const [a, b] = await Promise.allSettled([settle(() => cap(p)), settle(() => cap(p, "webhook"))])
            expect(a.status).toBe("fulfilled"); expect(b.status).toBe("fulfilled")
            expect(askedProvider(p.ref)).toBe(asks)                        // not asked to capture again
            const at = await attemptsOf(p.id)
            expect(at).toHaveLength(1)
            expect(at[0]).toMatchObject({ state: "succeeded", resolution: "provider_inquiry_captured" })
            await expectOneCapture(t.a, p)
          }
        })

        it("provider timeout with no capture: the retry asks first, sees none, and captures exactly once", async () => {
          const { p } = await fresh("inj_timeout")
          script[p.ref] = ["timeout"]
          await expect(cap(p)).rejects.toMatchObject({ details: { reason: "capture_uncertain" } })
          expect(ledger[p.ref] ?? 0).toBe(0)
          const res = await Promise.allSettled([settle(() => cap(p)), settle(() => cap(p)), settle(() => cap(p, "webhook"))])
          expect(res.every((r) => r.status === "fulfilled")).toBe(true)
          expect((await attemptsOf(p.id)).map((a) => a.state)).toEqual(["failed", "succeeded"])
          await expectOneCapture(t.a, p)
        })

        it("a definite refusal by the provider fails the attempt (no uncertainty) and the retry then succeeds once", async () => {
          const { p } = await fresh("inj_refuse")
          script[p.ref] = ["refuse"]
          await expect(cap(p)).rejects.toMatchObject({ type: "not_allowed" })
          expect((await attemptsOf(p.id)).map((a) => a.state)).toEqual(["failed"])
          expect(await captures(p.id)).toHaveLength(0)
          await cap(p)
          await expectOneCapture(t.a, p)
        })

        it("provider cannot be asked: the capture stays uncertain, is audited, is NOT retried, and is recovered when the provider answers", async () => {
          const { p } = await fresh("inj_unknown")
          script[p.ref] = ["lose_response"]
          await expect(cap(p)).rejects.toMatchObject({ details: { reason: "capture_uncertain" } })
          inquiryScript[p.ref] = ["unknown", "unknown", "unknown"]
          const asks = askedProvider(p.ref)
          for (let i = 0; i < 3; i++) await expect(cap(p)).rejects.toMatchObject({ details: { reason: "capture_uncertain" } })
          expect(askedProvider(p.ref)).toBe(asks)                          // never retried blindly
          expect((await attemptsOf(p.id)).map((a) => a.state)).toEqual(["uncertain"])
          const logs = await c().resolve(AGENT_GOVERNANCE_MODULE).listAuditLogs({ capability: "payments.capture.uncertain", tenant_id: t.a.tenant.id }, { take: 100 })
          expect(logs.some((l: any) => l.input_redacted?.payment_id === p.id)).toBe(true)
          // The sweep sees it too, leaves it uncertain while the provider is silent, and records it once when the provider answers.
          inquiryScript[p.ref] = ["unknown"]
          expect(await reconcileOpenCaptures(c(), new Date(Date.now() + 3_600_000))).toMatchObject({ uncertain: expect.any(Number) })
          expect((await attemptsOf(p.id)).map((a) => a.state)).toEqual(["uncertain"])
          const out = await reconcileOpenCaptures(c(), new Date(Date.now() + 3_600_000))
          expect(out.succeeded).toBeGreaterThanOrEqual(1)
          await expectOneCapture(t.a, p)
        })

        it("database failure on the write after provider success (the process 'dies' between the provider and the database): the next request or the sweep claims the capture, once", async () => {
          for (const via of ["request", "sweep"] as const) {
            const { p } = await fresh(`inj_db_${via}`)
            const svc: any = c().resolve(MERCHANT_PAYMENTS_MODULE)
            const orig = svc.updatePaymentCaptureAttempts
            let failed = false
            svc.updatePaymentCaptureAttempts = async (arg: any) => { if (!failed && arg?.state === "succeeded") { failed = true; throw new Error("database connection lost") } return orig.call(svc, arg) }
            try { await expect(cap(p)).rejects.toThrow(/connection lost/) } finally { svc.updatePaymentCaptureAttempts = orig }
            expect((await attemptsOf(p.id)).map((a) => a.state)).toEqual(["in_flight"])   // the intent proves a capture may have happened
            expect(await captures(p.id)).toHaveLength(1)                                    // and the capture is recorded
            if (via === "request") await cap(p)
            else expect((await reconcileOpenCaptures(c(), new Date(Date.now() + 3_600_000))).succeeded).toBeGreaterThanOrEqual(1)
            expect((await attemptsOf(p.id)).map((a) => a.state)).toEqual(["succeeded"])
            await expectOneCapture(t.a, p)
          }
        })

        it("crash after the intent and before the provider: the sweep asks the provider, sees no capture, closes the attempt, and a retry captures once", async () => {
          const { p } = await fresh("inj_crash_before")
          await (c().resolve(MERCHANT_PAYMENTS_MODULE) as any).createPaymentCaptureAttempts({ id: "capatt_crash_before", tenant_id: t.a.tenant.id, payment_id: p.id, attempt_no: 1, attempt_key: "full", entry_point: "approval", state: "in_flight", amount: "11", currency_code: "bhd", provider_id: SANDBOX_PROVIDER_ID, capture_ids_before: [], started_at: new Date(Date.now() - 3_600_000) })
          // While it is open no new capture starts: it must be resolved first (and is, by the request itself, through the provider inquiry).
          expect((await reconcileOpenCaptures(c())).failed).toBeGreaterThanOrEqual(1)
          expect((await attemptsOf(p.id)).map((a) => a.state)).toEqual(["failed"])
          await cap(p)
          await expectOneCapture(t.a, p)
        })

        it("crash after the provider took the money, before any database write: the sweep records the capture exactly once and the provider is not asked again", async () => {
          const { p } = await fresh("inj_crash_after")
          ledger[p.ref] = 1                                                   // the provider holds the money; Sedra has no capture and only the intent
          await (c().resolve(MERCHANT_PAYMENTS_MODULE) as any).createPaymentCaptureAttempts({ id: "capatt_crash_after", tenant_id: t.a.tenant.id, payment_id: p.id, attempt_no: 1, attempt_key: "full", entry_point: "webhook", state: "in_flight", amount: "11", currency_code: "bhd", provider_id: SANDBOX_PROVIDER_ID, capture_ids_before: [], started_at: new Date(Date.now() - 3_600_000) })
          const before = askedProvider(p.ref)
          const out = await Promise.all([reconcileOpenCaptures(c()), reconcileOpenCaptures(c())])
          expect(out.reduce((s, r) => s + r.succeeded, 0)).toBeGreaterThanOrEqual(1)
          expect(askedProvider(p.ref)).toBe(before)
          expect((await attemptsOf(p.id)).map((a) => a.state)).toEqual(["succeeded"])
          const cs = await captures(p.id)
          expect(cs).toHaveLength(1)
          expect(sum(cs)).toBe(11000)
          expect((await outboxCaptured(t.a, p.id)).length).toBeLessThanOrEqual(1)
        })

        it("a payment that cannot be asked about (live provider id) is never contacted: its open attempt stays uncertain for a person", async () => {
          const real = jest.requireActual("../../src/lib/foulad/payment-capture-inquiry")
          const r = await real.inquireProviderCapture(c(), { provider_id: "pp_tap_sedra", data: {}, amount: "11", currency_code: "bhd" })
          expect(r.state).toBe("unknown")
          const benefit = await real.inquireProviderCapture(c(), { provider_id: "pp_benefit-sandbox_sedra", data: {}, amount: "11", currency_code: "bhd" })
          expect(benefit.state).toBe("unknown")
        })
      })

      describe("interrupted capture: the capture row is committed, the provider was never asked", () => {
        const fresh = async (tag: string) => { const o = await order(t.a); return { o, p: await authorized(t.a, o.id, tag) } }
        const cap = (p: { id: string }, entry: any = "approval", extra: any = {}) => capturePaymentGuarded(c(), { paymentId: p.id, capturedBy: "user_win", entryPoint: entry, tenantId: t.a.tenant.id, ...extra })
        const gateway = (on: boolean) => (inquiry.isGatewayProvider as jest.Mock).mockImplementation(() => on)
        afterEach(() => (inquiry.isGatewayProvider as jest.Mock).mockImplementation(jest.requireActual("../../src/lib/foulad/payment-capture-inquiry").isGatewayProvider))
        // What Medusa leaves when the process dies after committing the capture row and before the provider call: the row, no captured_at, an open intent.
        const interrupted = async (p: { id: string }, tag: string, amount = "11") => {
          const row = await (c().resolve(Modules.PAYMENT) as any).createCaptures({ payment: p.id, amount: Number(amount), created_by: "user_win" })
          await (c().resolve(MERCHANT_PAYMENTS_MODULE) as any).createPaymentCaptureAttempts({ id: `capatt_${tag}`, tenant_id: t.a.tenant.id, payment_id: p.id, attempt_no: 1, attempt_key: "full", entry_point: "approval", state: "in_flight", amount, currency_code: "bhd", provider_id: SANDBOX_PROVIDER_ID, capture_ids_before: [], started_at: new Date(Date.now() - 3_600_000) })
          return Array.isArray(row) ? row[0] : row
        }
        const collectionCaptured = async (paymentId: string) => dec((await pg().raw(`select pc.captured_amount::text as v from payment_collection pc join payment p on p.payment_collection_id = pc.id where p.id = ?`, [paymentId])).rows[0].v)
        const orderTx = async (captureId: string) => (await pg().raw(`select id from order_transaction where reference = 'capture' and reference_id = ? and deleted_at is null`, [captureId])).rows as any[]

        it("gateway provider, no capture at the provider: the sweep asks first, removes the interrupted row, fails the attempt, and a retry captures once", async () => {
          gateway(true)
          const { p } = await fresh("win_none")
          await interrupted(p, "win_none")
          expect(await captures(p.id)).toHaveLength(1)
          expect((await state(p.id)).captured_at).toBeNull()
          const asks = (inquiry.inquireProviderCapture as jest.Mock).mock.calls.length
          expect((await reconcileOpenCaptures(c())).failed).toBeGreaterThanOrEqual(1)
          expect((inquiry.inquireProviderCapture as jest.Mock).mock.calls.length).toBeGreaterThan(asks)   // the provider was asked, the row alone was not believed
          expect(await captures(p.id)).toHaveLength(0)
          expect((await state(p.id)).captured_at).toBeNull()
          expect(await collectionCaptured(p.id)).toBe(0)
          expect((await attemptsOf(p.id)).map((a) => a.state)).toEqual(["failed"])
          expect(await outboxCaptured(t.a, p.id)).toHaveLength(0)
          gateway(false)
          await cap(p)
          await expectOneCapture(t.a, p)
        })

        it("gateway provider, the provider holds the money: the sweep finishes the row once (captured_at, collection total, order transaction, one event) and asks no new capture", async () => {
          gateway(true)
          const { o, p } = await fresh("win_held")
          const row = await interrupted(p, "win_held")
          ledger[p.ref] = 1
          const emit = jest.spyOn(c().resolve(Modules.EVENT_BUS) as any, "emit")
          const before = askedProvider(p.ref)
          await Promise.all([reconcileOpenCaptures(c()), reconcileOpenCaptures(c())])
          expect(askedProvider(p.ref)).toBe(before)
          const at = await attemptsOf(p.id)
          expect(at).toHaveLength(1)
          expect(at[0]).toMatchObject({ state: "succeeded", resolution: "provider_inquiry_captured_row_found", capture_id: row.id })
          expect(await captures(p.id)).toHaveLength(1)
          expect((await state(p.id)).captured_at).not.toBeNull()
          expect(await collectionCaptured(p.id)).toBe(11000)
          expect(await orderTx(row.id)).toHaveLength(1)
          expect(emit.mock.calls.filter((x: any[]) => x[0]?.name === "payment.captured" && x[0]?.data?.id === p.id)).toHaveLength(1)
          emit.mockRestore()
          void o
        })

        it("gateway provider, the provider cannot say: the row stays, the attempt stays uncertain and blocks a new capture, and is asked again by the sweep after its cooldown", async () => {
          gateway(true)
          const { p } = await fresh("win_unknown")
          await interrupted(p, "win_unknown")
          inquiryScript[p.ref] = ["unknown"]
          await expect(cap(p)).rejects.toMatchObject({ details: { reason: "capture_uncertain" } })
          expect(await captures(p.id)).toHaveLength(1)
          expect((await state(p.id)).captured_at).toBeNull()
          expect((await attemptsOf(p.id)).map((a) => a.state)).toEqual(["uncertain"])
          ledger[p.ref] = 1
          const out = await reconcileOpenCaptures(c(), new Date(Date.now() + 3_600_000))
          expect(out.succeeded).toBeGreaterThanOrEqual(1)
          await expectOneCapture(t.a, p)
        })

        it("a provider with no outside state: a row whose own step never finished is removed (the attempt fails); a row whose step finished is claimed", async () => {
          const { p } = await fresh("win_local")
          await interrupted(p, "win_local")
          expect((await reconcileOpenCaptures(c())).failed).toBeGreaterThanOrEqual(1)
          expect(await captures(p.id)).toHaveLength(0)
          expect((await attemptsOf(p.id)).map((a) => [a.state, a.resolution])).toEqual([["failed", "interrupted_capture_removed"]])
          await cap(p)
          await expectOneCapture(t.a, p)
        })

        it("the provider reports another amount than the attempt: nothing is recorded and the attempt stays uncertain", async () => {
          gateway(true)
          const { p } = await fresh("win_amount")
          await (c().resolve(MERCHANT_PAYMENTS_MODULE) as any).createPaymentCaptureAttempts({ id: "capatt_win_amount", tenant_id: t.a.tenant.id, payment_id: p.id, attempt_no: 1, attempt_key: "full", entry_point: "approval", state: "in_flight", amount: "11", currency_code: "bhd", provider_id: SANDBOX_PROVIDER_ID, capture_ids_before: [], started_at: new Date(Date.now() - 3_600_000) })
          ;(inquiry.inquireProviderCapture as jest.Mock).mockResolvedValueOnce({ state: "captured", provider_ref: "prov_x", captured_amount: "10.500" })
          expect((await reconcileOpenCaptures(c())).uncertain).toBeGreaterThanOrEqual(1)
          expect(await captures(p.id)).toHaveLength(0)
          expect((await attemptsOf(p.id)).map((a) => a.state)).toEqual(["uncertain"])
        })

        it("the same idempotency key with another amount is refused; with the same amount it replays the first result", async () => {
          const { p } = await fresh("win_replay")
          const first = await cap(p, "offline_record", { amount: "4", idempotencyKey: "rec-1" })
          expect(first.replayed).toBe(false)
          await expect(cap(p, "offline_record", { amount: "5", idempotencyKey: "rec-1" })).rejects.toMatchObject({ details: { reason: "idempotency_conflict" } })
          expect((await cap(p, "offline_record", { amount: "4", idempotencyKey: "rec-1" })).replayed).toBe(true)
          expect(sum(await captures(p.id))).toBe(4000)
        })

        it("the sweep cannot starve: attempts the provider cannot answer for do not hold back the ones behind them", async () => {
          gateway(true)
          const stuck: Array<{ id: string; ref: string }> = []
          for (let i = 0; i < 3; i++) {
            const { p } = await fresh(`win_starve_${i}`)
            await (c().resolve(MERCHANT_PAYMENTS_MODULE) as any).createPaymentCaptureAttempts({ id: `capatt_starve_${i}`, tenant_id: t.a.tenant.id, payment_id: p.id, attempt_no: 1, attempt_key: "full", entry_point: "approval", state: "uncertain", amount: "11", currency_code: "bhd", provider_id: SANDBOX_PROVIDER_ID, capture_ids_before: [], started_at: new Date(Date.now() - 7_200_000 + i * 1000) })
            inquiryScript[p.ref] = ["unknown", "unknown", "unknown"]
            stuck.push(p)
          }
          const { p: last } = await fresh("win_starve_last")
          await (c().resolve(MERCHANT_PAYMENTS_MODULE) as any).createPaymentCaptureAttempts({ id: "capatt_starve_last", tenant_id: t.a.tenant.id, payment_id: last.id, attempt_no: 1, attempt_key: "full", entry_point: "approval", state: "in_flight", amount: "11", currency_code: "bhd", provider_id: SANDBOX_PROVIDER_ID, capture_ids_before: [], started_at: new Date(Date.now() - 3_600_000) })
          const r1 = await reconcileOpenCaptures(c(), new Date(), { limit: 2 })
          expect(r1.checked).toBe(2)
          const r2 = await reconcileOpenCaptures(c(), new Date(Date.now() + 3_600_000), { limit: 2 })
          expect(r2.checked).toBe(2)
          // Four open attempts, two per run, never-checked first: the one behind the three stuck ones has been reached after two runs.
          expect((await attemptsOf(last.id)).map((a) => a.state)).not.toEqual(["in_flight"])
          // The read-only report lists what is still open for a person, scoped to the business.
          const open = await listOpenCaptureAttempts(c(), t.a.tenant.id)
          expect(open.length).toBeGreaterThanOrEqual(2)
          expect(open.every((x: any) => ["in_flight", "uncertain"].includes(x.state))).toBe(true)
          expect(await listOpenCaptureAttempts(c(), t.b.tenant.id)).toEqual([])
          gateway(false)
        })
      })

      describe("nested locks: the capture guard inside a caller's hold takes its key on the hold's own connection", () => {
        const fresh = async (tag: string) => { const o = await order(t.a); return { o, p: await authorized(t.a, o.id, tag) } }
        const prev = process.env.DB_POOL_MAX
        afterEach(() => { if (prev === undefined) delete process.env.DB_POOL_MAX; else process.env.DB_POOL_MAX = prev })

        for (const pool of ["4", "5"]) {
          it(`DB_POOL_MAX=${pool}: captures made inside an order lock (device, booking style) capture once and are never refused for lack of a holder slot`, async () => {
            process.env.DB_POOL_MAX = pool
            const runs = await Promise.all([1, 2, 3].map((i) => fresh(`nest_${pool}_${i}`)))
            // Several at once on different orders: with one slot per lock every holder would wait for a second slot that no holder frees.
            const res = await Promise.allSettled(runs.map(({ o, p }) => withOrderCreditLock(c(), t.a.tenant.id, o.id, () => capturePaymentGuarded(c(), { paymentId: p.id, capturedBy: "user_nest", entryPoint: "device_dispense", tenantId: t.a.tenant.id }))))
            expect(res.map((r) => (r.status === "rejected" ? (r.reason as any)?.details?.reason ?? (r.reason as any)?.message : "ok"))).toEqual(["ok", "ok", "ok"])
            for (const { p } of runs) await expectOneCapture(t.a, p)
          })
        }

        it("a nested key that cannot be had in time is the retryable refusal, and the outer hold stays usable", async () => {
          process.env.DB_POOL_MAX = "5"   // two holder slots: the test's own holder and the outer hold
          const { o, p } = await fresh("nest_timeout")
          const key = refundLockKey(p.id)
          let release!: () => void
          const gate = new Promise<void>((r) => { release = r })
          const holder = withRefundLock(c(), key, () => gate)
          await new Promise((r) => setTimeout(r, 300))
          await withOrderCreditLock(c(), t.a.tenant.id, o.id, async () => {
            await expect(withOrderCreditLock(c(), t.a.tenant.id, [], async () => "never", { extraKeys: [key], waitMs: 300 })).rejects.toMatchObject({ details: { reason: "refund_in_progress" } })
            release(); await holder
            expect(await withOrderCreditLock(c(), t.a.tenant.id, [], async () => "ok", { extraKeys: [key], waitMs: 3000 })).toBe("ok")
          })
        })
      })

      describe("lock order: captures run beside refunds, credits and cancellations on the same order without a deadlock", () => {
        it(`${RUNS * 2} fresh orders, both orders of acquisition: no deadlock, bounded time, invariants hold`, async () => {
          const errors: string[] = []
          for (let k = 0; k < RUNS * 2; k++) {
            const o = await order(t.a)
            // Money recorded offline (to be refunded) plus an authorised payment still to capture, on the same order.
            await settle(() => recordPayment(ctx(t.a), { target: { type: "order", id: o.id }, amount: 6, method: "cash_in_store", idempotency_key: `ld-${k}`, allow_duplicate: true }))
            const p = await authorized(t.a, o.id, `ld_${k}`, 5)
            const capture = () => settle(() => capturePaymentGuarded(c(), { paymentId: p.id, capturedBy: "user_ld", entryPoint: "approval", tenantId: t.a.tenant.id }))
            const refund = () => settle(() => recordRefund(ctx(t.a), { target: { type: "order", id: o.id }, amount: 2, method: "cash_in_store", note: "returned", idempotency_key: `ldr-${k}-${n++}` }))
            const cancel = () => settle(() => emitOrderCancelled(c(), o.id, null, ON))
            const record = () => settle(() => recordPayment(ctx(t.a), { target: { type: "order", id: o.id }, amount: 1, method: "cash_in_store", idempotency_key: `ldp-${k}-${n++}`, allow_duplicate: true }))
            const jobs = k % 2 ? [capture, refund, cancel, record, capture, refund] : [refund, record, cancel, capture, refund, capture]
            const started = Date.now()
            const res = await Promise.allSettled(jobs.map((j) => j()))
            expect(Date.now() - started).toBeLessThan(60_000)
            for (const r of res) if (r.status === "rejected") errors.push(String((r.reason as any)?.code ?? "") + " " + String(reasonOf(r)))
            const cs = (await pg().raw(`select c.amount::text as amount from capture c join payment pm on pm.id = c.payment_id join order_payment_collection opc on opc.payment_collection_id = pm.payment_collection_id where opc.order_id = ? and c.deleted_at is null`, [o.id])).rows
            const refunded = (await pg().raw(`select coalesce(sum(r.amount), 0)::text as s from refund r join payment pm on pm.id = r.payment_id join order_payment_collection opc on opc.payment_collection_id = pm.payment_collection_id where opc.order_id = ? and r.deleted_at is null`, [o.id])).rows[0].s
            expect(sum(await captures(p.id))).toBeLessThanOrEqual(5000)
            expect(await captures(p.id)).toHaveLength(1)
            expect(dec(refunded)).toBeLessThanOrEqual(sum(cs))
          }
          expect(errors.filter((e) => /40P01|deadlock/i.test(e))).toEqual([])
          expect(errors.filter((e) => !/exceeds|nothing_outstanding|target_canceled|refund_in_progress|possible_duplicate|^\s*$/.test(e))).toEqual([])
        })
      })

      describe("isolation and the redirect return", () => {
        it("another business's payment is not found, and the same-looking payments of two businesses are captured independently at once", async () => {
          for (let k = 0; k < 2; k++) {
            const oa = await order(t.a), ob = await order(t.b)
            const pa = await authorized(t.a, oa.id, `iso_a_${k}`), pb = await authorized(t.b, ob.id, `iso_b_${k}`)
            await expect(capturePaymentGuarded(c(), { paymentId: pa.id, entryPoint: "approval", tenantId: t.b.tenant.id })).rejects.toMatchObject({ details: { reason: "payment_not_found" } })
            expect(await captures(pa.id)).toHaveLength(0)
            await Promise.all([settle(() => capturePaymentGuarded(c(), { paymentId: pa.id, entryPoint: "approval", tenantId: t.a.tenant.id })), settle(() => capturePaymentGuarded(c(), { paymentId: pb.id, entryPoint: "approval", tenantId: t.b.tenant.id })),
              settle(() => capturePaymentGuarded(c(), { paymentId: pa.id, entryPoint: "webhook", tenantId: t.a.tenant.id })), settle(() => capturePaymentGuarded(c(), { paymentId: pb.id, entryPoint: "webhook", tenantId: t.b.tenant.id }))])
            await expectOneCapture(t.a, pa)
            await expectOneCapture(t.b, pb)
            expect((await attemptsOf(pa.id))[0]).toBeDefined()
            expect((await pg().raw(`select count(*)::int as n from foulad_payment_capture_attempt where tenant_id = ? and payment_id = ?`, [t.b.tenant.id, pa.id])).rows[0].n).toBe(0)
          }
        })

        it("the redirect return only records what came back: it captures nothing, however often and however concurrently it arrives", async () => {
          const o = await order(t.a)
          const p = await authorized(t.a, o.id, "ret_1")
          const mod = require("../../src/api/foulad/payments/return/[session]/route")
          const reqRes = () => {
            const res: any = { status: jest.fn().mockReturnThis(), send: jest.fn().mockReturnThis(), setHeader: jest.fn(), redirect: jest.fn() }
            return res
          }
          await Promise.all(Array.from({ length: 6 }, () => (mod as any).GET({ scope: c(), params: { session: p.session }, query: { tap_id: "chg_x" }, body: {}, headers: {}, socket: { remoteAddress: "127.0.0.1" } }, reqRes())))
          expect(await captures(p.id)).toHaveLength(0)
          expect(await attemptsOf(p.id)).toHaveLength(0)
        })
      })
    })
  },
})
