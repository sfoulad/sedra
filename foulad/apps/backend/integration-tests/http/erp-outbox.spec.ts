import http from "node:http"
import crypto from "node:crypto"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createOrderWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"
import { ERP_MODULE } from "../../src/modules/erp"
import { BOOKING_MODULE } from "../../src/modules/booking"
import { erpBusinessId, ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { deliverDue, enqueueErpEvent, erpSyncStatus, retryFailedErpEvents, ERP_BACKOFF_BASE_MS, ERP_BACKOFF_MAX_MS, ERP_MAX_ATTEMPTS, holdBackoffMs, ERP_DELIVERY_CAPABILITY, type ErpActor, type Sender } from "../../src/lib/foulad/erp/outbox"
import { emitOrderInvoiced, emitPaymentCaptured, emitPaymentRefunded, rebuildUnbuilt } from "../../src/lib/foulad/erp/emit"
import { emitProductMaster, emitProfileMaster, seedMasterData } from "../../src/lib/foulad/erp/master"
import { provisionPass, requestProvisioningAgain, PROVISION_MAX_FAILURES, PROVISION_BACKOFF_BASE_MS } from "../../src/lib/foulad/erp/provision"
import { reconcileBusiness, sweepMissingFacts } from "../../src/lib/foulad/erp/sweep"
import type { ErpOutcome, ProvisionOutcome } from "../../src/lib/foulad/erp/client"
import erpOrderInvoiced from "../../src/subscribers/erp-order-invoiced"

/** Provisioning mechanics tests: the ledger already has a reason to exist (entitlement.ts is tested on its own). */
const ENTITLED = async () => ({ basis: "opt_in" as const, reference: "test-fixture" })

jest.setTimeout(240 * 1000)

/**
 * Core to ERP outbox, provisioning, master data, sweep and reconciliation (ADR 0021, contract PR #9 to #12 of sedra-erp)
 * at the persistence boundary: real Postgres, real module, fake ERP gateway (a stub sender and stub provisioning calls, and
 * once a loopback HTTP server that verifies the signature independently). No live gateway is ever called.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("Core to ERP outbox", () => {
      const ON = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "" } as NodeJS.ProcessEnv
      const OFF = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "1" } as NodeJS.ProcessEnv
      const CFG = { url: "http://erp-gateway.invalid", keyId: "core-test", secret: "not-a-real-secret", timeoutMs: 2000 }
      const SYSTEM: ErpActor = { type: "system", id: null, correlation_id: null }
      const t: Record<string, any> = {}
      const c = () => getContainer()
      const erp = () => c().resolve(ERP_MODULE) as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any

      const invoice = (orderId: string) => ({ type: "order.invoiced", event_id: `ord_${orderId}:invoiced`, order_id: orderId, date: "2026-12-04", customer_id: "cus_test", customer_name: "Test Shopper", lines: [{ sku: "SYN-WIDGET", qty: 1, price: 4.995 }] })
      const payment = (paymentId: string, orderId: string) => ({ type: "payment.captured", event_id: `pay_${paymentId}:captured`, order_id: orderId, date: "2026-12-04", amount: 5.495, provider: "other" })
      const enqInvoice = (tenantId: string, orderId: string, env = ON, actor = SYSTEM, extra: any = {}) =>
        enqueueErpEvent(c(), { tenantId, type: "order.invoiced", eventId: `ord_${orderId}:invoiced`, sourceId: orderId, event: invoice(orderId), actor, ...extra }, env)
      const enqPayment = (tenantId: string, paymentId: string, orderId: string) =>
        enqueueErpEvent(c(), { tenantId, type: "payment.captured", eventId: `pay_${paymentId}:captured`, sourceId: paymentId, event: payment(paymentId, orderId), actor: SYSTEM, dependsOn: [`ord_${orderId}:invoiced`] }, ON)
      /** The ledger of the business already existed before the test's facts (its books start a day ago): no fact of the test is pre-ledger. */
      const ledger = (tenantId: string) => ensureErpBusiness(c(), tenantId, { booksStartAt: new Date(Date.now() - 864e5) })
      /** The business has an ERP site: delivery starts. */
      const ready = async (tenantId: string) => {
        await ledger(tenantId)
        await setErpProvisioningState(c(), tenantId, "ready")
      }
      /** A fake gateway: records what was sent and answers with the given outcome. */
      const fake = (answer: (ev: any) => ErpOutcome) => {
        const calls: { business: string; event_id: string; actor: { user_id: string; role: string }; correlation_id: string }[] = []
        const send: Sender = async (_cfg, business, req) => { calls.push({ business, event_id: String(req.event.event_id), actor: req.actor, correlation_id: req.correlation_id }); return answer(req.event) }
        return { calls, send }
      }
      const applied = (ev: any): ErpOutcome => ({ kind: "applied", document: `ACC-SINV-${ev.event_id.length}`, status: 200, duplicate: false })
      const rows = async (filter: any = {}) => erp().listErpOutboxEvents(filter, { take: 200 })
      const byId = async (eventId: string) => (await rows({ event_id: eventId }))[0]
      const deliver = (send: Sender, extra: any = {}) => deliverDue(c(), { env: ON, config: CFG, send, ...extra })

      beforeEach(async () => {
        const tenants: any = c().resolve(TENANT_MODULE)
        const mk = async (handle: string, flagged: boolean) => {
          const r = await provisionTenant(c(), { handle, name: handle })
          if (flagged) await tenants.updateTenants({ id: r.tenant.id, settings: { ...(r.tenant.settings ?? {}), test_business: true } })
          return r
        }
        t.A = await mk("erp-synthetic-a", true)
        t.B = await mk("erp-synthetic-b", true)
        t.REAL = await mk("erp-real-merchant", false)
        // A qa- handle without the authoritative flag is NOT eligible.
        t.LOOK = await mk("qa-erp-lookalike", false)
      })

      /* ------------------------------------------------------------------ gates and idempotency */

      it("flag off: nothing is written and nothing is sent", async () => {
        expect(await enqInvoice(t.A.tenant.id, "order_off", OFF)).toEqual({ status: "skipped", reason: "disabled" })
        expect(await emitOrderInvoiced(c(), "order_off", null, OFF)).toEqual({ status: "skipped", reason: "disabled" })
        const f = fake(applied)
        expect(await deliverDue(c(), { env: OFF, config: CFG, send: f.send })).toMatchObject({ skipped: "disabled", claimed: 0 })
        expect(await provisionPass(c(), { env: OFF, config: CFG })).toMatchObject({ skipped: "disabled" })
        expect(await sweepMissingFacts(c(), { env: OFF })).toMatchObject({ skipped: "disabled" })
        expect(await rows()).toHaveLength(0)
        expect(await erp().listErpBusinesses({}, { take: 10 })).toHaveLength(0)
        expect(f.calls).toHaveLength(0)
      })

      it("a business that is not a live merchant (demo data, qa- look-alike) never gets a ledger; a ledger that exists keeps flowing when the test flag is removed", async () => {
        // Not marked as a live merchant (demo_data is not false): refused, nothing is written.
        expect(await enqInvoice(t.REAL.tenant.id, "order_real")).toEqual({ status: "skipped", reason: "not_live_business" })
        expect(await enqInvoice(t.LOOK.tenant.id, "order_look")).toEqual({ status: "skipped", reason: "not_live_business" })
        expect(await rows()).toHaveLength(0)
        expect(await erp().listErpBusinesses({}, { take: 10 })).toHaveLength(0)
        await enqInvoice(t.A.tenant.id, "order_unflag")
        await ready(t.A.tenant.id)
        // A ledger is never cut off: the delivery continues although the flag is gone (a business with a ledger is eligible).
        await (c().resolve(TENANT_MODULE) as any).updateTenants({ id: t.A.tenant.id, settings: { test_business: false } })
        const f = fake(applied)
        const out = await deliver(f.send)
        expect(out).toMatchObject({ claimed: 1, applied: 1, dead_lettered: 0 })
        expect(f.calls).toHaveLength(1)
      })

      it("re-emitting the same fact never adds a row, and the business mapping is written once", async () => {
        const first = await enqInvoice(t.A.tenant.id, "order_dup")
        const again = await enqInvoice(t.A.tenant.id, "order_dup")
        expect(first.status).toBe("created")
        expect(again.status).toBe("exists")
        expect(await rows({ event_id: "ord_order_dup:invoiced" })).toHaveLength(1)
        await enqInvoice(t.A.tenant.id, "order_dup2")
        const biz = await erp().listErpBusinesses({ tenant_id: t.A.tenant.id }, { take: 10 })
        expect(biz).toHaveLength(1)
        expect(biz[0]).toMatchObject({ erp_business_id: erpBusinessId(t.A.tenant.id), state: "requested" })
      })

      it("an event ERP would refuse with 422 is kept as a dead letter before any call (Core mirrors the validator)", async () => {
        const bad = { ...invoice("order_bad_shape"), core: { total: 1 } }
        const r = (await enqueueErpEvent(c(), { tenantId: t.A.tenant.id, type: "order.invoiced", eventId: "ord_order_bad_shape:invoiced", sourceId: "order_bad_shape", event: bad, actor: SYSTEM }, ON)) as any
        expect(r.row).toMatchObject({ status: "failed_permanent", last_error_reason: "contract:core" })
        await ready(t.A.tenant.id)
        const f = fake(applied)
        await deliver(f.send)
        expect(f.calls).toHaveLength(0)
      })

      /* ------------------------------------------------------------------ delivery */

      it("sends nothing until the business is ready (provisioned), then delivers", async () => {
        await enqInvoice(t.A.tenant.id, "order_wait")
        const f = fake(applied)
        expect((await deliver(f.send)).claimed).toBe(0)
        await ready(t.A.tenant.id)
        expect((await deliver(f.send)).applied).toBe(1)
        expect(f.calls).toHaveLength(1)
      })

      it("tenant isolation: each event goes out with its own business id; a row bound to another business is refused", async () => {
        await enqInvoice(t.A.tenant.id, "order_a_0001")
        await enqInvoice(t.B.tenant.id, "order_b_0001")
        await ready(t.A.tenant.id)
        await ready(t.B.tenant.id)
        const f = fake(applied)
        await deliver(f.send)
        const idA = erpBusinessId(t.A.tenant.id), idB = erpBusinessId(t.B.tenant.id)
        expect(f.calls.map((x) => [x.business, x.event_id]).sort()).toEqual([[idA, "ord_order_a_0001:invoiced"], [idB, "ord_order_b_0001:invoiced"]].sort())
        // A row of business A that claims business B's id (tampering or a bug) is never sent.
        const { row } = (await enqInvoice(t.A.tenant.id, "order_swap")) as any
        await erp().updateErpOutboxEvents({ id: row.id, erp_business_id: idB })
        const g = fake(applied)
        const out = await deliver(g.send)
        expect(out).toMatchObject({ claimed: 1, dead_lettered: 1 })
        expect(g.calls).toHaveLength(0)
        expect(await erp().retrieveErpOutboxEvent(row.id)).toMatchObject({ status: "failed_permanent", last_error_reason: "business_mismatch" })
      })

      it("sends the originating actor and a stable correlation id; applied only with the ERP document name; a duplicate answer counts as applied", async () => {
        await enqInvoice(t.A.tenant.id, "order_ok", ON, { type: "user", id: "user_01HACTOR", correlation_id: "req_corr_0001" })
        await enqInvoice(t.A.tenant.id, "order_sys")
        await ready(t.A.tenant.id)
        const f = fake((ev) => ({ kind: "applied", document: "ACC-SINV-2026-00001", status: 200, duplicate: ev.event_id === "ord_order_sys:invoiced" }))
        await deliver(f.send)
        const ok = f.calls.find((x) => x.event_id === "ord_order_ok:invoiced")!
        expect(ok).toMatchObject({ actor: { user_id: "user_01HACTOR", role: "user" }, correlation_id: "req_corr_0001" })
        const sys = f.calls.find((x) => x.event_id === "ord_order_sys:invoiced")!
        expect(sys).toMatchObject({ actor: { user_id: "system", role: "system" }, correlation_id: "ord_order_sys:invoiced" })
        expect(await byId("ord_order_ok:invoiced")).toMatchObject({ status: "applied", erp_document: "ACC-SINV-2026-00001", last_http_status: 200, attempts: 1 })
        expect((await byId("ord_order_sys:invoiced")).meta).toMatchObject({ erp_duplicate: true })
      })

      it("not-ready (503 migration_not_ready) is retried for every event type with the same event id, never exhausted by the attempt cap, and held only after the 7-day time cap", async () => {
        await enqInvoice(t.A.tenant.id, "order_not_ready")
        await ready(t.A.tenant.id)
        const id = "ord_order_not_ready:invoiced"
        await erp().updateErpOutboxEvents({ id: (await rows())[0].id, attempts: ERP_MAX_ATTEMPTS })
        const notReady = fake(() => ({ kind: "retryable", reason: "erp_not_ready", status: 503 }))
        expect(await deliver(notReady.send)).toMatchObject({ retrying: 1, dead_lettered: 0 })
        const first = await byId(id)
        expect(first).toMatchObject({ status: "pending", last_error_reason: "erp_not_ready", event_id: id })
        expect(typeof first.meta?.erp_not_ready_since).toBe("string") // stamped once, at the first not-ready answer
        const day = (n: number) => ({ now: new Date(Date.now() + n * 864e5) })
        expect(await deliver(notReady.send, day(6))).toMatchObject({ retrying: 1, dead_lettered: 0 })
        expect((await byId(id)).meta.erp_not_ready_since).toBe(first.meta.erp_not_ready_since) // not re-stamped
        expect(await deliver(notReady.send, day(8))).toMatchObject({ dead_lettered: 1 })
        expect(await byId(id)).toMatchObject({ status: "failed_permanent", last_error_reason: "retries_exhausted:erp_not_ready_7d" })
      })

      it("any answer other than not-ready clears the not-ready clock, and a plain retryable error is still exhausted at the attempt cap", async () => {
        await enqInvoice(t.A.tenant.id, "order_clock")
        await ready(t.A.tenant.id)
        const id = "ord_order_clock:invoiced"
        await deliver(fake(() => ({ kind: "retryable", reason: "erp_not_ready", status: 503 })).send)
        expect(typeof (await byId(id)).meta?.erp_not_ready_since).toBe("string")
        await deliver(fake(() => ({ kind: "retryable", reason: "http_503", status: 503 })).send, { now: new Date(Date.now() + 864e5) })
        expect(await byId(id)).toMatchObject({ status: "pending", last_error_reason: "http_503" })
        expect((await byId(id)).meta?.erp_not_ready_since ?? null).toBeNull()
        await erp().updateErpOutboxEvents({ id: (await byId(id)).id, attempts: ERP_MAX_ATTEMPTS })
        await deliver(fake(() => ({ kind: "retryable", reason: "http_503", status: 503 })).send, { now: new Date(Date.now() + 2 * 864e5) })
        expect(await byId(id)).toMatchObject({ status: "failed_permanent", last_error_reason: "retries_exhausted:http_503" })
      })

      it("ERP unavailable: the row stays pending with exponential backoff and is retried when due", async () => {
        await enqInvoice(t.A.tenant.id, "order_retry")
        await ready(t.A.tenant.id)
        const down = fake(() => ({ kind: "retryable", reason: "http_503", status: 503 }))
        const t0 = new Date()
        await deliver(down.send, { now: t0, rand: () => 0 })
        let r = (await rows())[0]
        expect(r).toMatchObject({ status: "pending", attempts: 1, last_error_reason: "http_503", last_http_status: 503 })
        expect(new Date(r.next_attempt_at).getTime()).toBe(t0.getTime() + ERP_BACKOFF_BASE_MS)
        // Not due yet: nothing is claimed.
        expect((await deliver(down.send, { now: new Date(t0.getTime() + 10_000) })).claimed).toBe(0)
        const t1 = new Date(t0.getTime() + ERP_BACKOFF_BASE_MS + 1000)
        await deliver(down.send, { now: t1, rand: () => 0 })
        r = (await rows())[0]
        expect(r).toMatchObject({ status: "pending", attempts: 2 })
        expect(new Date(r.next_attempt_at).getTime()).toBe(t1.getTime() + 2 * ERP_BACKOFF_BASE_MS)
        expect(down.calls).toHaveLength(2)
        // The correlation id is the same on every attempt, so ERP's audit trail ties the retries together.
        expect(new Set(down.calls.map((x) => x.correlation_id)).size).toBe(1)
        // The ERP comes back: the same event id is applied once.
        await deliver(fake(applied).send, { now: new Date(t1.getTime() + 3 * ERP_BACKOFF_BASE_MS) })
        expect((await rows())[0]).toMatchObject({ status: "applied", attempts: 3 })
      })

      it("a site that does not exist yet makes the event wait (not a dead letter)", async () => {
        await enqInvoice(t.A.tenant.id, "order_nosite")
        await ready(t.A.tenant.id)
        const out = await deliver(fake(() => ({ kind: "not_provisioned", reason: "erp_site_missing", status: 404 })).send)
        expect(out).toMatchObject({ waiting_provisioning: 1, dead_lettered: 0 })
        expect((await rows())[0]).toMatchObject({ status: "pending", last_error_reason: "erp_site_missing" })
      })

      it("a permanent refusal moves to the dead letter, keeps the actor and appears in the failed-operations audit; retry_failed puts it back", async () => {
        const actor = { type: "user" as const, id: "user_erp_actor", correlation_id: "corr_erp_1" }
        await enqInvoice(t.A.tenant.id, "order_bad", ON, actor)
        await ready(t.A.tenant.id)
        await deliver(fake(() => ({ kind: "permanent", reason: "http_422:rejected", status: 422 })).send)
        const r = (await rows())[0]
        expect(r).toMatchObject({ status: "failed_permanent", last_error_reason: "http_422:rejected", actor_type: "user", actor_id: "user_erp_actor", correlation_id: "corr_erp_1" })
        const gov: any = c().resolve(AGENT_GOVERNANCE_MODULE)
        const audit = await gov.listAuditLogs({ tenant_id: t.A.tenant.id, status: ["failed", "denied"] }, { take: 10 })
        expect(audit).toHaveLength(1)
        expect(audit[0]).toMatchObject({ capability: ERP_DELIVERY_CAPABILITY, actor_type: "user", actor_id: "user_erp_actor", request_id: "corr_erp_1", error: "http_422:rejected" })
        expect(JSON.stringify(audit[0])).not.toContain("Test Shopper")
        expect(await gov.listAuditLogs({ tenant_id: t.B.tenant.id, status: ["failed"] }, { take: 10 })).toHaveLength(0)

        const status = await erpSyncStatus(c(), t.A.tenant.id, ON)
        expect(status).toMatchObject({ enabled: true, provisioning: { state: "ready" }, outbox: { failed_permanent: 1, dead_letter: 1, pending: 0 }, last_error: { reason: "http_422:rejected" } })
        expect((await erpSyncStatus(c(), t.B.tenant.id, ON)).provisioning.state).toBe("none")

        expect(await retryFailedErpEvents(c(), t.B.tenant.id)).toMatchObject({ requeued: 0 })
        expect(await retryFailedErpEvents(c(), t.A.tenant.id)).toMatchObject({ requeued: 1, event_ids: ["ord_order_bad:invoiced"] })
        expect((await rows())[0]).toMatchObject({ status: "pending", attempts: 0 })
      })

      it("a payment is delivered only after its order's invoice is applied; a dead-lettered invoice keeps it waiting and visible", async () => {
        await ready(t.A.tenant.id)
        await enqPayment(t.A.tenant.id, "pay_x", "order_x_0001")
        expect((await deliver(fake(applied).send)).claimed).toBe(0)
        await enqInvoice(t.A.tenant.id, "order_x_0001")
        const f = fake(applied)
        await deliver(f.send)
        await deliver(f.send)
        expect(f.calls.map((x) => x.event_id)).toEqual(["ord_order_x_0001:invoiced", "pay_pay_x:captured"])

        // The invoice is refused: the payment of that order waits (blocked), and goes out after the invoice is retried and applied.
        await enqPayment(t.A.tenant.id, "pay_y", "order_y_0001")
        await enqInvoice(t.A.tenant.id, "order_y_0001")
        const g = fake((ev) => (ev.type === "order.invoiced" ? { kind: "permanent", reason: "http_422:rejected", status: 422 } : applied(ev)))
        await deliver(g.send)
        await deliver(g.send)
        expect(g.calls.map((x) => x.event_id)).toEqual(["ord_order_y_0001:invoiced"])
        expect((await erpSyncStatus(c(), t.A.tenant.id, ON)).outbox).toMatchObject({ failed_permanent: 1, blocked_by_dead_letter: 1 })
        await retryFailedErpEvents(c(), t.A.tenant.id)
        const h = fake(applied)
        await deliver(h.send)
        await deliver(h.send)
        expect(h.calls.map((x) => x.event_id)).toEqual(["ord_order_y_0001:invoiced", "pay_pay_y:captured"])
        expect((await erpSyncStatus(c(), t.A.tenant.id, ON)).outbox.blocked_by_dead_letter).toBe(0)
      })

      it("a refund waits for the order's invoice and for any open credit note, so VAT is reversed first", async () => {
        await ready(t.A.tenant.id)
        const tid = t.A.tenant.id
        await enqInvoice(tid, "order_r_0001")
        const cn = { type: "order.cancelled", event_id: "ord_order_r_0001:cancelled", order_id: "order_r_0001", date: "2026-12-05" }
        const refund = { type: "payment.refunded", event_id: "ref_refund_r:refunded", order_id: "order_r_0001", date: "2026-12-05", amount: 5.495 }
        // The refund row exists first (the Medusa events can arrive in either order).
        await enqueueErpEvent(c(), { tenantId: tid, type: "payment.refunded", eventId: refund.event_id, sourceId: "refund_r", event: refund, actor: SYSTEM, dependsOn: ["ord_order_r_0001:invoiced"] }, ON)
        await enqueueErpEvent(c(), { tenantId: tid, type: "order.cancelled", eventId: cn.event_id, sourceId: "order_r_0001", event: cn, actor: SYSTEM, dependsOn: ["ord_order_r_0001:invoiced"] }, ON)
        const f = fake(applied)
        for (let i = 0; i < 4; i++) await deliver(f.send)
        expect(f.calls.map((x) => x.event_id)).toEqual(["ord_order_r_0001:invoiced", "ord_order_r_0001:cancelled", "ref_refund_r:refunded"])
      })

      it("re-sends a row whose lease expired (crash after sending) and never sends for a suspended business", async () => {
        const { row } = (await enqInvoice(t.A.tenant.id, "order_lease")) as any
        await ready(t.A.tenant.id)
        await erp().updateErpOutboxEvents({ id: row.id, status: "sent", attempts: 1, next_attempt_at: new Date(Date.now() - 1000) })
        const f = fake(applied)
        expect((await deliver(f.send)).applied).toBe(1)
        await enqInvoice(t.B.tenant.id, "order_susp")
        await ready(t.B.tenant.id)
        await setErpProvisioningState(c(), t.B.tenant.id, "suspended")
        expect((await deliver(f.send)).claimed).toBe(0)
        await setErpProvisioningState(c(), t.B.tenant.id, "ready")
        await deliver(f.send)
        expect(f.calls.find((x) => x.event_id === "ord_order_susp:invoiced")).toBeTruthy()
      })

      describe("Retry-After on retryable answers", () => {
        const down = (retry_after_ms?: number, reason = "http_503", status = 503) => fake(() => ({ kind: "retryable", reason, status, ...(retry_after_ms === undefined ? {} : { retry_after_ms }) } as ErpOutcome))
        /** A frozen real clock: delays are exact; the elapsed-time test below moves it. */
        const dl = (send: Sender, extra: any = {}) => deliver(send, { clock: () => 0, ...extra })
        const next = async (eventId: string) => new Date((await byId(eventId)).next_attempt_at).getTime()

        it("raises the next attempt to what the server asked, keeps the attempt count, event id and correlation id, and applies on replay", async () => {
          await enqInvoice(t.A.tenant.id, "order_ra_lower")
          await ready(t.A.tenant.id)
          const id = "ord_order_ra_lower:invoiced"
          const first = down(300_000)
          const t0 = new Date()
          await dl(first.send, { now: t0, rand: () => 0 })
          expect(await byId(id)).toMatchObject({ status: "pending", attempts: 1, last_error_reason: "http_503", last_http_status: 503 })
          expect(await next(id)).toBe(t0.getTime() + 300_000)
          // Not due after the plain backoff (30 s) nor 4 minutes in: the server's 5 minutes hold.
          expect((await dl(first.send, { now: new Date(t0.getTime() + ERP_BACKOFF_BASE_MS + 1000) })).claimed).toBe(0)
          expect((await dl(first.send, { now: new Date(t0.getTime() + 240_000) })).claimed).toBe(0)
          // Due after it: same row, same event id, the attempt count is the ordinary one, and ERP's answer applies it once.
          const ok = fake(applied)
          await dl(ok.send, { now: new Date(t0.getTime() + 301_000) })
          expect(await byId(id)).toMatchObject({ status: "applied", attempts: 2 })
          expect(ok.calls.map((x) => x.event_id)).toEqual([id])
          expect(ok.calls[0].correlation_id).toBe(first.calls[0].correlation_id)
        })

        it("never shortens Core's own backoff: a small, zero, negative or garbage hint changes nothing", async () => {
          await enqInvoice(t.A.tenant.id, "order_ra_small")
          await ready(t.A.tenant.id)
          const id = "ord_order_ra_small:invoiced"
          const t0 = new Date()
          await dl(down(1_000).send, { now: t0, rand: () => 0 })
          expect(await next(id)).toBe(t0.getTime() + ERP_BACKOFF_BASE_MS)
          const t1 = new Date(t0.getTime() + ERP_BACKOFF_BASE_MS + 1000)
          for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY, "60000" as any]) {
            await erp().updateErpOutboxEvents({ id: (await byId(id)).id, next_attempt_at: new Date(t1.getTime() - 1) })
            await dl(down(bad).send, { now: t1, rand: () => 0 })
            expect(await next(id)).toBe(t1.getTime() + 2 * ERP_BACKOFF_BASE_MS) // attempt 2 backoff, whatever the hint
            await erp().updateErpOutboxEvents({ id: (await byId(id)).id, attempts: 1 }) // keep the scenario at attempt 2 for the next hint
          }
        })

        it("is capped at one hour, so a huge or hostile header cannot stall delivery", async () => {
          await enqInvoice(t.A.tenant.id, "order_ra_huge")
          await ready(t.A.tenant.id)
          const id = "ord_order_ra_huge:invoiced"
          const t0 = new Date()
          await dl(down(7 * 864e5).send, { now: t0, rand: () => 0 })
          expect(await next(id)).toBe(t0.getTime() + ERP_BACKOFF_MAX_MS)
          // Even with the largest jitter the delay is never longer than the existing backoff worst case (1 h plus 20 %).
          await erp().updateErpOutboxEvents({ id: (await byId(id)).id, next_attempt_at: new Date(t0.getTime() - 1), attempts: 20 })
          await dl(down(Number.MAX_SAFE_INTEGER).send, { now: t0, rand: () => 1 })
          expect(await next(id)).toBeLessThanOrEqual(t0.getTime() + Math.round(ERP_BACKOFF_MAX_MS * 1.2))
          expect(await next(id)).toBeGreaterThanOrEqual(t0.getTime() + ERP_BACKOFF_MAX_MS)
        })

        it("does not touch the attempt cap: an exhausted row is still dead-lettered, hint or not", async () => {
          await enqInvoice(t.A.tenant.id, "order_ra_cap")
          await ready(t.A.tenant.id)
          const id = "ord_order_ra_cap:invoiced"
          await dl(down(60_000).send)
          await erp().updateErpOutboxEvents({ id: (await byId(id)).id, attempts: ERP_MAX_ATTEMPTS })
          await dl(down(60_000, "http_429", 429).send, { now: new Date(Date.now() + 2 * 864e5) })
          expect(await byId(id)).toMatchObject({ status: "failed_permanent", last_error_reason: "retries_exhausted:http_429" })
        })

        it("applies to the not-ready and the registration-hold waits as a lower bound, with their own clocks and counters unchanged", async () => {
          await enqInvoice(t.A.tenant.id, "order_ra_gate")
          await ready(t.A.tenant.id)
          const id = "ord_order_ra_gate:invoiced"
          const t0 = new Date()
          await dl(down(10 * 60_000, "erp_not_ready").send, { now: t0, rand: () => 0 })
          let r = await byId(id)
          expect(r).toMatchObject({ status: "pending", attempts: 1, last_error_reason: "erp_not_ready" })
          expect(typeof r.meta?.erp_not_ready_since).toBe("string")
          expect(await next(id)).toBe(t0.getTime() + 10 * 60_000)
          // A hold gives the attempt back as before and waits at least the server's time, but never more than one hour from the hint.
          const t1 = new Date(t0.getTime() + 11 * 60_000)
          await dl(down(45 * 60_000, "registration_hold:tax_registration_unknown").send, { now: t1, rand: () => 0 })
          r = await byId(id)
          expect(r).toMatchObject({ status: "pending", attempts: 1, last_error_reason: "registration_hold:tax_registration_unknown" })
          expect(r.meta.registration_hold).toMatchObject({ code: "tax_registration_unknown", checks: 1 })
          expect(await next(id)).toBe(t1.getTime() + 45 * 60_000) // above the 5 minute hold base
          const t2 = new Date(t1.getTime() + 46 * 60_000)
          await dl(down(1_000, "registration_hold:tax_registration_unknown").send, { now: t2, rand: () => 0 })
          expect(await next(id)).toBe(t2.getTime() + holdBackoffMs(2, () => 0)) // the hold backoff of the second check wins over a small hint
        })

        it("counts from the moment the answer arrived, not from the start of the pass: time the pass already ran is added to the hint", async () => {
          await enqInvoice(t.A.tenant.id, "order_ra_late")
          await ready(t.A.tenant.id)
          const id = "ord_order_ra_late:invoiced"
          const t0 = new Date()
          let real = 1_000
          const slow = fake(() => { real += 20_000; return { kind: "retryable", reason: "http_429", status: 429, retry_after_ms: 300_000 } }) // the call itself took 20 s
          await dl(slow.send, { now: t0, rand: () => 0, clock: () => real })
          expect(await next(id)).toBe(t0.getTime() + 300_000 + 20_000)
          // The cap still holds after the adjustment.
          await erp().updateErpOutboxEvents({ id: (await byId(id)).id, next_attempt_at: new Date(t0.getTime() - 1) })
          const slowHuge = fake(() => { real += 20_000; return { kind: "retryable", reason: "http_429", status: 429, retry_after_ms: ERP_BACKOFF_MAX_MS } })
          await dl(slowHuge.send, { now: t0, rand: () => 0, clock: () => real })
          expect(await next(id)).toBe(t0.getTime() + ERP_BACKOFF_MAX_MS)
        })

        it("a permanent refusal is dead-lettered exactly as before", async () => {
          await enqInvoice(t.A.tenant.id, "order_ra_perm")
          await ready(t.A.tenant.id)
          await dl(fake(() => ({ kind: "permanent", reason: "http_422", status: 422, retry_after_ms: 60_000 } as any)).send)
          expect(await byId("ord_order_ra_perm:invoiced")).toMatchObject({ status: "failed_permanent", last_error_reason: "http_422" })
        })

        it("end to end over HTTP: a real 429 with Retry-After (delta-seconds, then an HTTP date) is read from the response headers", async () => {
          const answers: Record<string, string>[] = [{ "Retry-After": "420" }, { "Retry-After": new Date(Date.now() + 1_800_000).toUTCString() }]
          let n = 0
          const server = http.createServer((req, res) => {
            req.resume()
            req.on("end", () => {
              res.writeHead(n < 2 ? 429 : 200, { "Content-Type": "application/json", ...(answers[n] ?? {}) })
              n += 1
              res.end(n <= 2 ? '{"error":"busy, retry"}' : '{"message":{"ok":true,"document":"ACC-SINV-RA-1","duplicate":false}}')
            })
          })
          await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()))
          try {
            const cfg = { ...CFG, url: `http://127.0.0.1:${(server.address() as any).port}` }
            await enqInvoice(t.A.tenant.id, "order_ra_http")
            await ready(t.A.tenant.id)
            const id = "ord_order_ra_http:invoiced"
            const t0 = new Date()
            await deliverDue(c(), { env: ON, config: cfg, clock: () => 0, now: t0, rand: () => 0 })
            expect(await byId(id)).toMatchObject({ status: "pending", attempts: 1, last_error_reason: "http_429", last_http_status: 429 })
            expect(await next(id)).toBe(t0.getTime() + 420_000)
            const t1 = new Date(t0.getTime() + 421_000)
            await deliverDue(c(), { env: ON, config: cfg, clock: () => 0, now: t1, rand: () => 0 })
            const waited = (await next(id)) - t1.getTime()
            expect(waited).toBeGreaterThan(1_700_000) // the date was about 30 minutes away (less the test's own clock drift)
            expect(waited).toBeLessThanOrEqual(1_800_000)
            await deliverDue(c(), { env: ON, config: cfg, clock: () => 0, now: new Date(t1.getTime() + 1_801_000) })
            expect(await byId(id)).toMatchObject({ status: "applied", attempts: 3, erp_document: "ACC-SINV-RA-1" })
            expect(n).toBe(3)
          } finally {
            server.close()
          }
        })
      })

      it("end to end over HTTP: the loopback gateway verifies the signature like the Python gateway and gets PR #9's envelope", async () => {
        const seen: any[] = []
        const server = http.createServer((req, res) => {
          const chunks: Buffer[] = []
          req.on("data", (d) => chunks.push(d))
          req.on("end", () => {
            const body = Buffer.concat(chunks)
            const h = (n: string) => String(req.headers[n.toLowerCase()] ?? "")
            const sts = [req.method, req.url, h("X-Sedra-Business"), h("X-Sedra-Timestamp"), h("X-Sedra-Nonce"), crypto.createHash("sha256").update(body).digest("hex")].join("\n")
            const want = crypto.createHmac("sha256", CFG.secret).update(sts).digest("hex")
            const ok = h("X-Sedra-Key-Id") === CFG.keyId && h("X-Sedra-Signature") === want && Math.abs(Date.now() / 1000 - Number(h("X-Sedra-Timestamp"))) <= 120
            seen.push({ ok, path: req.url, business: h("X-Sedra-Business"), body: JSON.parse(body.toString("utf8")), nonce: h("X-Sedra-Nonce"), rid: h("X-Sedra-Request-Id") })
            res.writeHead(ok ? 200 : 401, { "Content-Type": "application/json" })
            res.end(ok ? '{"message":{"ok":true,"document":"ACC-SINV-HTTP-1","doctype":"Sales Invoice","event_id":"x","duplicate":false}}' : '{"error":"unauthorized"}')
          })
        })
        await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()))
        try {
          const port = (server.address() as any).port
          await enqInvoice(t.A.tenant.id, "order_http", ON, { type: "user", id: "user_http_1", correlation_id: "req_http_00001" })
          await ready(t.A.tenant.id)
          await deliverDue(c(), { env: ON, config: { ...CFG, url: `http://127.0.0.1:${port}` } })
          expect(seen).toHaveLength(1)
          expect(seen[0]).toMatchObject({
            ok: true, path: "/api/method/sedra_erp.api.apply_event", business: erpBusinessId(t.A.tenant.id), rid: "req_http_00001",
            body: { event: invoice("order_http"), actor: { user_id: "user_http_1", role: "user" }, correlation_id: "req_http_00001" },
          })
          expect(Object.keys(seen[0].body).sort()).toEqual(["actor", "correlation_id", "event"])
          expect(seen[0].nonce).toMatch(/^[0-9a-f]{32}$/)
          expect((await rows())[0]).toMatchObject({ status: "applied", erp_document: "ACC-SINV-HTTP-1" })
        } finally {
          server.close()
        }
      })

      /* ------------------------------------------------------------------ provisioning (PR #10) */

      describe("provisioning", () => {
        const startOk = (log: any[], answer: ProvisionOutcome = { kind: "state", state: "requested", error: null, status: 202 }) => async (_c: any, business: string, profile: any) => { log.push({ business, profile }); return answer }
        const site = async (_c: any, business: string) => ({ kind: "ok" as const, status: { business_id: business, company: "Synthetic A W.L.L.", currency: "BHD", schema: true, profile_version: 1 } })
        const noSeed = async () => ({ profile: 0, products: 0, customers: 0, unchanged: 0, skipped: 0 })
        const complete = { cr_number: "123456-1", city: "Manama", address_line1: "Building 1, Road 2" }
        const setErpProfile = async (tenantId: string, erp_profile: any) => {
          const [ten] = await (c().resolve(TENANT_MODULE) as any).listTenants({ id: tenantId }, { take: 1 })
          await (c().resolve(TENANT_MODULE) as any).updateTenants({ id: tenantId, settings: { ...(typeof ten.settings === "string" ? JSON.parse(ten.settings) : ten.settings ?? {}), test_business: true, erp_profile } })
        }

        it("an incomplete profile is not sent: the business waits and says which fields are missing (nothing is invented)", async () => {
          await ledger(t.A.tenant.id)
          const calls: any[] = []
          const out = await provisionPass(c(), { env: ON, config: CFG, deps: { entitlement: ENTITLED, start: startOk(calls) } })
          expect(out).toMatchObject({ considered: 1, waiting_profile: 1, started: 0 })
          expect(calls).toHaveLength(0)
          const biz = (await erp().listErpBusinesses({ tenant_id: t.A.tenant.id }))[0]
          expect(biz.state).toBe("requested")
          expect(biz.last_error_reason).toMatch(/^profile_incomplete:/)
          expect(biz.last_error_reason).toContain("cr_number")
          expect(biz.last_error_reason).toContain("address")
        })

        it("requested to ready: starts with the profile snapshot, polls the agent steps, verifies the site binding, then seeds master data", async () => {
          await setErpProfile(t.A.tenant.id, complete)
          await ledger(t.A.tenant.id)
          const calls: any[] = []
          const steps: ProvisionOutcome[] = [
            { kind: "state", state: "db_ready", error: null, status: 200 },
            { kind: "state", state: "configured", error: null, status: 200 },
            { kind: "state", state: "active", error: null, status: 200 },
          ]
          const seeded: string[] = []
          const deps = { entitlement: ENTITLED, start: startOk(calls), status: async () => steps.shift()!, site, seed: async (_c: any, tenantId: string) => { seeded.push(tenantId); return noSeed() } }
          let now = new Date()
          expect(await provisionPass(c(), { env: ON, config: CFG, now, deps })).toMatchObject({ started: 1 })
          expect(calls).toHaveLength(1)
          expect(calls[0].business).toBe(erpBusinessId(t.A.tenant.id))
          expect(calls[0].profile).toMatchObject({ cr_number: "123456-1", address: { line1: "Building 1, Road 2", city: "Manama" }, country: "Bahrain", currency: "BHD", vat: { registered: false, rate: 10 }, version: 1 })
          expect(calls[0].profile.logo).toBeUndefined()
          let biz = (await erp().listErpBusinesses({ tenant_id: t.A.tenant.id }))[0]
          expect(biz).toMatchObject({ state: "provisioning", erp_step: "requested" })
          // The poll is not due yet.
          expect((await provisionPass(c(), { env: ON, config: CFG, now: new Date(now.getTime() + 1000), deps })).considered).toBe(0)
          for (let i = 0; i < 3; i++) {
            now = new Date(now.getTime() + 60_000)
            await provisionPass(c(), { env: ON, config: CFG, now, deps })
          }
          biz = (await erp().listErpBusinesses({ tenant_id: t.A.tenant.id }))[0]
          expect(biz).toMatchObject({ state: "ready", erp_step: "active", erp_company: "Synthetic A W.L.L.", last_error_reason: null, provision_attempts: 0 })
          expect(seeded).toEqual([t.A.tenant.id])
          expect(calls).toHaveLength(1)
          // Events now flow.
          await enqInvoice(t.A.tenant.id, "order_prov")
          expect((await deliver(fake(applied).send)).applied).toBe(1)
        })

        it("a step that reports an error is continued with backoff, and after the limit the business is failed until retry_failed asks again", async () => {
          await setErpProfile(t.A.tenant.id, complete)
          await ledger(t.A.tenant.id)
          const calls: any[] = []
          const deps = { entitlement: ENTITLED, start: startOk(calls, { kind: "state", state: "registered", error: "step_failed", status: 202 }), status: async () => ({ kind: "state" as const, state: "registered" as const, error: "step_failed", status: 200 }), site, seed: noSeed }
          let now = new Date()
          let guard = 0
          while (((await erp().listErpBusinesses({ tenant_id: t.A.tenant.id }))[0].state !== "failed") && guard++ < 20) {
            await provisionPass(c(), { env: ON, config: CFG, now, deps })
            now = new Date(now.getTime() + 31 * 60_000)
          }
          const biz = (await erp().listErpBusinesses({ tenant_id: t.A.tenant.id }))[0]
          expect(biz).toMatchObject({ state: "failed", provision_attempts: PROVISION_MAX_FAILURES })
          expect(biz.last_error_reason).toBe("provision:step_failed_registered")
          expect(await erpSyncStatus(c(), t.A.tenant.id, ON)).toMatchObject({ provisioning: { state: "failed", erp_step: "registered" } })
          // Failed businesses are not delivered to and not polled.
          await enqInvoice(t.A.tenant.id, "order_failed")
          expect((await deliver(fake(applied).send)).claimed).toBe(0)
          expect((await provisionPass(c(), { env: ON, config: CFG, now, deps })).considered).toBe(0)
          expect(await requestProvisioningAgain(c(), t.B.tenant.id)).toBe(false)
          expect(await requestProvisioningAgain(c(), t.A.tenant.id)).toBe(true)
          expect((await erp().listErpBusinesses({ tenant_id: t.A.tenant.id }))[0]).toMatchObject({ state: "requested", provision_attempts: 0 })
        })

        it("a permanent refusal (the agent's 422 for an unsupported market) fails at once; a retryable one backs off", async () => {
          await setErpProfile(t.A.tenant.id, complete)
          await ledger(t.A.tenant.id)
          const now = new Date()
          await provisionPass(c(), { env: ON, config: CFG, now, deps: { entitlement: ENTITLED, start: async () => ({ kind: "retryable", reason: "http_502", status: 502 }) } })
          let biz = (await erp().listErpBusinesses({ tenant_id: t.A.tenant.id }))[0]
          expect(biz).toMatchObject({ state: "requested", provision_attempts: 1, last_error_reason: "provision:http_502" })
          expect(new Date(biz.provision_next_at).getTime()).toBe(now.getTime() + PROVISION_BACKOFF_BASE_MS)
          await provisionPass(c(), { env: ON, config: CFG, now: new Date(now.getTime() + 61_000), deps: { entitlement: ENTITLED, start: async () => ({ kind: "permanent", reason: "http_422:invalid", status: 422 }) } })
          biz = (await erp().listErpBusinesses({ tenant_id: t.A.tenant.id }))[0]
          expect(biz).toMatchObject({ state: "failed", last_error_reason: "provision:http_422:invalid" })
        })

        it("the sweep never requests a ledger, not even for a test business that opted in (lazy provisioning)", async () => {
          await setErpProfile(t.A.tenant.id, { ...complete, auto_provision: true })
          const out = await sweepMissingFacts(c(), { env: ON, skipMaster: true })
          expect(out.requested).toBe(0)
          expect(await erp().listErpBusinesses({}, { take: 10 })).toHaveLength(0)
        })
      })

      /* ------------------------------------------------------------------ master data (PR #10) */

      describe("master data", () => {
        it("product sync emits only changed records, with a monotonic version and a deterministic id, and only for a business that has a ledger", async () => {
          const productSvc: any = c().resolve(Modules.PRODUCT)
          const link: any = c().resolve(ContainerRegistrationKeys.LINK)
          const [p] = await productSvc.createProducts([{ title: "Synthetic widget", metadata: { title_ar: "أداة" }, variants: [{ title: "Default variant", sku: "SYN-W-1", manage_inventory: false }] }])
          await link.create({ [TENANT_MODULE]: { foulad_tenant_id: t.A.tenant.id }, [Modules.PRODUCT]: { product_id: p.id } })
          // No ledger requested yet: the catalogue is not pushed.
          expect(await emitProductMaster(c(), p.id, { env: ON })).toEqual([{ status: "skipped", reason: "no_ledger_requested" }])
          expect(await rows()).toHaveLength(0)
          await ledger(t.A.tenant.id)
          const [first] = (await emitProductMaster(c(), p.id, { env: ON })) as any[]
          expect(first.status).toBe("created")
          const variantId = p.variants[0].id
          expect(first.row).toMatchObject({ event_id: `prd_${variantId}:v1`, type: "product.upserted", source_id: variantId, status: "pending" })
          expect(first.row.payload).toMatchObject({ sku: "SYN-W-1", name_en: "Synthetic widget", name_ar: "أداة", is_stock_item: false, version: 1, tax_class: "standard" })
          // Unchanged: nothing.
          expect((await emitProductMaster(c(), p.id, { env: ON }))[0].status).toBe("unchanged")
          // Changed: version 2.
          await productSvc.updateProducts(p.id, { title: "Synthetic widget XL" })
          const [second] = (await emitProductMaster(c(), p.id, { env: ON })) as any[]
          expect(second.row).toMatchObject({ event_id: `prd_${variantId}:v2` })
          expect(second.row.payload.version).toBe(2)
          expect(await rows({ type: "product.upserted" })).toHaveLength(2)
          // Another business never gets it.
          expect(await rows({ tenant_id: t.B.tenant.id })).toHaveLength(0)
        })

        it("profile.updated: the first one after provisioning is version 2, an unchanged profile adds nothing", async () => {
          await ledger(t.A.tenant.id)
          // Without registration number and city the snapshot cannot be built: kept as a dead letter, not invented.
          const bad = (await emitProfileMaster(c(), t.A.tenant.id, { env: ON })) as any
          expect(bad.row).toMatchObject({ status: "failed_permanent", last_error_reason: "invalid_input" })
          const [ten] = await (c().resolve(TENANT_MODULE) as any).listTenants({ id: t.A.tenant.id }, { take: 1 })
          await (c().resolve(TENANT_MODULE) as any).updateTenants({ id: t.A.tenant.id, settings: { ...(typeof ten.settings === "string" ? JSON.parse(ten.settings) : ten.settings ?? {}), erp_profile: { cr_number: "123456-1", city: "Manama", address_line1: "Road 2" } } })
          const ok = (await emitProfileMaster(c(), t.A.tenant.id, { env: ON })) as any
          expect(ok.status).toBe("created")
          expect(ok.row.event_id).toBe(`prof_${erpBusinessId(t.A.tenant.id)}:v2`)
          expect(ok.row.payload.profile).toMatchObject({ version: 2, cr_number: "123456-1", country: "Bahrain", currency: "BHD" })
          expect((await emitProfileMaster(c(), t.A.tenant.id, { env: ON })).status).toBe("unchanged")
        })

        it("an order's invoice waits for its customer and item events, and delivery goes master data first", async () => {
          const productSvc: any = c().resolve(Modules.PRODUCT)
          const link: any = c().resolve(ContainerRegistrationKeys.LINK)
          const [p] = await productSvc.createProducts([{ title: "Synthetic widget", variants: [{ title: "Default variant", sku: "SYN-W-2", manage_inventory: false, prices: [{ currency_code: "bhd", amount: 4.995 }] }], status: "published" }])
          await link.create({ [TENANT_MODULE]: { foulad_tenant_id: t.A.tenant.id }, [Modules.PRODUCT]: { product_id: p.id } })
          const { result: order } = await createOrderWorkflow(c()).run({
            input: {
              region_id: t.A.region_id, sales_channel_id: t.A.sales_channel_id, currency_code: "bhd", status: "pending", email: "master-shopper@example.com",
              items: [{ title: "Synthetic widget", quantity: 2, unit_price: 4.995, variant_id: p.variants[0].id, product_id: p.id }],
              shipping_methods: [{ name: "Standard", amount: 0.5 }],
            } as any,
          })
          const r = (await emitOrderInvoiced(c(), (order as any).id, "req_master_0001", ON)) as any
          expect(r.status).toBe("created")
          expect(r.row.depends_on.length).toBeGreaterThanOrEqual(3)
          expect(r.row.depends_on).toEqual(expect.arrayContaining([`prd_${p.variants[0].id}:v1`, "prd_delivery:v1"]))
          expect(r.row.depends_on.some((d: string) => d.startsWith("cus_"))).toBe(true)
          expect(r.row.payload.lines.map((l: any) => l.sku)).toEqual(["SYN-W-2", "SEDRA-DELIVERY"])
          // No personal data leaves Core: not even in the customer event.
          expect(JSON.stringify(await rows())).not.toContain("master-shopper@example.com")
          await ready(t.A.tenant.id)
          const f = fake(applied)
          for (let i = 0; i < 3; i++) await deliver(f.send)
          const order_ = f.calls.map((x) => x.event_id)
          expect(order_[order_.length - 1]).toBe(r.row.event_id)
          expect(order_).toHaveLength(4)
        })

        it("seedMasterData sends the profile, the delivery item and every product, and is idempotent", async () => {
          const productSvc: any = c().resolve(Modules.PRODUCT)
          const link: any = c().resolve(ContainerRegistrationKeys.LINK)
          const [p] = await productSvc.createProducts([{ title: "Seeded", variants: [{ title: "Default variant", sku: "SYN-S-1" }] }])
          await link.create({ [TENANT_MODULE]: { foulad_tenant_id: t.A.tenant.id }, [Modules.PRODUCT]: { product_id: p.id } })
          await ledger(t.A.tenant.id)
          const first = await seedMasterData(c(), t.A.tenant.id, ON)
          expect(first.products).toBe(1)
          const n = (await rows()).length
          await seedMasterData(c(), t.A.tenant.id, ON)
          expect((await rows()).length).toBe(n)
        })
      })

      /* ------------------------------------------------------------------ real order, payment, refund, cancel: subscribers and sweep */

      const realOrder = async (tenant: any, over: any = {}) => {
        const { result: order } = await createOrderWorkflow(c()).run({
          input: { region_id: tenant.region_id, sales_channel_id: tenant.sales_channel_id, currency_code: "bhd", status: "pending", items: [{ title: "Synthetic widget", quantity: 2, unit_price: 4.995 }], metadata: { created_by: "user:user_erp_staff" }, ...over } as any,
        })
        return order as any
      }
      /** A captured payment on the order, through the real payment tables (provider pp_system_default). */
      const capturedPayment = async (orderId: string, id: string, amount = 10.989) => {
        const paymentSvc: any = c().resolve(Modules.PAYMENT)
        const link: any = c().resolve(ContainerRegistrationKeys.LINK)
        const [pc] = await paymentSvc.createPaymentCollections([{ currency_code: "bhd", amount }])
        await link.create({ [Modules.ORDER]: { order_id: orderId }, [Modules.PAYMENT]: { payment_collection_id: pc.id } })
        await pg().raw(`insert into payment_session (id, currency_code, amount, raw_amount, provider_id, data, context, status, payment_collection_id, created_at, updated_at)
                        values (?, 'bhd', ?, ?::jsonb, 'pp_system_default', '{}', '{}', 'authorized', ?, now(), now())`, [`payses_${id}`, amount, JSON.stringify({ value: String(amount), precision: 20 }), pc.id])
        await pg().raw(`insert into payment (id, amount, raw_amount, currency_code, provider_id, data, payment_collection_id, payment_session_id, captured_at, created_at, updated_at)
                        values (?, ?, ?::jsonb, 'bhd', 'pp_system_default', '{}', ?, ?, now(), now(), now())`, [id, amount, JSON.stringify({ value: String(amount), precision: 20 }), pc.id, `payses_${id}`])
        await pg().raw(`insert into capture (id, amount, raw_amount, payment_id, created_by, created_at, updated_at) values (?, ?, ?::jsonb, ?, 'user_erp_cashier', now(), now())`, [`capt_${id}`, amount, JSON.stringify({ value: String(amount), precision: 20 }), id])
        return pc
      }
      const refundRow = (paymentId: string, id: string, amount: number) =>
        pg().raw(`insert into refund (id, amount, raw_amount, payment_id, created_by, status, created_at, updated_at) values (?, ?, ?::jsonb, ?, 'user_erp_staff', 'succeeded', now(), now())`, [id, amount, JSON.stringify({ value: String(amount), precision: 20 }), paymentId])

      it("emits order.invoiced from a real order through the subscriber, with the actor from the order", async () => {
        const prev = process.env.SEDRA_DISABLE_ERP_SYNC
        delete process.env.SEDRA_DISABLE_ERP_SYNC
        try {
          const order = await realOrder(t.A, { email: "shopper@example.com" })
          await erpOrderInvoiced({ event: { name: "order.placed", data: { id: order.id } }, container: c() } as any)
          await erpOrderInvoiced({ event: { name: "order.completed", data: { id: order.id } }, container: c() } as any)
          const list = await rows({ tenant_id: t.A.tenant.id, type: "order.invoiced" })
          expect(list).toHaveLength(1)
          const r = list[0]
          expect(r).toMatchObject({ event_id: `ord_${order.id}:invoiced`, type: "order.invoiced", status: "pending", actor_type: "user", actor_id: "user_erp_staff", erp_business_id: erpBusinessId(t.A.tenant.id) })
          expect(r.payload.lines).toHaveLength(1)
          expect(r.payload.lines[0]).toMatchObject({ qty: 2, price: 4.995 })
          // Medusa links the order to a customer by its email: the Core customer id is the ERP party key.
          expect(r.payload.customer_id).toMatch(/^cus_/)
          expect(r.payload.walkin_key).toBeUndefined()
          expect(r.payload.core).toBeUndefined()
          expect(r.meta.core).toMatchObject({ currency: "bhd" })
          expect(JSON.stringify(await rows())).not.toContain("shopper@example.com")
          // The same order on a real merchant's channel writes nothing.
          const real = await realOrder(t.REAL, { metadata: {} })
          await erpOrderInvoiced({ event: { name: "order.placed", data: { id: real.id } }, container: c() } as any)
          expect(await rows({ tenant_id: t.REAL.tenant.id })).toHaveLength(0)
        } finally {
          if (prev === undefined) delete process.env.SEDRA_DISABLE_ERP_SYNC
          else process.env.SEDRA_DISABLE_ERP_SYNC = prev
        }
      })

      it("catch-up sweep: re-enqueues order, capture, refund and cancellation facts whose subscriber enqueue failed, without duplicates", async () => {
        const order = await realOrder(t.A)
        const noise = await realOrder(t.B)
        await ledger(t.A.tenant.id)
        await ready(t.A.tenant.id)
        await capturedPayment(order.id, "pay_sweep1")
        await refundRow("pay_sweep1", "refund_sweep1", 4.995)

        const first = await sweepMissingFacts(c(), { env: ON, skipMaster: true })
        expect(first).toMatchObject({ businesses: 1, invoices: 1, payments: 1, refunds: 1, errors: 0 })
        const ids = (await rows({ tenant_id: t.A.tenant.id })).map((r: any) => r.event_id).sort()
        expect(ids).toContain("pay_pay_sweep1:captured")
        expect(ids).toContain("ref_refund_sweep1:refunded")
        expect(await rows({ tenant_id: t.B.tenant.id })).toHaveLength(0)
        expect(noise.id).toBeTruthy()
        // Capture waits for the invoice; the refund waits for the invoice and a moment for its credit note.
        const cap = await byId("pay_pay_sweep1:captured")
        expect(cap.depends_on).toEqual([`ord_${order.id}:invoiced`])
        expect(cap.payload).toMatchObject({ amount: 10.989, provider: "other" })
        expect(cap.actor_id).toBe("user_erp_cashier")
        const ref = await byId("ref_refund_sweep1:refunded")
        expect(new Date(ref.next_attempt_at).getTime()).toBeGreaterThan(Date.now() + 30_000)
        // Second pass: nothing new, no duplicates.
        const again = await sweepMissingFacts(c(), { env: ON, skipMaster: true })
        expect(again).toMatchObject({ invoices: 0, payments: 0, refunds: 0, cancellations: 0, errors: 0 })
        expect((await rows({ tenant_id: t.A.tenant.id })).map((r: any) => r.event_id).sort()).toEqual(ids)
        // Canceled afterwards: the cancellation is swept once.
        await pg().raw(`update "order" set status = 'canceled', canceled_at = now() where id = ?`, [order.id])
        expect((await sweepMissingFacts(c(), { env: ON, skipMaster: true })).cancellations).toBe(1)
        // A refund event for the same payment is idempotent too.
        expect((await emitPaymentRefunded(c(), "pay_sweep1", null, ON)).map((x: any) => x.status)).toEqual(["exists"])
      })

      it("catch-up sweep: a canceled order that was invoiced gets its credit note", async () => {
        const order = await realOrder(t.A)
        await ledger(t.A.tenant.id)
        expect((await sweepMissingFacts(c(), { env: ON, skipMaster: true })).invoices).toBe(1)
        await pg().raw(`update "order" set status = 'canceled', canceled_at = now() where id = ?`, [order.id])
        expect((await sweepMissingFacts(c(), { env: ON, skipMaster: true })).cancellations).toBe(1)
        const cn = await byId(`ord_${order.id}:cancelled`)
        expect(cn).toMatchObject({ type: "order.cancelled", depends_on: [`ord_${order.id}:invoiced`], status: "pending" })
        expect((await sweepMissingFacts(c(), { env: ON, skipMaster: true })).cancellations).toBe(0)
      })

      it("a captured payment of a booking becomes deposit.received (no invoice needed)", async () => {
        const paymentSvc: any = c().resolve(Modules.PAYMENT)
        const [pc] = await paymentSvc.createPaymentCollections([{ currency_code: "bhd", amount: 3 }])
        const start = new Date(Date.now() + 864e5)
        await (c().resolve(BOOKING_MODULE) as any).createBookings([{
          tenant_id: t.A.tenant.id, reference: "ERP-BK-1", location_id: "loc_erp", service_id: "svc_erp", starts_at: start, ends_at: new Date(+start + 3600e3), block_starts_at: start, block_ends_at: new Date(+start + 3600e3),
          status: "confirmed", price: "10.000", currency_code: "bhd", deposit_amount: "3.000", paid_amount: "3.000", payment_mode: "deposit", payment_status: "deposit_paid", channel: "app", payment_collection_id: pc.id,
        }])
        await pg().raw(`insert into payment_session (id, currency_code, amount, raw_amount, provider_id, data, context, status, payment_collection_id, created_at, updated_at) values ('payses_dep', 'bhd', 3, '{"value":"3","precision":20}', 'pp_system_default', '{}', '{}', 'authorized', ?, now(), now())`, [pc.id])
        await pg().raw(`insert into payment (id, amount, raw_amount, currency_code, provider_id, data, payment_collection_id, payment_session_id, captured_at, created_at, updated_at) values ('pay_dep1', 3, '{"value":"3","precision":20}', 'bhd', 'pp_system_default', '{}', ?, 'payses_dep', now(), now(), now())`, [pc.id])
        await ledger(t.A.tenant.id)
        expect((await sweepMissingFacts(c(), { env: ON, skipMaster: true })).payments).toBe(1)
        const d = await byId("pay_pay_dep1:deposit")
        expect(d).toMatchObject({ type: "deposit.received", status: "pending", depends_on: [] })
        expect(d.payload).toMatchObject({ amount: 3, walkin_key: "walkin", customer_name: "Walk-in customer" })
        // SEDRA_ERP_DEPOSIT_PROVIDER is OFF here: the deposit is byte-identical to what main sent (no order_id, no provider; the ON shape is asserted in
        // erp-booking-advances.spec.ts and erp-booking-lifecycle.spec.ts).
        expect(d.payload.order_id).toBeUndefined()
        expect(d.payload.provider).toBeUndefined()
      })

      /* ------------------------------------------------------------------ review follow-ups (PR #222) */

      it("a not-provisioned site is waited for only up to the attempt cap, then dead-lettered with a clear reason", async () => {
        await enqInvoice(t.A.tenant.id, "order_cap")
        await ready(t.A.tenant.id)
        const [row] = await rows()
        await erp().updateErpOutboxEvents({ id: row.id, attempts: ERP_MAX_ATTEMPTS - 1 })
        const wait = fake(() => ({ kind: "not_provisioned", reason: "erp_site_missing", status: 404 }))
        expect(await deliver(wait.send)).toMatchObject({ dead_lettered: 1, waiting_provisioning: 0 })
        expect((await rows())[0]).toMatchObject({ status: "failed_permanent", last_error_reason: "retries_exhausted:erp_site_missing" })
      })

      it("a marketplace order (an item of another business) is dead-lettered as marketplace_unsupported and never touches the vendor's outbox", async () => {
        const productSvc: any = c().resolve(Modules.PRODUCT)
        const link: any = c().resolve(ContainerRegistrationKeys.LINK)
        const [p] = await productSvc.createProducts([{ title: "Vendor widget", variants: [{ title: "Default variant", sku: "SYN-V-1", manage_inventory: false }], status: "published" }])
        await link.create({ [TENANT_MODULE]: { foulad_tenant_id: t.B.tenant.id }, [Modules.PRODUCT]: { product_id: p.id } })
        const order = await realOrder(t.A, { items: [{ title: "Vendor widget", quantity: 1, unit_price: 4.995, variant_id: p.variants[0].id, product_id: p.id }] })
        const r = (await emitOrderInvoiced(c(), order.id, null, ON)) as any
        expect(r.row).toMatchObject({ tenant_id: t.A.tenant.id, status: "failed_permanent", last_error_reason: "marketplace_unsupported", event_id: `ord_${order.id}:invoiced` })
        expect(await rows({ tenant_id: t.B.tenant.id })).toHaveLength(0)
        expect(await erp().listErpBusinesses({ tenant_id: t.B.tenant.id }, { take: 5 })).toHaveLength(0)
        // Visible to platform admins in the failed-operations audit.
        const audit = await (c().resolve(AGENT_GOVERNANCE_MODULE) as any).listAuditLogs({ capability: ERP_DELIVERY_CAPABILITY, tenant_id: t.A.tenant.id }, { take: 10 })
        expect(audit.some((a: any) => a.error === "marketplace_unsupported")).toBe(true)
      })

      it("an invoice that could not be built is rebuilt from its source by the sweep and by retry_failed (not stuck as payload_mismatch)", async () => {
        const o1 = await realOrder(t.A)
        const o2 = await realOrder(t.A)
        await ready(t.A.tenant.id)
        // Break the source (a currency Core cannot post), emit: an unbuilt dead letter.
        await pg().raw(`update "order" set currency_code = 'usd' where id in (?, ?)`, [o1.id, o2.id])
        const bad = (await emitOrderInvoiced(c(), o1.id, null, ON)) as any
        await emitOrderInvoiced(c(), o2.id, null, ON)
        expect(bad.row).toMatchObject({ status: "failed_permanent", last_error_reason: "unsupported_currency", payload: { source_id: o1.id } })
        // The source is fixed: the sweep heals o1 in place.
        await pg().raw(`update "order" set currency_code = 'bhd' where id = ?`, [o1.id])
        const sw = await sweepMissingFacts(c(), { env: ON, skipMaster: true })
        expect(sw.errors).toBe(0)
        const healed = await byId(`ord_${o1.id}:invoiced`)
        expect(healed).toMatchObject({ status: "pending", attempts: 0, last_error_reason: null })
        expect(healed.payload).toMatchObject({ type: "order.invoiced", event_id: `ord_${o1.id}:invoiced`, order_id: o1.id })
        expect(healed.payload.source_id).toBeUndefined()
        expect((await rows({ event_id: `ord_${o1.id}:invoiced` }))).toHaveLength(1)
        expect(await byId(`ord_${o2.id}:invoiced`)).toMatchObject({ status: "failed_permanent", payload: { source_id: o2.id } })
        await pg().raw(`update "order" set currency_code = 'bhd' where id = ?`, [o2.id])
        // retry_failed heals o2 (it would otherwise requeue a payload that dead-letters again).
        expect(await retryFailedErpEvents(c(), t.A.tenant.id, [`ord_${o2.id}:invoiced`], { env: ON, rebuild: rebuildUnbuilt })).toMatchObject({ requeued: 1, event_ids: [`ord_${o2.id}:invoiced`] })
        expect((await byId(`ord_${o2.id}:invoiced`)).payload).toMatchObject({ order_id: o2.id })
        // Still unbuildable: stays a dead letter and is reported, never requeued.
        await pg().raw(`update "order" set currency_code = 'usd' where id = ?`, [o2.id])
        await pg().raw(`update foulad_erp_outbox set status = 'failed_permanent', payload = ?::jsonb where event_id = ?`, [JSON.stringify({ source_id: o2.id }), `ord_${o2.id}:invoiced`])
        expect(await retryFailedErpEvents(c(), t.A.tenant.id, [`ord_${o2.id}:invoiced`], { env: ON, rebuild: rebuildUnbuilt })).toMatchObject({ requeued: 0, still_unbuildable: [`ord_${o2.id}:invoiced`] })
        // Delivery of the healed row works end to end.
        const f = fake(applied)
        for (let i = 0; i < 3; i++) await deliver(f.send)
        expect(f.calls.map((x) => x.event_id)).toContain(`ord_${o1.id}:invoiced`)
      })

      it("a later partial capture of the same payment is posted as its own payment.captured, by the emitter and by the sweep", async () => {
        const order = await realOrder(t.A)
        await ready(t.A.tenant.id)
        await emitOrderInvoiced(c(), order.id, null, ON)
        await capturedPayment(order.id, "pay_multi", 6)
        expect((await emitPaymentCaptured(c(), "pay_multi", null, ON)).map((x: any) => x.status)).toEqual(["created"])
        expect((await byId("pay_pay_multi:captured")).payload.amount).toBe(6)
        // A second capture lands later on the same payment.
        await pg().raw(`insert into capture (id, amount, raw_amount, payment_id, created_by, created_at, updated_at) values ('capt_multi2', 4, '{"value":"4","precision":20}', 'pay_multi', 'user_erp_cashier', now() + interval '1 minute', now())`)
        const sw = await sweepMissingFacts(c(), { env: ON, skipMaster: true })
        expect(sw).toMatchObject({ payments: 1, errors: 0 })
        const second = await byId("pay_pay_multi:captured:capt_multi2")
        expect(second).toMatchObject({ type: "payment.captured", status: "pending", depends_on: [`ord_${order.id}:invoiced`] })
        expect(second.payload.amount).toBe(4)
        // The first row is untouched; a repeat adds nothing.
        expect((await byId("pay_pay_multi:captured")).payload.amount).toBe(6)
        expect((await emitPaymentCaptured(c(), "pay_multi", null, ON)).map((x: any) => x.status)).toEqual(["exists", "exists"])
        expect((await sweepMissingFacts(c(), { env: ON, skipMaster: true })).payments).toBe(0)
        // A row emitted before per-capture ids carried the whole sum: the second capture is covered by it, not posted twice.
        await capturedPayment(order.id, "pay_legacy", 10)
        await pg().raw(`insert into capture (id, amount, raw_amount, payment_id, created_by, created_at, updated_at) values ('capt_legacy2', 4, '{"value":"4","precision":20}', 'pay_legacy', 'user_erp_cashier', now() + interval '1 minute', now())`)
        await enqPayment(t.A.tenant.id, "pay_legacy", order.id)
        await erp().updateErpOutboxEvents({ id: (await byId("pay_pay_legacy:captured")).id, payload: { ...payment("pay_legacy", order.id), amount: 14 } })
        expect((await emitPaymentCaptured(c(), "pay_legacy", null, ON)).map((x: any) => x.status)).toEqual(["exists"])
        expect(await rows({ source_id: "pay_legacy" })).toHaveLength(1)
      })

      /* ------------------------------------------------------------------ reconciliation */

      it("reconcile: matched amounts are recorded; a document ERP lacks is sent again; a mismatch is audited; Core's tax is never recomputed", async () => {
        const tid = t.A.tenant.id
        const meta = { core: { expected_invoice_total: 10.989 } }
        await enqInvoice(tid, "order_m1", ON, SYSTEM, { meta })
        await enqInvoice(tid, "order_m2", ON, SYSTEM, { meta })
        await enqInvoice(tid, "order_m3", ON, SYSTEM, { meta })
        await enqPayment(tid, "pay_m1", "order_m1")
        await ready(tid)
        const f = fake(applied)
        for (let i = 0; i < 3; i++) await deliver(f.send)
        expect((await rows({ status: "applied" })).length).toBe(4)
        const found = (id: string, amount: number, extra: any = {}) => ({ doctype: "Sales Invoice", document: `D-${id}`, docstatus: 1, posting_date: "2026-12-04", amount, outstanding: 0, order_id: null, is_return: 0, payment_type: null, ...extra })
        const later = new Date(Date.now() + 10 * 60_000)
        const out = await reconcileBusiness(c(), tid, {
          env: ON, config: CFG, now: later,
          reconcile: async () => ({
            kind: "ok", missing: ["ord_order_m3:invoiced"], totals: { invoiced: 0, receivable: 0, invoices: 0, received: 0, payments: 0 },
            found: { "ord_order_m1:invoiced": found("m1", 10.99), "ord_order_m2:invoiced": found("m2", 11.2), "pay_pay_m1:captured": found("p1", 5.495, { doctype: "Payment Entry", payment_type: "Receive" }) },
          }),
        })
        expect(out).toMatchObject({ checked: 4, matched: 2, mismatch: 1, requeued: 1 })
        // 10.990 against Core's 10.989 is a rounding difference at ERP; 11.200 is not.
        expect((await byId("ord_order_m1:invoiced")).meta.reconcile).toMatchObject({ status: "matched", erp_amount: 10.99, core_amount: 10.989 })
        expect((await byId("ord_order_m2:invoiced")).meta.reconcile).toMatchObject({ status: "mismatch", erp_amount: 11.2 })
        expect(await byId("ord_order_m3:invoiced")).toMatchObject({ status: "pending", attempts: 0 })
        expect((await byId("ord_order_m3:invoiced")).meta.reconcile).toMatchObject({ status: "erp_missing", requeues: 1 })
        const audit = await (c().resolve(AGENT_GOVERNANCE_MODULE) as any).listAuditLogs({ tenant_id: tid, status: ["failed"] }, { take: 10 })
        expect(audit.map((a: any) => a.error)).toEqual(["reconcile_mismatch"])
        expect((await erpSyncStatus(c(), tid, ON)).reconcile).toMatchObject({ matched: 2, mismatch: 1, erp_missing: 1 })
        // Flag off or not configured: nothing is asked.
        expect(await reconcileBusiness(c(), tid, { env: OFF, config: CFG })).toMatchObject({ skipped: "disabled" })
        expect(await reconcileBusiness(c(), tid, { env: ON, config: null })).toMatchObject({ skipped: "not_configured" })
        expect(await reconcileBusiness(c(), t.B.tenant.id, { env: ON, config: CFG })).toMatchObject({ skipped: "not_ready" })
      })
    })
  },
})
