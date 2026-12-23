import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createOrderWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { ERP_MODULE } from "../../src/modules/erp"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { enqueueErpEvent, type ErpActor } from "../../src/lib/foulad/erp/outbox"
import { emitOrderCancelled, emitOrderInvoiced, emitPaymentRefunded } from "../../src/lib/foulad/erp/emit"
import { releaseHeldEvents } from "../../src/lib/foulad/erp/release-held"
import { withOrderCreditLock } from "../../src/lib/foulad/order-credit-lock"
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
 * Release-time revalidation (real PostgreSQL), inside the approval-gated release (#400 planRelease): a held financial event is released only
 * if its stored amount is still valid against the invoice's CURRENT outstanding credit and the CURRENT filed VAT periods, judged under the
 * row locks; otherwise it stays held exactly as stored with a clear reason, the approval is bound to the verdict, and nothing is rewritten.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("ERP release-time revalidation through accounting.release_held", () => {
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
      const state = async () => (await pg().raw("select event_id, tenant_id, status, last_error_reason, attempts, depends_on::text as depends_on, md5(payload::text) as payload_md5, payload::text as payload_text, meta::text as meta_text from foulad_erp_outbox order by event_id")).rows as any[]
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

      it("OFF by default: with the allowlist unset the preview and the handler both refuse (release_allowlist_empty) and nothing moves", async () => {
        const { eventId } = await heldCancellation()
        delete process.env.SEDRA_ERP_RELEASE_HELD_ALLOWLIST
        const before = await state()
        expect(await call({ reasons: [HOLD] }, true)).toMatchObject({ ok: false, error: { details: { reason: "release_allowlist_empty" } } })
        expect(await call({ reasons: [HOLD] })).toMatchObject({ ok: false, error: { details: { reason: "release_allowlist_empty" } } })
        await expect(releaseHeldEvents(c(), base({ eventIds: [eventId], digest: "a".repeat(64) }))).rejects.toMatchObject({ details: { reason: "release_allowlist_empty" } })
        await expect(releaseHeldEvents(c(), base({ dryRun: true }))).rejects.toMatchObject({ details: { reason: "release_allowlist_empty" } })
        expect(await state()).toEqual(before)
      })

      it("unchanged state: preview (verdict ok) -> digest -> approval releases the held cancellation exactly once, with its stored event", async () => {
        const { row, eventId } = await heldCancellation()
        const before = await one(eventId)
        const pv = await preview()
        expect(pv).toMatchObject({ released: 1, event_ids: [eventId] })
        expect(pv.by_reason[HOLD]).toMatchObject({ held: 1, released: 1, blocked_revalidation: 0 })
        expect(pv.revalidation).toEqual([expect.objectContaining({ event_id: eventId, ok: true, stored: "9.539", outstanding: "9.539" })])
        expect((await one(eventId)).status).toBe("held")   // a dry run changes nothing
        const p: any = await call({ reasons: [HOLD], event_ids: pv.event_ids, digest: pv.digest })
        expect(p).toMatchObject({ ok: true, status: "pending_approval" })
        expect(await one(eventId)).toEqual(before)          // asking releases nothing
        const done: any = await decideApproval(c(), owner(), p.approval_id, "approve")
        expect(done.status).toBe("executed")
        expect(done.result.data.event_ids).toEqual([eventId])
        const after = await one(eventId)
        expect(after).toMatchObject({ status: "pending", last_error_reason: null, payload_md5: before.payload_md5, payload_text: before.payload_text, depends_on: before.depends_on, event_id: eventId })
        expect(JSON.parse(after.meta_text).released).toMatchObject({ from: HOLD, from_status: "held", by: platform.id, digest: pv.digest })
        expect((await byId(eventId)).payload).toEqual(row.payload)
        expect((await preview()).event_ids).toEqual([])      // nothing left to release
        expect(await rows({ event_id: eventId })).toHaveLength(1)
      })

      it("a credit recorded between hold and release: blocked credit_exceeds_outstanding, the row exactly as stored, never released", async () => {
        const { order, eventId } = await heldCancellation()
        await returnAfterHold(order, t.A.tenant.id)
        const before = await state()
        const pv = await preview()
        expect(pv).toMatchObject({ released: 0, event_ids: [] })
        expect(pv.by_reason[HOLD]).toMatchObject({ held: 1, released: 0, blocked_revalidation: 1 })
        expect(pv.blocked[0]).toMatchObject({ event_id: eventId, reason: HOLD })
        expect(pv.blocked[0].detail).toMatch(/^revalidate:credit_exceeds_outstanding:9\.539>/)
        expect(pv.revalidation[0]).toMatchObject({ event_id: eventId, ok: false, reason: "credit_exceeds_outstanding", stored: "9.539" })
        expect(await state()).toEqual(before)               // nothing written, not even a note
        // Binding the blocked id explicitly changes nothing: the release set is empty, so the call is refused as drift and the row is untouched.
        await expect(releaseHeldEvents(c(), base({ eventIds: [eventId], digest: pv.digest }))).rejects.toMatchObject({ details: { reason: "release_set_changed" } })
        expect(await state()).toEqual(before)
      })

      it("drift between preview and execution: a credit recorded after the approval request voids it (release_set_changed), nothing is released", async () => {
        const { order, eventId } = await heldCancellation()
        const pv = await preview()
        expect(pv.event_ids).toEqual([eventId])
        const p: any = await call({ reasons: [HOLD], event_ids: pv.event_ids, digest: pv.digest })
        expect(p.status).toBe("pending_approval")
        await returnAfterHold(order, t.A.tenant.id)         // the live state moves while the approval waits
        const before = await state()
        await expect(releaseHeldEvents(c(), base({ eventIds: pv.event_ids, digest: pv.digest }))).rejects.toMatchObject({ details: { reason: "release_set_changed" } })
        const done: any = await decideApproval(c(), owner(), p.approval_id, "approve").catch((e: any) => e)
        expect(JSON.stringify(done)).toMatch(/release_set_changed/)
        expect(await state()).toEqual(before)
        expect((await one(eventId)).status).toBe("held")
      })

      it("a credit that no longer applies (earlier refund dead-lettered): stored amount differs from the remaining credit now -> amount_changed, event untouched", async () => {
        const { eventId } = await heldCancellation()
        await pg().raw(`update foulad_erp_outbox set status = 'failed_permanent' where type = 'payment.refunded' and tenant_id = ?`, [t.A.tenant.id])
        const before = await state()
        const pv = await preview()
        expect(pv).toMatchObject({ released: 0 })
        expect(pv.revalidation[0]).toMatchObject({ event_id: eventId, ok: false, reason: "amount_changed", stored: "9.539", outstanding: "11.539" })
        expect(pv.by_reason[HOLD]).toMatchObject({ blocked_revalidation: 1 })
        expect(await state()).toEqual(before)
      })

      it("a filed VAT period containing the event's date blocks it (closed_period); the row is untouched", async () => {
        const { eventId } = await heldCancellation()
        const vat = { type: "vat.period_closed", event_id: "vat_syn_period_1", period_start: "2020-01-01", period_end: "2099-12-31", return_reference: "SYN-RET-1" }
        await enqueueErpEvent(c(), { tenantId: t.A.tenant.id, type: "vat.period_closed", eventId: vat.event_id, sourceId: "vat_syn_period_1", event: vat as any, actor: SYSTEM }, ON)
        const before = await state()
        const pv = await preview()
        expect(pv).toMatchObject({ released: 0 })
        expect(pv.by_reason[HOLD]).toMatchObject({ blocked_revalidation: 1 })
        expect(pv.revalidation[0]).toMatchObject({ event_id: eventId, ok: false, reason: "closed_period" })
        expect(await state()).toEqual(before)
      })

      it("concurrent executions bound to the same preview release the event once", async () => {
        const { eventId } = await heldCancellation()
        const pv = await preview()
        const input = base({ eventIds: pv.event_ids, digest: pv.digest, by: platform.id })
        const res = await Promise.allSettled([releaseHeldEvents(c(), input), releaseHeldEvents(c(), input), releaseHeldEvents(c(), input)])
        expect(res.filter((x) => x.status === "fulfilled")).toHaveLength(1)
        for (const r of res) if (r.status === "rejected") expect((r.reason as any).details.reason).toBe("release_set_changed")
        expect(await rows({ event_id: eventId })).toHaveLength(1)
        expect((await byId(eventId)).status).toBe("pending")
      })

      it("a credit recorded while the release transaction waits for the row lock is seen (the credit read is taken under the lock)", async () => {
        const { order, eventId } = await heldCancellation()
        const pv = await preview()
        const input = base({ eventIds: pv.event_ids, digest: pv.digest, by: platform.id })
        // Hold the row lock in another connection, start the release (it blocks on `for update`), record the credit, then let go.
        let release!: () => void
        const gate = new Promise<void>((r) => { release = r })
        const holder = pg().transaction(async (trx: any) => {
          await trx.raw(`select id from foulad_erp_outbox where tenant_id = ? and event_id = ? for update`, [t.A.tenant.id, eventId])
          await gate
        })
        await new Promise((r) => setTimeout(r, 300))
        const attempt = releaseHeldEvents(c(), input).then((r) => ({ ok: true as const, r }), (e) => ({ ok: false as const, e }))
        await new Promise((r) => setTimeout(r, 300))
        await returnAfterHold(order, t.A.tenant.id)
        release(); await holder
        const out: any = await attempt
        expect(out.ok).toBe(false)
        expect(out.e.details.reason).toBe("release_set_changed")
        expect((await one(eventId)).status).toBe("held")
      })

      /** Holds #409's order credit lock (`sedra:order-credit:<tenant>:<order>`) in its own transaction until `free()`. */
      const holdLock = async (tenantId: string, orderId: string) => {
        let free!: () => void
        const gate = new Promise<void>((r) => { free = r })
        let acquired!: () => void
        const got = new Promise<void>((r) => { acquired = r })
        const tx = pg().transaction(async (trx: any) => withOrderCreditLock(trx, tenantId, orderId, async () => { acquired(); await gate }))
        await got
        return { free: async () => { free(); await tx } }
      }
      const settled = (p: Promise<any>) => p.then((r) => ({ ok: true as const, r }), (e) => ({ ok: false as const, e }))
      /** Preview, then start the bound release while the test holds the order lock; `change` commits while the release waits; then the lock is freed. */
      const releaseWaitingForLock = async (order: any, eventId: string, change?: () => Promise<void>) => {
        const pv = await preview()
        expect(pv.event_ids).toEqual([eventId])
        const before = await one(eventId)
        const lock = await holdLock(t.A.tenant.id, order.id)
        const attempt = settled(releaseHeldEvents(c(), base({ eventIds: pv.event_ids, digest: pv.digest, by: platform.id })))
        await new Promise((r) => setTimeout(r, 400))
        expect((await one(eventId)).status).toBe("held")                // it is waiting for the lock: nothing has moved
        if (change) await change()                                      // committed while the release waits (the writer holds the lock, like every credit path)
        await lock.free()
        return { out: await attempt, before }
      }

      it("order state is read after the lock is held: positive control (nothing changed while waiting) still releases", async () => {
        const { order, eventId } = await heldCancellation()
        const { out, before } = await releaseWaitingForLock(order, eventId)
        expect(out.ok).toBe(true)
        const after = await one(eventId)
        expect(after).toMatchObject({ status: "pending", payload_md5: before.payload_md5 })
      })

      it("a credit (return) committed while the release waits for the lock is seen: the release is voided, the row stays held, payload untouched", async () => {
        const { order, eventId } = await heldCancellation()
        const { out, before } = await releaseWaitingForLock(order, eventId, () => returnAfterHold(order, t.A.tenant.id))
        expect(out.ok).toBe(false)
        expect((out as any).e.details.reason).toBe("release_set_changed")
        expect(await one(eventId)).toEqual(before)
      })

      it("an invoice amendment committed while the release waits (order line price lowered) is seen: blocked, row and payload untouched", async () => {
        const { order, eventId } = await heldCancellation()
        const { out, before } = await releaseWaitingForLock(order, eventId, async () => {
          await pg().raw(`update order_line_item set unit_price = 1, raw_unit_price = ?::jsonb where id in (select item_id from order_item where order_id = ?)`, [JSON.stringify({ value: "1", precision: 20 }), order.id])
        })
        expect(out.ok).toBe(false)
        expect((out as any).e.details.reason).toBe("release_set_changed")
        expect(await one(eventId)).toEqual(before)
        const pv = await preview()                                      // and the live state now blocks it with a reason
        expect(pv.event_ids).toEqual([])
        expect(pv.revalidation[0]).toMatchObject({ event_id: eventId, ok: false })
        expect(["amount_changed", "credit_exceeds_outstanding"]).toContain(pv.revalidation[0].reason)
      })

      it("a refund dead-lettered while the release waits changes the remaining correction: seen, blocked, payload untouched", async () => {
        const { order, eventId } = await heldCancellation()
        const { out, before } = await releaseWaitingForLock(order, eventId, async () => { await pg().raw(`update foulad_erp_outbox set status = 'failed_permanent' where type = 'payment.refunded' and tenant_id = ?`, [t.A.tenant.id]) })
        expect(out.ok).toBe(false)
        expect((out as any).e.details.reason).toBe("release_set_changed")
        expect(await one(eventId)).toEqual(before)
      })

      it("a later next_attempt_at is kept by the release; an earlier one becomes the release time (the column is NOT NULL)", async () => {
        const future = new Date(Date.now() + 36 * 3600_000)
        const now = new Date(Date.now() + 3600_000)
        for (const [label, setTo, expected] of [["future", future, future], ["earlier", new Date(Date.now() - 7 * 864e5), now]] as const) {
          const { eventId } = await heldCancellation(t.A, `na_${label}`)
          await pg().raw(`update foulad_erp_outbox set next_attempt_at = ? where event_id = ?`, [setTo, eventId])
          const pv = await preview()
          expect(pv.event_ids).toEqual([eventId])
          await releaseHeldEvents(c(), base({ eventIds: pv.event_ids, digest: pv.digest, now }))
          const { rows } = await pg().raw(`select status, next_attempt_at from foulad_erp_outbox where event_id = ?`, [eventId])
          expect(rows[0].status).toBe("pending")
          expect(new Date(rows[0].next_attempt_at).getTime()).toBe(expected.getTime())
        }
      })

      it("tenant isolation: another business's release never touches or blocks this business's held event, and its credits do not count", async () => {
        const { eventId } = await heldCancellation(t.A, "1")
        const b = await heldCancellation(t.B, "2")
        const bBefore = await one(b.eventId)
        await returnAfterHold(b.order, t.B.tenant.id)       // B's credit blocks B's cancellation only
        expect((await preview(t.B.tenant.id)).event_ids).toEqual([])
        expect(await one(b.eventId)).toEqual(bBefore)
        const pv = await preview()
        expect(pv.event_ids).toEqual([eventId])
        const out = await releaseHeldEvents(c(), base({ eventIds: pv.event_ids, digest: pv.digest }))
        expect(out).toMatchObject({ released: 1, event_ids: [eventId] })
        expect(await one(b.eventId)).toEqual(bBefore)
      })
    })
  },
})
