import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createOrderWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { OFFLINE_PROVIDER_ID, recordPayment, recordRefund, reversePayment } from "../../src/lib/foulad/offline-payments"
import { confirmExternalRefund, recordExternalRefund } from "../../src/lib/foulad/external-refunds"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { emitOrderCancelled, emitOrderInvoiced, emitOrderReturned, emitPaymentRefunded } from "../../src/lib/foulad/erp/emit"
import { releaseHeldEvents } from "../../src/lib/foulad/erp/release-held"
import { HELD_NOT_DEPLOYED } from "../../src/lib/foulad/erp/external-refund-event"
import { setRootContainer } from "../../src/lib/foulad/root-container"
import { DEVICE_MODULE } from "../../src/modules/device"
import { reportDispenseFailure } from "../../src/lib/foulad/devices"
import { getCapability } from "../../src/lib/foulad/registry"
import "../../src/lib/foulad/capabilities"

jest.setTimeout(900 * 1000)

/**
 * ONE cross-path spec for the ONE per-order financial lock (order-credit-lock.ts, key `sedra:order-credit:<tenant>:<order>`), on real PostgreSQL
 * and SYNTHETIC businesses and orders only (no provider is contacted, nothing is delivered). Every path that credits an order is raced against
 * every other on the SAME order and tenant: gateway refund (orders.refund), offline refund, external refund record and confirmation, offline
 * payment reversal, order cancellation (orders.cancel, the vending dispense-failure cancel and the order.cancelled emitter), the return emitter, the payment.refunded emitter and
 * the release of held ERP events.
 *
 * The spec does NOT import the lock: the test holds it with the literal key in plain SQL, so it also pins the key and fails if any path uses
 * another key (the old second key `<tenant>:credit:<order>` would not block anything here) or skips the lock.
 *
 *  1. Barrier tests, one per path: the test holds the lock on the order; the path must wait (not finish while it is held), and must complete,
 *     with its normal result, once the lock is released. The release path must also take the lock BEFORE any outbox row lock.
 *  2. Scope: a lock on another order, on the same order id of another tenant, never delays any path.
 *  3. Race loops on ONE order, all paths at once, N iterations: stored non-failed credits never exceed the eligible invoice amount, no payment
 *     is refunded beyond what it captured, the held event is byte-identical (payload md5, event id), every path finishes within a bound (no
 *     deadlock).
 *
 * Proof that each barrier fails when a path skips the lock: temporarily swap that call site for a pass-through and run `-t barrier`; the
 * production code has no switch for it.
 */
const ON = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "", SEDRA_ERP_STANDALONE_REFUND: "1" } as NodeJS.ProcessEnv
const OFF = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "", SEDRA_ERP_STANDALONE_REFUND: "" } as NodeJS.ProcessEnv
const RUNS = Number(process.env.SEDRA_CREDIT_RUNS ?? 5)
const HOLD_MS = 2500           // below the 4 s lock wait of a path, above the time any path needs to finish without a lock
const BOUND_MS = 120 * 1000    // a deadlock shows as a path that never finishes
const INVOICE = 11539          // 2 x 4.995 + 0.5 delivery, + 10% VAT, in thousandths of BHD
const WIDGET = 5495            // one returned widget, in thousandths
const dec = (v: unknown) => Math.round(Number(v) * 1000)
// The confirmer of an external refund must be a person other than the recorder (self confirmation is refused, inside the lock).
const CONFIRMER = "user_xp_confirmer"
const lockKey = (tenantId: string, orderId: string) => `sedra:order-credit:${tenantId}:${orderId}`

medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("credit lock, every path against every path (real PostgreSQL)", () => {
      const c = () => getContainer() as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const t: Record<string, any> = {}
      let n = 0
      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

      const owner = (tenant: any, id = `user_xp_${tenant.tenant.id}`) => ({ type: "user" as const, id, scopes: "*" as const, platformAdmin: false, memberships: { [tenant.tenant.id]: "owner" as const } })
      const ctx = (tenant: any, actorId?: string): any => ({ container: c(), actor: owner(tenant, actorId), tenantId: tenant.tenant.id, channel: "app", requestId: `req_xp${++n}`, idempotencyKey: `idem-xp-${n}`, approvedExecution: null })
      // A refund_in_progress (lock wait ended) changed nothing and is retryable: retried, never counted as a credit outcome.
      const settle = async <T>(fn: () => Promise<T>): Promise<T> => {
        for (let i = 0; ; i++) {
          try { return await fn() } catch (e: any) { if (e?.details?.reason === "refund_in_progress" && i < 12) continue; throw e }
        }
      }
      const raceWith = (p: Promise<any>, ms: number) => Promise.race([p.then(() => "done", () => "done"), sleep(ms).then(() => "pending")])
      const bounded = <T>(label: string, p: Promise<T>): Promise<T> =>
        Promise.race([p, sleep(BOUND_MS).then(() => { throw new Error(`deadlock suspected: ${label} did not finish within ${BOUND_MS} ms`) })]) as Promise<T>

      /** Holds the lock of (tenant, order) in its own transaction, with the literal key, until free() is called. */
      const holdLock = async (tenantId: string, orderId: string) => {
        let free!: () => void
        const gate = new Promise<void>((r) => { free = r })
        let acquired!: () => void
        const got = new Promise<void>((r) => { acquired = r })
        const tx = pg().transaction(async (trx: any) => {
          await trx.raw("select pg_advisory_xact_lock(hashtextextended(?, 0))", [lockKey(tenantId, orderId)])
          acquired(); await gate
        })
        await got
        return { free: async () => { free(); await tx } }
      }

      // ---------- fixtures ----------
      const realOrder = async (tenant: any) => {
        const { result } = await createOrderWorkflow(c()).run({
          input: { region_id: tenant.region_id, sales_channel_id: tenant.sales_channel_id, currency_code: "bhd", status: "pending", items: [{ title: "Synthetic widget", quantity: 2, unit_price: 4.995, tax_lines: [{ code: "VAT", rate: 10, description: "VAT 10%", provider_id: "tp_system" }] }], shipping_methods: [{ name: "Standard", amount: 0.5, tax_lines: [{ code: "VAT", rate: 10, description: "VAT 10%", provider_id: "tp_system" }] }], metadata: { created_by: "user:user_erp_staff" } } as any,
        })
        return result as any
      }
      const pay = async (orderId: string, id: string, providerId: string, amount: number, data: any = {}) => {
        const paymentSvc: any = c().resolve(Modules.PAYMENT)
        const link: any = c().resolve(ContainerRegistrationKeys.LINK)
        const [pc] = await paymentSvc.createPaymentCollections([{ currency_code: "bhd", amount }])
        await link.create({ [Modules.ORDER]: { order_id: orderId }, [Modules.PAYMENT]: { payment_collection_id: pc.id } })
        const raw = JSON.stringify({ value: String(amount), precision: 20 })
        await pg().raw(`insert into payment_session (id, currency_code, amount, raw_amount, provider_id, data, context, status, payment_collection_id, created_at, updated_at) values (?, 'bhd', ?, ?::jsonb, ?, '{}', '{}', 'authorized', ?, now(), now())`, [`payses_${id}`, amount, raw, providerId, pc.id])
        await pg().raw(`insert into payment (id, amount, raw_amount, currency_code, provider_id, data, payment_collection_id, payment_session_id, captured_at, created_at, updated_at) values (?, ?, ?::jsonb, 'bhd', ?, ?::jsonb, ?, ?, now(), now(), now())`, [id, amount, raw, providerId, JSON.stringify(data), pc.id, `payses_${id}`])
        await pg().raw(`insert into capture (id, amount, raw_amount, payment_id, created_by, created_at, updated_at) values (?, ?, ?::jsonb, ?, 'user_xp', now(), now())`, [`capt_${id}`, amount, raw, id])
      }
      const refundRow = (id: string, paymentId: string, amount: number) =>
        pg().raw(`insert into refund (id, amount, raw_amount, payment_id, created_by, status, created_at, updated_at) values (?, ?, ?::jsonb, ?, 'user_xp', 'succeeded', now(), now())`, [id, amount, JSON.stringify({ value: String(amount), precision: 20 }), paymentId])
      const refundedOn = async (paymentId: string) => dec((await pg().raw(`select coalesce(sum(amount), 0)::text as s from refund where payment_id = ? and deleted_at is null`, [paymentId])).rows[0].s)
      const receivedReturn = async (order: any, qty = 1) => {
        const orderSvc: any = c().resolve(Modules.ORDER)
        await orderSvc.registerFulfillment({ order_id: order.id, items: [{ id: order.items[0].id, quantity: 2 }] })
        const r = await orderSvc.createReturn({ order_id: order.id, items: [{ id: order.items[0].id, quantity: qty }] })
        await orderSvc.receiveReturn({ return_id: r.id, items: [{ id: order.items[0].id, quantity: qty }] })
        return r.id as string
      }
      const invoiced = async (tenant: any) => {
        const o = await realOrder(tenant)
        await emitOrderInvoiced(c(), o.id, null, ON)
        return o
      }

      /** Every outbox row of the order (a dead letter keeps only its source id), with the md5 of its stored payload. */
      const rows = async (tenant: any, orderId: string, sourceIds: string[] = []) =>
        (await pg().raw(`select id, event_id, type, status, last_error_reason, payload, md5(payload::text) as md5 from foulad_erp_outbox where tenant_id = ? and (payload->>'order_id' = ? or source_id = any(?)) and deleted_at is null order by event_id`, [tenant.tenant.id, orderId, sourceIds])).rows as any[]
      const live = (r: any) => !["failed_permanent", "skipped"].includes(r.status)
      /** What the stored, non-failed credits of the order add up to: refunds that name the invoice, returns, amount cancellations; a plain cancellation credits the remainder, so it fills the invoice up. */
      const creditSum = (rs: any[]) => {
        const all = rs.filter(live)
        const others = all.reduce((s, r) => s + (r.type === "payment.refunded" ? (r.payload.invoice_ref ? dec(r.payload.amount) : 0) : r.type === "order.returned" ? (r.payload.lines ?? []).reduce((q: number, l: any) => q + l.qty, 0) * WIDGET : r.type === "order.cancelled" && r.payload.credit_amount !== undefined ? dec(r.payload.credit_amount) : 0), 0)
        return all.some((r) => r.type === "order.cancelled" && r.payload.credit_amount === undefined) ? Math.max(others, INVOICE) : others
      }

      beforeAll(async () => {
        setRootContainer(c())
        for (const h of ["a", "b"]) {
          t[h] = await provisionTenant(c(), { handle: `credit-xpath-${h}`, name: `credit-xpath-${h}` })
          await ensureErpBusiness(c(), t[h].tenant.id, { booksStartAt: new Date(Date.now() - 864e5) })
          await setErpProvisioningState(c(), t[h].tenant.id, "ready")
        }
      })

      // ---------- the paths: each prepares its own order and returns the call that credits it ----------
      type Path = { name: string; prep: (tag: string) => Promise<{ order: any; run: () => Promise<any>; during?: () => Promise<void> }> }
      const heldRefund = async (o: any, tag: string, amount = 3) => {
        await pay(o.id, `pay_${tag}_h`, OFFLINE_PROVIDER_ID, 11.539)
        await refundRow(`refu_${tag}_h`, `pay_${tag}_h`, amount)
        const [r] = await emitPaymentRefunded(c(), `pay_${tag}_h`, null, OFF) as any[]
        expect(r.status).toBe("created")
        expect(r.row).toMatchObject({ status: "held", last_error_reason: HELD_NOT_DEPLOYED })
        return `ref_refu_${tag}_h:refunded`
      }
      const allow = { ...ON, SEDRA_ERP_RELEASE_HELD_ALLOWLIST: `${HELD_NOT_DEPLOYED}:payment.refunded` } as NodeJS.ProcessEnv
      const releaseInput = { tenantId: "", reasons: [HELD_NOT_DEPLOYED], env: allow }

      const paths: Path[] = [
        { name: "gateway refund (orders.refund)", prep: async (tag) => {
          const o = await invoiced(t.a)
          await pay(o.id, `pay_${tag}`, "pp_system_default", 11.539)
          return { order: o, run: () => (getCapability("orders.refund") as any).handler(ctx(t.a), { order_id: o.id, amount: 2 }) }
        } },
        { name: "offline refund (recordRefund)", prep: async (tag) => {
          const o = await invoiced(t.a)
          await pay(o.id, `pay_${tag}`, OFFLINE_PROVIDER_ID, 11.539)
          return { order: o, run: () => recordRefund(ctx(t.a), { target: { type: "order", id: o.id }, amount: 2, method: "cash_in_store", note: "cash returned", idempotency_key: `xp-off-${tag}` }) }
        } },
        { name: "external refund record", prep: async (tag) => {
          const o = await invoiced(t.a)
          await pay(o.id, `pay_${tag}`, "pp_benefit_sedra", 11.539, { gateway: "benefit", amount: 11.539, tenant_id: t.a.tenant.id, reference: `sess_${tag}` })
          return { order: o, run: () => recordExternalRefund(ctx(t.a), { order_id: o.id, provider: "benefit", provider_refund_reference: `BNF-${tag}`, amount: 2, currency_code: "bhd", confirmation_note: "seen in the provider portal" }) }
        } },
        { name: "external refund confirmation", prep: async (tag) => {
          const o = await invoiced(t.a)
          await pay(o.id, `pay_${tag}`, "pp_benefit_sedra", 11.539, { gateway: "benefit", amount: 11.539, tenant_id: t.a.tenant.id, reference: `sess_${tag}` })
          const rec: any = await recordExternalRefund(ctx(t.a), { order_id: o.id, provider: "benefit", provider_refund_reference: `BNF-${tag}`, amount: 2, currency_code: "bhd", confirmation_note: "seen in the provider portal" })
          return { order: o, run: () => confirmExternalRefund(ctx(t.a, CONFIRMER), rec.record.id, "checked in the portal") }
        } },
        { name: "offline payment reversal", prep: async (tag) => {
          const o = await invoiced(t.a)
          const rec: any = await recordPayment(ctx(t.a), { target: { type: "order", id: o.id }, amount: 5, method: "cash_in_store", reference: `rev-${tag}`, idempotency_key: `rev-${tag}`, allow_duplicate: true })
          return { order: o, run: () => reversePayment(ctx(t.a), rec.record.id, "recorded by mistake") }
        } },
        { name: "order cancellation (orders.cancel)", prep: async () => {
          const o = await invoiced(t.a)
          return { order: o, run: () => (getCapability("orders.cancel") as any).handler(ctx(t.a), { order_id: o.id, reason: "customer asked" }) }
        } },
        { name: "vending dispense-failure cancel (reportDispenseFailure)", prep: async (tag) => {
          const o = await invoiced(t.a)
          const device = { id: `dev_${tag}`, tenant_id: t.a.tenant.id }
          const vend = await c().resolve(DEVICE_MODULE).createVendTransactions({ device_id: device.id, tenant_id: t.a.tenant.id, order_id: o.id, status: "paid", items: [], currency_code: "bhd" })
          return { order: o, run: () => reportDispenseFailure(c(), device, vend.id, "jam") }
        } },
        { name: "order.cancelled emitter", prep: async () => {
          const o = await invoiced(t.a)
          return { order: o, run: () => emitOrderCancelled(c(), o.id, null, ON) }
        } },
        { name: "order.returned emitter", prep: async () => {
          const o = await invoiced(t.a)
          const retId = await receivedReturn(o)
          return { order: o, run: () => emitOrderReturned(c(), o.id, retId, null, ON) }
        } },
        { name: "payment.refunded emitter", prep: async (tag) => {
          const o = await invoiced(t.a)
          await pay(o.id, `pay_${tag}`, OFFLINE_PROVIDER_ID, 11.539)
          await refundRow(`refu_${tag}`, `pay_${tag}`, 3)
          return { order: o, run: () => emitPaymentRefunded(c(), `pay_${tag}`, null, ON) }
        } },
        { name: "release of held events", prep: async (tag) => {
          const o = await invoiced(t.a)
          const eventId = await heldRefund(o, tag)
          const input = { ...releaseInput, tenantId: t.a.tenant.id }
          const preview = await releaseHeldEvents(c(), { ...input, dryRun: true })
          expect(preview.event_ids).toEqual([eventId])
          return {
            order: o,
            run: () => releaseHeldEvents(c(), { ...input, eventIds: preview.event_ids, digest: preview.digest }),
            // While the release waits for the order lock it holds NO outbox row lock: the lock is first, the rows after.
            during: async () => {
              await pg().transaction(async (trx: any) => {
                await trx.raw("set local lock_timeout = '1500ms'")
                const { rows: locked } = await trx.raw("select id from foulad_erp_outbox where tenant_id = ? and event_id = ? for update nowait", [t.a.tenant.id, eventId])
                expect(locked).toHaveLength(1)
              })
            },
          }
        } },
      ]

      describe("barrier: the test holds the order's lock, every path waits and then completes", () => {
        for (const p of paths) {
          it(`barrier: ${p.name}`, async () => {
            const { order, run, during } = await p.prep(`b${++n}`)
            const lock = await holdLock(t.a.tenant.id, order.id)
            const attempt = run()
            let state: unknown
            try {
              state = await raceWith(attempt, HOLD_MS)
              if (during) await during()
            } finally { await lock.free() }
            expect(state).toBe("pending")
            await bounded(p.name, attempt)   // completes, with its normal result, once the lock is free
          })
        }
      })

      describe("scope: another order, the same order id of another tenant, never delays a path", () => {
        it("a lock on one order delays no path of another order of the same tenant, nor the same order id under another tenant's key", async () => {
          const prepared: any[] = []
          for (const p of paths) prepared.push({ p, ...(await p.prep(`s${++n}`)) })
          const foreign = await invoiced(t.a)
          const lockOther = await holdLock(t.a.tenant.id, foreign.id)                 // another order, same tenant
          const lockOtherTenant = await holdLock(t.b.tenant.id, prepared[0].order.id) // same order id as a path's order, other tenant's key
          const outs: string[] = []
          try {
            for (const x of prepared) outs.push(`${x.p.name}: ${await raceWith(x.run(), HOLD_MS * 4)}`)
          } finally { await lockOther.free(); await lockOtherTenant.free() }
          expect(outs).toEqual(paths.map((p) => `${p.name}: done`))
        })
      })

      describe("race loops: all paths at once on the same order and tenant", () => {
        it(`race: ${RUNS} iterations of every path together never credit the invoice twice, never rewrite the held event, never deadlock`, async () => {
          const allow2 = { ...allow }
          for (let k = 0; k < RUNS; k++) {
            const tag = `r${k}_${++n}`
            const o = await invoiced(t.a)
            // Payments: gateway (system default), offline, external (benefit), and one holding refund rows for the emitters.
            await pay(o.id, `pay_${tag}_g`, "pp_system_default", 11.539)
            await pay(o.id, `pay_${tag}_o`, OFFLINE_PROVIDER_ID, 11.539)
            await pay(o.id, `pay_${tag}_b`, "pp_benefit_sedra", 11.539, { gateway: "benefit", amount: 11.539, tenant_id: t.a.tenant.id, reference: `sess_${tag}` })
            await pay(o.id, `pay_${tag}_e`, OFFLINE_PROVIDER_ID, 11.539)
            await refundRow(`refu_${tag}_e1`, `pay_${tag}_e`, 5)
            await refundRow(`refu_${tag}_e2`, `pay_${tag}_e`, 5)
            const heldEventId = await heldRefund(o, tag, 2)
            const heldBefore = (await rows(t.a, o.id)).find((r) => r.event_id === heldEventId)
            const pendingExt: any = await recordExternalRefund(ctx(t.a), { order_id: o.id, provider: "benefit", provider_refund_reference: `BNF-${tag}-pre`, amount: 1, currency_code: "bhd", confirmation_note: "seen in the provider portal" })
            const retId = await receivedReturn(o)
            const device = { id: `dev_${tag}`, tenant_id: t.a.tenant.id }
            const vend = await c().resolve(DEVICE_MODULE).createVendTransactions({ device_id: device.id, tenant_id: t.a.tenant.id, order_id: o.id, status: "paid", items: [], currency_code: "bhd" })
            const input = { ...releaseInput, tenantId: t.a.tenant.id, env: allow2 }
            const preview = await releaseHeldEvents(c(), { ...input, dryRun: true })
            const started = Date.now()
            const tasks: [string, () => Promise<any>][] = [
              ["gateway refund 1", () => (getCapability("orders.refund") as any).handler(ctx(t.a), { order_id: o.id, amount: 7 })],
              ["gateway refund 2", () => (getCapability("orders.refund") as any).handler(ctx(t.a), { order_id: o.id, amount: 7 })],
              ["offline refund 1", () => recordRefund(ctx(t.a), { target: { type: "order", id: o.id }, amount: 7, method: "cash_in_store", note: "cash returned", idempotency_key: `xp-off-${tag}-1` })],
              ["offline refund 2", () => recordRefund(ctx(t.a), { target: { type: "order", id: o.id }, amount: 7, method: "cash_in_store", note: "cash returned", idempotency_key: `xp-off-${tag}-2` })],
              ["external record 1", () => recordExternalRefund(ctx(t.a), { order_id: o.id, provider: "benefit", provider_refund_reference: `BNF-${tag}-a`, amount: 7, currency_code: "bhd", confirmation_note: "seen in the provider portal" })],
              ["external record 2", () => recordExternalRefund(ctx(t.a), { order_id: o.id, provider: "benefit", provider_refund_reference: `BNF-${tag}-b`, amount: 7, currency_code: "bhd", confirmation_note: "seen in the provider portal" })],
              ["external confirm", () => confirmExternalRefund(ctx(t.a, CONFIRMER), pendingExt.record.id, "checked in the portal")],
              ["dispense-failure cancel", () => reportDispenseFailure(c(), device, vend.id, "jam")],
              ["orders.cancel", () => (getCapability("orders.cancel") as any).handler(ctx(t.a), { order_id: o.id, reason: "customer asked" })],
              ["order.cancelled emitter 1", () => emitOrderCancelled(c(), o.id, null, ON)],
              ["order.cancelled emitter 2", () => emitOrderCancelled(c(), o.id, null, ON)],
              ["order.returned emitter", () => emitOrderReturned(c(), o.id, retId, null, ON)],
              ["payment.refunded emitter e", () => emitPaymentRefunded(c(), `pay_${tag}_e`, null, ON)],
              ["payment.refunded emitter g", () => emitPaymentRefunded(c(), `pay_${tag}_g`, null, ON)],
              ["payment.refunded emitter o", () => emitPaymentRefunded(c(), `pay_${tag}_o`, null, ON)],
              ["release 1", () => releaseHeldEvents(c(), { ...input, eventIds: preview.event_ids, digest: preview.digest })],
              ["release 2", () => releaseHeldEvents(c(), { ...input, eventIds: preview.event_ids, digest: preview.digest })],
            ]
            const res = await bounded(`iteration ${k}`, Promise.allSettled(tasks.map(([, f]) => settle(f))))
            const elapsed = Date.now() - started
            // Every failure is a refusal with a stable reason, never a crash or a lock error.
            res.forEach((r, i) => {
              if (r.status === "rejected") expect({ path: tasks[i][0], reason: (r.reason as any)?.details?.reason ?? (r.reason as any)?.code }).not.toMatchObject({ reason: undefined })
              if (r.status === "rejected") expect({ path: tasks[i][0], reason: (r.reason as any)?.details?.reason }).not.toMatchObject({ reason: "refund_in_progress" })
            })
            const sourceIds = [`refu_${tag}_e1`, `refu_${tag}_e2`, `refu_${tag}_h`]
            // A final sequential sweep judges every refund row that exists now (the race itself may have emitted them or not).
            for (const suffix of ["g", "o", "b", "e", "h"]) await emitPaymentRefunded(c(), `pay_${tag}_${suffix}`, null, ON)
            const stored = await rows(t.a, o.id, sourceIds)
            expect(creditSum(stored)).toBeLessThanOrEqual(INVOICE)
            for (const suffix of ["g", "o", "b", "e", "h"]) expect(await refundedOn(`pay_${tag}_${suffix}`)).toBeLessThanOrEqual(11539)
            expect(new Set(stored.map((r) => r.event_id)).size).toBe(stored.length)
            // The held event keeps its event id and its bytes whatever happened to it (released or still held).
            const heldAfter = stored.find((r) => r.event_id === heldEventId)
            expect(heldAfter).toBeDefined()
            expect(heldAfter.md5).toBe(heldBefore.md5)
            expect(heldAfter.payload).toEqual(heldBefore.payload)
            expect(elapsed).toBeLessThan(BOUND_MS)
          }
        })
      })
    })
  },
})
