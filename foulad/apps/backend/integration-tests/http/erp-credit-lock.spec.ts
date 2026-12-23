import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createOrderWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { ERP_MODULE } from "../../src/modules/erp"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { enqueueErpEvent, type ErpActor } from "../../src/lib/foulad/erp/outbox"
import { emitOrderCancelled, emitOrderInvoiced, emitOrderReturned, emitPaymentRefunded } from "../../src/lib/foulad/erp/emit"
import { releaseHeldEvents } from "../../src/lib/foulad/erp/release-held"
import { orderCreditKey, withOrderCreditLock } from "../../src/lib/foulad/order-credit-lock"
import { decideApproval, invoke } from "../../src/lib/foulad/pipeline"

// SYNTHETIC data only (no provider, no real merchant). Test-local readiness: the ERP has not confirmed the amount-aware cancellation wire, so
// CANCEL_AMOUNT_WIRE_CONFIRMED stays false in the source. This spec only simulates "the ERP confirmed it" through a test-local view of that
// constant (the mock below): `__wireConfirmed = false` while the real emitter builds the held cancellation (exactly as in production), `true`
// while the real accounting.release_held (preview, digest, approval, execution) runs. Nothing else is stubbed: real tables, real emitters, real
// enqueue, the real capability pipeline and the real release logic including its revalidation.
jest.mock("../../src/lib/foulad/erp/cancel-correction", () => {
  const actual = jest.requireActual("../../src/lib/foulad/erp/cancel-correction")
  const view: any = { ...actual }
  Object.defineProperty(view, "CANCEL_AMOUNT_WIRE_CONFIRMED", { enumerable: true, get: () => (globalThis as any).__wireConfirmed ?? true })
  return view
})

jest.setTimeout(240 * 1000)
const HOLD = "erp_amount_cancel_unconfirmed"
const PAIR = `${HOLD}:order.cancelled`
const ENV_KEYS = ["SEDRA_DISABLE_ERP_SYNC", "SEDRA_ERP_RELEASE_HELD_ALLOWLIST", "SEDRA_ERP_STANDALONE_REFUND"] as const

/**
 * Per-order credit lock (real PostgreSQL, credit-state.ts): the release handler and every credit-deciding emitter take one transaction-scoped
 * advisory lock per (tenant, order) around read-decide-write, so a new credit row cannot slip past a concurrent check.
 * Deterministic barrier tests (a lock held by the test blocks the release and the emitters of THAT order only) and repeated concurrent races.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("ERP per-order credit lock (release vs emitters, emitters vs emitters)", () => {
      const ON = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "", SEDRA_ERP_STANDALONE_REFUND: "1" } as NodeJS.ProcessEnv
      const SYSTEM: ErpActor = { type: "system", id: null, correlation_id: null }
      const t: Record<string, any> = {}
      const saved: Record<string, string | undefined> = {}
      let n = 0
      const c = () => getContainer() as any
      const erp = () => c().resolve(ERP_MODULE) as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const rows = async (filter: any = {}) => erp().listErpOutboxEvents(filter, { take: 200 })
      const byId = async (eventId: string) => (await rows({ event_id: eventId }))[0]
      const wire = (confirmed: boolean) => { (globalThis as any).__wireConfirmed = confirmed }
      const state = async () => (await pg().raw("select event_id, tenant_id, type, status, last_error_reason, attempts, depends_on::text as depends_on, md5(payload::text) as payload_md5, payload::text as payload_text, meta::text as meta_text from foulad_erp_outbox order by event_id")).rows as any[]
      const one = async (eventId: string) => (await state()).find((r) => r.event_id === eventId)!

      let platform = { type: "user" as const, id: "user_it_platform_0", scopes: "*" as const, platformAdmin: true, memberships: {} as Record<string, "owner"> }
      const owner = (id = "user_it_owner") => ({ type: "user" as const, id, scopes: "*" as const, platformAdmin: false, memberships: { [t.A.tenant.id]: "owner" as const } })
      /** The real capability (preview when dry, else the approval request). */
      const call = async (input: any, dry = false, tenant: string = t.A.tenant.id): Promise<any> =>
        invoke(c(), platform, { capability: "accounting.release_held", tenant, input, dry_run: dry, idempotency_key: `it-revalidate-${++n}-${Math.random()}` }, { channel: "rest" })
      const preview = async (tenant?: string) => ((await call({ reasons: [HOLD] }, true, tenant)) as any).data.preview
      const base = (o: any = {}) => ({ tenantId: t.A.tenant.id, reasons: [HOLD], env: process.env, ...o })

      beforeEach(async () => {
        for (const k of ENV_KEYS) saved[k] = process.env[k]
        process.env.SEDRA_DISABLE_ERP_SYNC = ""
        process.env.SEDRA_ERP_RELEASE_HELD_ALLOWLIST = PAIR
        delete process.env.SEDRA_ERP_STANDALONE_REFUND
        wire(true)
        const tenants: any = c().resolve(TENANT_MODULE)
        const mk = async (handle: string) => {
          const r = await provisionTenant(c(), { handle, name: handle })
          await tenants.updateTenants({ id: r.tenant.id, settings: { ...(r.tenant.settings ?? {}), test_business: true } })
          await ensureErpBusiness(c(), r.tenant.id, { booksStartAt: new Date(Date.now() - 864e5) })
          await setErpProvisioningState(c(), r.tenant.id, "ready")
          return r
        }
        t.A = await mk("erp-revalidate-a")
        t.B = await mk("erp-revalidate-b")
        platform = { ...platform, id: `user_it_platform_${++n}_${Math.random().toString(36).slice(2, 8)}` }
        await tenants.createPlatformAdmins([{ user_id: platform.id }])
      })
      afterEach(() => { for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] } })
      afterAll(() => { delete (globalThis as any).__wireConfirmed })

      const realOrder = async (tenant: any) => {
        const { result: order } = await createOrderWorkflow(c()).run({
          input: { region_id: tenant.region_id, sales_channel_id: tenant.sales_channel_id, currency_code: "bhd", status: "pending", items: [{ title: "Synthetic widget", quantity: 2, unit_price: 4.995, tax_lines: [{ code: "VAT", rate: 10, description: "VAT 10%", provider_id: "tp_system" }] }], shipping_methods: [{ name: "Standard", amount: 0.5, tax_lines: [{ code: "VAT", rate: 10, description: "VAT 10%", provider_id: "tp_system" }] }], metadata: { created_by: "user:user_erp_staff" } } as any,
        })
        return order as any
      }
      const capturedPayment = async (orderId: string, id: string, amount: number) => {
        const paymentSvc: any = c().resolve(Modules.PAYMENT)
        const link: any = c().resolve(ContainerRegistrationKeys.LINK)
        const [pc] = await paymentSvc.createPaymentCollections([{ currency_code: "bhd", amount }])
        await link.create({ [Modules.ORDER]: { order_id: orderId }, [Modules.PAYMENT]: { payment_collection_id: pc.id } })
        const raw = JSON.stringify({ value: String(amount), precision: 20 })
        await pg().raw(`insert into payment_session (id, currency_code, amount, raw_amount, provider_id, data, context, status, payment_collection_id, created_at, updated_at)
                        values (?, 'bhd', ?, ?::jsonb, 'pp_system_default', '{}', '{}', 'authorized', ?, now(), now())`, [`payses_${id}`, amount, raw, pc.id])
        await pg().raw(`insert into payment (id, amount, raw_amount, currency_code, provider_id, data, payment_collection_id, payment_session_id, captured_at, created_at, updated_at)
                        values (?, ?, ?::jsonb, 'bhd', 'pp_system_default', '{}', ?, ?, now(), now(), now())`, [id, amount, raw, pc.id, `payses_${id}`])
        await pg().raw(`insert into capture (id, amount, raw_amount, payment_id, created_by, created_at, updated_at) values (?, ?, ?::jsonb, ?, 'user_erp_cashier', now(), now())`, [`capt_${id}`, amount, raw, id])
      }
      const refundRow = (paymentId: string, id: string, amount: number) =>
        pg().raw(`insert into refund (id, amount, raw_amount, payment_id, created_by, status, created_at, updated_at) values (?, ?, ?::jsonb, ?, 'user_erp_staff', 'succeeded', now(), now())`, [id, amount, JSON.stringify({ value: String(amount), precision: 20 }), paymentId])

      /** Invoice posted, a standalone refund of 2.000 credited, then the REAL emitter holds the remaining-credit cancellation (a normal `held` row, exact event in payload). */
      const heldCancellation = async (tenant: any = t.A, tag = "1") => {
        const order = await realOrder(tenant)
        await emitOrderInvoiced(c(), order.id, null, ON)
        await capturedPayment(order.id, `pay_syn_${tag}`, 11.539)
        await refundRow(`pay_syn_${tag}`, `refund_syn_${tag}`, 2)
        const [ref] = (await emitPaymentRefunded(c(), `pay_syn_${tag}`, null, ON)) as any[]
        expect(ref.status).toBe("created")
        expect(ref.row.payload.invoice_ref).toBeDefined()
        wire(false)   // the real emitter holds a partial cancellation while the ERP has not confirmed the fields
        const cancelled = (await emitOrderCancelled(c(), order.id, null, ON)) as any
        wire(true)
        expect(cancelled.status).toBe("created")
        expect(cancelled.row).toMatchObject({ status: "held", last_error_reason: HOLD, type: "order.cancelled" })
        expect(cancelled.row.payload.credit_amount).toBe("9.539")
        return { order, row: cancelled.row, eventId: cancelled.row.event_id as string }
      }
      /** A credit recorded AFTER the hold: one widget returned (value 5.495), an ordinary pending order.returned row. */
      const returnAfterHold = async (order: any, tenantId: string) => {
        const sku = order.items[0].variant_sku || order.items[0].variant_id || order.items[0].id
        const ev = { type: "order.returned", event_id: `ret_syn_${order.id}:returned`, order_id: order.id, date: "2026-12-22", lines: [{ sku, qty: 1 }] }
        const r = await enqueueErpEvent(c(), { tenantId, type: "order.returned", eventId: ev.event_id, sourceId: `ret_syn_${order.id}`, event: ev as any, dependsOn: [`ord_${order.id}:invoiced`], actor: SYSTEM }, ON) as any
        expect(r.row.status).toBe("pending")
      }


      const HELD_ORDER_TOTAL = 11.539
      /** What the stored, non-failed credits of the order add up to. A plain cancellation credits the REMAINDER of the invoice (ERP deducts earlier returns and refunds itself), so it fills it up to the total. */
      const creditSum = async (orderId: string) => {
        const all = (await state()).filter((r) => !["failed_permanent", "skipped"].includes(r.status)).map((r) => ({ ...r, p: JSON.parse(r.payload_text) })).filter((r) => r.p.order_id === orderId)
        const others = all.reduce((s, r) => s + (r.type === "payment.refunded" ? (r.p.invoice_ref ? Number(r.p.amount) : 0) : r.type === "order.returned" ? (r.p.lines ?? []).reduce((q: number, l: any) => q + l.qty, 0) * 5.495 : r.type === "order.cancelled" && r.p.credit_amount !== undefined ? Number(r.p.credit_amount) : 0), 0)
        return all.some((r) => r.type === "order.cancelled" && r.p.credit_amount === undefined) ? Math.max(others, HELD_ORDER_TOTAL) : others
      }
      /** A received return of one widget (value 5.495) through the real order module. */
      const receivedReturn = async (order: any, qty = 1) => {
        const orderSvc: any = c().resolve(Modules.ORDER)
        await orderSvc.registerFulfillment({ order_id: order.id, items: [{ id: order.items[0].id, quantity: 2 }] })
        const r = await orderSvc.createReturn({ order_id: order.id, items: [{ id: order.items[0].id, quantity: qty }] })
        await orderSvc.receiveReturn({ return_id: r.id, items: [{ id: order.items[0].id, quantity: qty }] })
        return r.id as string
      }
      /** Holds #409's (tenant, order) credit lock (`sedra:order-credit:<tenant>:<order>`) in its own transaction until `free()` is called. */
      const holdLock = async (tenantId: string, orderId: string) => {
        let free!: () => void
        const gate = new Promise<void>((r) => { free = r })
        let acquired!: () => void
        const got = new Promise<void>((r) => { acquired = r })
        const tx = pg().transaction(async (trx: any) => withOrderCreditLock(trx, tenantId, orderId, async () => { acquired(); await gate }))
        await got
        return { free: async () => { free(); await tx } }
      }
      /** Holds an arbitrary advisory-lock key (used for the retired key format: it must block nothing). */
      const holdRawKey = async (key: string) => {
        let free!: () => void
        const gate = new Promise<void>((r) => { free = r })
        let acquired!: () => void
        const got = new Promise<void>((r) => { acquired = r })
        const tx = pg().transaction(async (trx: any) => { await trx.raw("select pg_advisory_xact_lock(hashtextextended(?, 0))", [key]); acquired(); await gate })
        await got
        return { free: async () => { free(); await tx } }
      }
      const raceWith = async (p: Promise<any>, ms = 700) => Promise.race([p.then(() => "done", () => "done"), new Promise((r) => setTimeout(() => r("pending"), ms))])

      it("barrier: the release handler waits for the order's credit lock and then completes with the same result", async () => {
        const { order, eventId } = await heldCancellation()
        const pv = await preview()
        const lock = await holdLock(t.A.tenant.id, order.id)
        const attempt = releaseHeldEvents(c(), base({ eventIds: pv.event_ids, digest: pv.digest, by: platform.id }))
        try {
          expect(await raceWith(attempt)).toBe("pending")
          expect((await one(eventId)).status).toBe("held")
        } finally { await lock.free() }
        expect(await attempt).toMatchObject({ released: 1, event_ids: [eventId] })
        expect((await one(eventId)).status).toBe("pending")
      })

      it("barrier: a credit-deciding emitter (return, standalone refund, cancellation) waits for the same lock; a non-credit emitter (invoice) does not", async () => {
        const order = await realOrder(t.A)
        await emitOrderInvoiced(c(), order.id, null, ON)
        await capturedPayment(order.id, "pay_lock_1", 11.539)
        await refundRow("pay_lock_1", "refund_lock_1", 3)
        const retId = await receivedReturn(order)
        const lock = await holdLock(t.A.tenant.id, order.id)
        const ret = emitOrderReturned(c(), order.id, retId, null, ON)
        const ref = emitPaymentRefunded(c(), "pay_lock_1", null, ON)
        const can = emitOrderCancelled(c(), order.id, null, ON)
        let outs: any, otherOut: any
        try {
          outs = await Promise.all([raceWith(ret), raceWith(ref), raceWith(can)])
          const other = await realOrder(t.A)
          otherOut = await raceWith(emitOrderInvoiced(c(), other.id, null, ON), 5000)   // no lock for a non-credit type, and another order is never blocked
        } finally { await lock.free() }
        expect(outs).toEqual(["pending", "pending", "pending"])
        expect(otherOut).toBe("done")
        await Promise.all([ret, ref, can])
        expect(await creditSum(order.id)).toBeLessThanOrEqual(HELD_ORDER_TOTAL + 1e-9)
      })

      it("single key: the lock is `sedra:order-credit:<tenant>:<order>`; a lock held on the retired `<tenant>:credit:<order>` key blocks nothing (the barrier tests above hold the real key and do block)", async () => {
        const { order, eventId } = await heldCancellation()
        expect(orderCreditKey(t.A.tenant.id, order.id)).toBe(`sedra:order-credit:${t.A.tenant.id}:${order.id}`)
        const pv = await preview()
        const old = await holdRawKey(`${t.A.tenant.id}:credit:${order.id}`)
        let out: any
        try { out = await raceWith(releaseHeldEvents(c(), base({ eventIds: pv.event_ids, digest: pv.digest, by: platform.id })), 8000) } finally { await old.free() }
        expect(out).toBe("done")
        expect((await one(eventId)).status).toBe("pending")
      })

      it("no deadlock: two orders locked by concurrent callers in opposite order always complete (sorted acquisition)", async () => {
        const a = await realOrder(t.A), b = await realOrder(t.A)
        for (let i = 0; i < 8; i++) {
          const order: string[] = []
          const work = (tag: string) => async () => { order.push(tag); await new Promise((r) => setTimeout(r, 25)) }
          const res = await Promise.race([
            Promise.all([
              withOrderCreditLock(c(), t.A.tenant.id, [a.id, b.id], work("ab")),
              withOrderCreditLock(c(), t.A.tenant.id, [b.id, a.id], work("ba")),
              withOrderCreditLock(c(), t.A.tenant.id, [b.id, a.id], work("ba2")),
            ]).then(() => "done"),
            new Promise((r) => setTimeout(() => r("deadlock"), 20000)),
          ])
          expect(res).toBe("done")
          expect(order).toHaveLength(3)
        }
      })

      it("barrier: a lock on one order delays nothing on another order of the same tenant, nor on another tenant (release and emitters)", async () => {
        const a = await heldCancellation(t.A, "1")
        const b = await heldCancellation(t.B, "2")
        const pvB = await preview(t.B.tenant.id)
        const lock = await holdLock(t.A.tenant.id, a.order.id)
        let relB: any, sameTenant: any
        try {
          relB = await raceWith(releaseHeldEvents(c(), base({ tenantId: t.B.tenant.id, eventIds: pvB.event_ids, digest: pvB.digest })), 8000)
          const other = await realOrder(t.A)
          await emitOrderInvoiced(c(), other.id, null, ON)
          await capturedPayment(other.id, "pay_lock_other", 11.539)
          await refundRow("pay_lock_other", "refund_lock_other", 3)
          sameTenant = await raceWith(emitPaymentRefunded(c(), "pay_lock_other", null, ON), 8000)
        } finally { await lock.free() }
        expect(relB).toBe("done")
        expect(sameTenant).toBe("done")
        expect((await one(b.eventId)).status).toBe("pending")
        expect((await one(a.eventId)).status).toBe("held")
      })

      it("race: two concurrent standalone refunds that together exceed the invoice are never both credited (repeated)", async () => {
        for (let i = 0; i < 6; i++) {
          const order = await realOrder(t.A)
          await emitOrderInvoiced(c(), order.id, null, ON)   // #408: a refund's basis is the recorded invoice and it waits for that row; only the setup gains this step, every assertion is unchanged
          await capturedPayment(order.id, `pay_rr_${i}_a`, 6)
          await capturedPayment(order.id, `pay_rr_${i}_b`, 6)
          await refundRow(`pay_rr_${i}_a`, `refund_rr_${i}_a`, 6)
          await refundRow(`pay_rr_${i}_b`, `refund_rr_${i}_b`, 6)
          await Promise.all([emitPaymentRefunded(c(), `pay_rr_${i}_a`, null, ON), emitPaymentRefunded(c(), `pay_rr_${i}_b`, null, ON)])
          const sum = await creditSum(order.id)
          expect(sum).toBeLessThanOrEqual(HELD_ORDER_TOTAL + 1e-9)
          expect(sum).toBeGreaterThan(0)
        }
      })

      it("race: a cancellation and a standalone refund emitted concurrently never credit the invoice twice (repeated)", async () => {
        for (let i = 0; i < 6; i++) {
          const order = await realOrder(t.A)
          await emitOrderInvoiced(c(), order.id, null, ON)
          await capturedPayment(order.id, `pay_cr_${i}`, 11.539)
          await refundRow(`pay_cr_${i}`, `refund_cr_${i}`, 6)
          await Promise.all([emitOrderCancelled(c(), order.id, null, ON), emitPaymentRefunded(c(), `pay_cr_${i}`, null, ON)])
          expect(await creditSum(order.id)).toBeLessThanOrEqual(HELD_ORDER_TOTAL + 1e-9)
        }
      })

      it("race: a release of a held cancellation and a concurrent return never both credit the invoice; payloads are never rewritten (repeated)", async () => {
        for (let i = 0; i < 4; i++) {
          const { order, eventId } = await heldCancellation(t.A, `rv${i}`)
          const retId = await receivedReturn(order)
          const pv = await preview()
          const before = await one(eventId)
          const input = base({ eventIds: pv.event_ids, digest: pv.digest, by: platform.id })
          await Promise.allSettled([releaseHeldEvents(c(), input), emitOrderReturned(c(), order.id, retId, null, ON)])
          expect(await creditSum(order.id)).toBeLessThanOrEqual(HELD_ORDER_TOTAL + 1e-9)
          const after = await one(eventId)
          expect(after.payload_text).toBe(before.payload_text)
          expect(after.payload_md5).toBe(before.payload_md5)
          const returned = (await rows({ type: "order.returned" })).filter((r: any) => r.payload?.order_id === order.id && !["failed_permanent", "skipped"].includes(r.status))
          expect(!(after.status === "pending" && returned.length > 0)).toBe(true)   // exactly one of release / new return
        }
      })
    })
  },
})
