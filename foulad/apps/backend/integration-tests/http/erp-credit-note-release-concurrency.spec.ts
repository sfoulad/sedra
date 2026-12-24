import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { createOrderWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { ERP_MODULE } from "../../src/modules/erp"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { deliverDue, enqueueErpEvent, type ErpActor, type Sender } from "../../src/lib/foulad/erp/outbox"
import { revalidateCreditNoteHolds } from "../../src/lib/foulad/erp/credit-note-hold"
import { releaseHeldEvents } from "../../src/lib/foulad/erp/release-held"
import { reconcileBusiness } from "../../src/lib/foulad/erp/sweep"
import { withOrderCreditLock } from "../../src/lib/foulad/order-credit-lock"
import { buildCancelledEvent, buildRefundedEvent } from "../../src/lib/foulad/erp/events"
import type { ErpOutcome } from "../../src/lib/foulad/erp/client"

// SYNTHETIC data only; the ERP is a test fake (no gateway, no provider). The only stub is a pass-through wrapper of the release-time
// revalidation, used as a barrier point: it runs a hook after the credit-note assessment of the plan and before the final re-check.
jest.mock("../../src/lib/foulad/erp/release-revalidate", () => {
  const actual = jest.requireActual("../../src/lib/foulad/erp/release-revalidate")
  return {
    ...actual,
    revalidateForRelease: async (...args: any[]) => {
      const hook = (globalThis as any).__onRevalidate
      if (hook && args[3]?.trx) { (globalThis as any).__onRevalidate = undefined; await hook() }
      return actual.revalidateForRelease(...args)
    },
  }
})

jest.setTimeout(240 * 1000)
const HOLD = "erp_credit_note_open"
const BARRIER = 424242

/** A credit-note release decision cannot be invalidated by a concurrent credit change (real PostgreSQL). */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("credit_note_open release: the assessment holds until commit", () => {
      const ON = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "" } as NodeJS.ProcessEnv
      const RELEASE_ON = { ...ON, SEDRA_ERP_RELEASE_HELD_ALLOWLIST: `${HOLD}:order.cancelled` } as NodeJS.ProcessEnv
      const CFG = { url: "http://erp-gateway.invalid", keyId: "core-test", secret: "not-a-real-secret", timeoutMs: 2000 }
      const SYSTEM: ErpActor = { type: "system", id: null, correlation_id: null }
      const t: Record<string, any> = {}
      const c = () => getContainer() as any
      const erp = () => c().resolve(ERP_MODULE) as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const byId = async (eventId: string) => (await erp().listErpOutboxEvents({ event_id: eventId }, { take: 1 }))[0]
      const enq = (type: string, event: any, sourceId: string, dependsOn: string[] = []) =>
        enqueueErpEvent(c(), { tenantId: t.tenant.id, type: type as any, eventId: event.event_id, sourceId, event, actor: SYSTEM, dependsOn }, ON)
      const ok = (ev: any): ErpOutcome => ({ kind: "applied", document: `ACC-${String(ev.event_id).length}`, status: 200, duplicate: false })
      const deliver = (send: Sender) => deliverDue(c(), { env: ON, config: CFG, send })
      const release = (extra: any) => releaseHeldEvents(c(), { tenantId: t.tenant.id, reasons: [HOLD], env: RELEASE_ON, ...extra })
      const raceWith = async (p: Promise<any>, ms = 1500) => Promise.race([p.then(() => "done", () => "done"), new Promise((r) => setTimeout(() => r("pending"), ms))])

      beforeEach(async () => {
        const tenants: any = c().resolve(TENANT_MODULE)
        const r = await provisionTenant(c(), { handle: "erp-cn-release-conc", name: "erp-cn-release-conc" })
        await tenants.updateTenants({ id: r.tenant.id, settings: { ...(r.tenant.settings ?? {}), test_business: true } })
        await ensureErpBusiness(c(), r.tenant.id, { booksStartAt: new Date(Date.now() - 864e5 * 90) })
        await setErpProvisioningState(c(), r.tenant.id, "ready")
        Object.assign(t, r)
      })
      afterEach(() => { (globalThis as any).__onRevalidate = undefined })

      /** A real order, invoice applied, cancellation held on credit_note_open, related refund then applied: an eligible hold. */
      const eligibleHold = async () => {
        const { result } = await createOrderWorkflow(c()).run({ input: { region_id: t.region_id, sales_channel_id: t.sales_channel_id, currency_code: "bhd", status: "pending", items: [{ title: "Synthetic widget", quantity: 2, unit_price: 4.995, tax_lines: [{ code: "VAT", rate: 10, description: "VAT 10%", provider_id: "tp_system" }] }] } as any })
        const orderId = (result as any).id as string
        const anchor = `ord_${orderId}:invoiced`
        await enq("order.invoiced", { type: "order.invoiced", event_id: anchor, order_id: orderId, date: "2026-12-04", customer_id: "cus_test", customer_name: "Test Shopper", lines: [{ sku: "SYN-WIDGET", qty: 1, price: 4.995 }] }, orderId)
        const cn = (buildCancelledEvent({ id: orderId, currency_code: "bhd", canceled_at: new Date() } as any, {}) as any).event
        const rf = (buildRefundedEvent({ id: `ref_${orderId}`, amount: 5, created_at: new Date() }, orderId, "bhd", {}) as any).event
        await enq("order.cancelled", cn, orderId, [anchor])
        await enq("payment.refunded", rf, `ref_${orderId}`, [anchor])
        const refusing: Sender = async (_cfg, _b, req) => (req.event.type === "order.cancelled" ? { kind: "permanent", reason: "http_422:rejected", status: 422, code: "credit_note_open" } : ok(req.event))
        await deliver(refusing); await deliver(refusing); await deliver(refusing)
        expect((await byId(cn.event_id)).status).toBe("held")
        expect((await byId(rf.event_id)).status).toBe("applied")
        return { orderId, cn, rf }
      }

      /** Stops the release inside its transaction at the held -> pending write (every check is already done, nothing is committed). */
      const writeBarrier = async () => {
        await pg().raw(`create or replace function it_release_barrier() returns trigger as $$ begin perform pg_advisory_xact_lock(${BARRIER}); return new; end $$ language plpgsql`)
        await pg().raw(`create trigger it_release_barrier before update on foulad_erp_outbox for each row when (old.status = 'held' and new.status = 'pending') execute function it_release_barrier()`)
        let free!: () => void
        const gate = new Promise<void>((r) => { free = r })
        let acquired!: () => void
        const got = new Promise<void>((r) => { acquired = r })
        const tx = pg().transaction(async (trx: any) => { await trx.raw(`select pg_advisory_xact_lock(${BARRIER})`); acquired(); await gate })
        await got
        return {
          reached: async () => {
            for (let i = 0; i < 200; i++) {
              const { rows } = await pg().raw(`select 1 from pg_locks where locktype = 'advisory' and objid = ${BARRIER} and not granted`)
              if (rows.length) return true
              await new Promise((r) => setTimeout(r, 50))
            }
            return false
          },
          free: async () => { free(); await tx },
          drop: async () => { await pg().raw("drop trigger if exists it_release_barrier on foulad_erp_outbox"); await pg().raw("drop function if exists it_release_barrier()") },
        }
      }

      it("barrier: the reconciliation requeue (no credit lock) cannot take back the applied refund between the decision and the commit", async () => {
        const { cn, rf } = await eligibleHold()
        const p = await release({ dryRun: true })
        expect(p.event_ids).toEqual([cn.event_id])
        const barrier = await writeBarrier()
        try {
          const running = release({ eventIds: p.event_ids, digest: p.digest })
          running.catch(() => null)
          expect(await barrier.reached()).toBe(true)
          // ERP "does not know" the refund: the real reconciliation moves it applied -> pending, which would make the hold ineligible.
          const requeue = reconcileBusiness(c(), t.tenant.id, { env: ON, config: CFG, minAgeMs: 0, now: new Date(Date.now() + 1000), reconcile: async (_cfg, _b, ids) => ({ kind: "ok", found: Object.fromEntries(ids.filter((id) => id !== rf.event_id).map((id) => [id, {}])) }) as any })
          requeue.catch(() => null)
          const state = await raceWith(requeue)
          const seenDuringRelease = (await byId(rf.event_id)).status
          await barrier.free()
          expect({ state, seenDuringRelease }).toEqual({ state: "pending", seenDuringRelease: "applied" })
          expect((await running).event_ids).toEqual([cn.event_id])
          expect((await requeue).requeued).toBe(1)   // it proceeds once the release has committed
          expect((await byId(cn.event_id)).status).toBe("pending")
        } finally {
          await barrier.free()
          await barrier.drop()
        }
      })

      it("barrier: a refund row written without the lock after the plan's assessment voids the release at the final re-check", async () => {
        const { orderId, cn, rf } = await eligibleHold()
        const before = await byId(cn.event_id)
        const p = await release({ dryRun: true })
        let ran = false
        ;(globalThis as any).__onRevalidate = async () => {
          ran = true
          // A plain refund of an existing credit note (no invoice_ref): it moves no amount, so only the credit-note assessment can see it.
          const late = { ...rf, event_id: `ref_late_${orderId}:refunded` }
          const source = await byId(rf.event_id)
          await erp().createErpOutboxEvents({ event_id: late.event_id, tenant_id: t.tenant.id, erp_business_id: source.erp_business_id, type: "payment.refunded", source_id: `ref_late_${orderId}`, payload: late, actor_type: "system", status: "pending", attempts: 0, next_attempt_at: new Date(), depends_on: [] })
        }
        await expect(release({ eventIds: p.event_ids, digest: p.digest })).rejects.toMatchObject({ details: { reason: "release_set_changed", recheck: "credit_note:related_refund_waiting" } })
        expect(ran).toBe(true)
        const after = await byId(cn.event_id)
        expect(after.status).toBe("held")
        expect(after.payload).toEqual(before.payload)
        expect(after.meta).toEqual(before.meta)
      })

      /** Holds the order's credit lock in another transaction until `free()`. The caller's own async chain does not hold it. */
      const holdOrderLock = async (orderId: string) => {
        let free!: () => void
        const gate = new Promise<void>((r) => { free = r })
        let acquired!: () => void
        const got = new Promise<void>((r) => { acquired = r })
        const tx = pg().transaction(async (trx: any) => withOrderCreditLock(trx, t.tenant.id, orderId, async () => { acquired(); await gate }))
        await got
        return { free: async () => { free(); await tx } }
      }

      it("barrier: the sweep judges a hold only under the order's credit lock, so it records the refund written while it waited", async () => {
        const { orderId, cn, rf } = await eligibleHold()
        const lock = await holdOrderLock(orderId)
        const sweep = revalidateCreditNoteHolds(c(), t.tenant.id)
        sweep.catch(() => null)
        const state = await raceWith(sweep, 700)
        await pg().raw("update foulad_erp_outbox set status = 'pending' where tenant_id = ? and event_id = ?", [t.tenant.id, rf.event_id])
        await lock.free()
        expect(state).toBe("pending")
        expect(await sweep).toMatchObject({ checked: 1, eligible: 0, waiting: 1 })
        expect((await byId(cn.event_id)).meta.erp_hold).toMatchObject({ eligible: false, detail: "related_refund_waiting" })
      })

      it("a busy credit lock makes the sweep skip the row (nothing written), not fail", async () => {
        const { orderId, cn } = await eligibleHold()
        const before = (await byId(cn.event_id)).meta
        const lock = await holdOrderLock(orderId)
        try {
          expect(await revalidateCreditNoteHolds(c(), t.tenant.id)).toEqual({ checked: 0, eligible: 0, waiting: 0, blocked: 0 })
        } finally {
          await lock.free()
        }
        expect((await byId(cn.event_id)).meta).toEqual(before)
      })
    })
  },
})
