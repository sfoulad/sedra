import crypto from "node:crypto"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { createOrderWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { ERP_MODULE } from "../../src/modules/erp"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { deliverDue, enqueueErpEvent, erpSyncStatus, retryFailedErpEvents, type ErpActor, type Sender } from "../../src/lib/foulad/erp/outbox"
import { buildCancelledEvent, buildRefundedEvent } from "../../src/lib/foulad/erp/events"
import { releaseHeldEvents } from "../../src/lib/foulad/erp/release-held"
import { revalidateCreditNoteHolds } from "../../src/lib/foulad/erp/credit-note-hold"
import { periodBlockedItems } from "../../src/lib/foulad/erp/period-blocked"
import { correctionEventId, supersedeBlockedEvent } from "../../src/lib/foulad/erp/supersede"
import { withCreditLock } from "../../src/lib/foulad/erp/credit-lock"
import { invoke } from "../../src/lib/foulad/pipeline"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"
import type { ErpOutcome } from "../../src/lib/foulad/erp/client"

jest.setTimeout(240 * 1000)

/**
 * Owner directive 2026-12-22: ERP 422 credit_note_open is a recoverable hold; 422 period_closed stays blocked and is resolved only by a NEW audited event.
 * Real Postgres and module, events built by Core's own builders, a fake ERP gateway (stub sender). No live gateway is ever called.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("credit_note_open hold and period_closed correction", () => {
      const ON = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "" } as NodeJS.ProcessEnv
      const RELEASE_ON = { ...ON, SEDRA_ERP_RELEASE_HELD_ALLOWLIST: "erp_credit_note_open:order.cancelled" } as NodeJS.ProcessEnv
      const CFG = { url: "http://erp-gateway.invalid", keyId: "core-test", secret: "not-a-real-secret", timeoutMs: 2000 }
      const SYSTEM: ErpActor = { type: "system", id: null, correlation_id: null }
      const t: Record<string, any> = {}
      const c = () => getContainer()
      const erp = () => c().resolve(ERP_MODULE) as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const md5 = (v: unknown) => crypto.createHash("md5").update(JSON.stringify(v)).digest("hex")
      const rows = async (filter: any = {}) => erp().listErpOutboxEvents(filter, { take: 200 })
      const byId = async (eventId: string) => (await rows({ event_id: eventId }))[0]
      const ready = async (tenantId: string) => {
        await ensureErpBusiness(c(), tenantId, { booksStartAt: new Date(Date.now() - 864e5 * 90) })
        await setErpProvisioningState(c(), tenantId, "ready")
      }
      const invoice = (orderId: string) => ({ type: "order.invoiced", event_id: `ord_${orderId}:invoiced`, order_id: orderId, date: "2026-12-04", customer_id: "cus_test", customer_name: "Test Shopper", lines: [{ sku: "SYN-WIDGET", qty: 1, price: 4.995 }] })
      const enq = (tenantId: string, type: string, event: any, sourceId: string, dependsOn: string[] = [], meta?: any) =>
        enqueueErpEvent(c(), { tenantId, type: type as any, eventId: event.event_id, sourceId, event, actor: SYSTEM, dependsOn, ...(meta ? { meta } : {}) }, ON)
      /** The invoice row carries Core's expected total (the basis of every credit cap). */
      const enqInvoice = (tenantId: string, orderId: string, total = 10) => enq(tenantId, "order.invoiced", invoice(orderId), orderId, [], { core: { expected_invoice_total: total } })
      /** ERP's closed periods, as the closed_periods report would list them. */
      const erpPeriods = (list: { from: string; to: string }[] | null) => async () => list
      const cancel = (orderId: string) => { const b: any = buildCancelledEvent({ id: orderId, currency_code: "bhd", canceled_at: new Date() }, {}); expect(b.ok).toBe(true); return b.event }
      const refund = (refundId: string, orderId: string, at: Date = new Date()) => { const b: any = buildRefundedEvent({ id: refundId, amount: 5, created_at: at }, orderId, "bhd", {}); expect(b.ok).toBe(true); return b.event }
      const refuse = (code: string): ErpOutcome => ({ kind: "permanent", reason: "http_422:rejected", status: 422, code })
      /** A fake ERP: `answer` decides per event; every send is recorded. */
      const fake = (answer: (ev: any) => ErpOutcome) => {
        const calls: string[] = []
        const send: Sender = async (_cfg, _b, req) => { calls.push(String(req.event.event_id)); return answer(req.event) }
        return { calls, send }
      }
      const ok = (ev: any): ErpOutcome => ({ kind: "applied", document: `ACC-${String(ev.event_id).length}`, status: 200, duplicate: false })
      const deliver = (send: Sender) => deliverDue(c(), { env: ON, config: CFG, send })
      const drain = async (send: Sender, n = 5) => { for (let i = 0; i < n; i++) await deliver(send) }
      const release = (tenantId: string, extra: any = {}, env = RELEASE_ON) => releaseHeldEvents(c(), { tenantId, reasons: ["erp_credit_note_open"], env, ...extra })
      const reasonOf = async (p: Promise<unknown>) => { try { await p; return null } catch (e: any) { return e?.details?.reason ?? e?.reason ?? e?.message } }

      beforeEach(async () => {
        const tenants: any = c().resolve(TENANT_MODULE)
        const mk = async (handle: string) => {
          const r = await provisionTenant(c(), { handle, name: handle })
          await tenants.updateTenants({ id: r.tenant.id, settings: { ...(r.tenant.settings ?? {}), test_business: true } })
          return r
        }
        t.A = await mk("erp-cn-synthetic-a")
        t.B = await mk("erp-cn-synthetic-b")
        await ready(t.A.tenant.id)
        await ready(t.B.tenant.id)
      })

      /** A real Medusa order of the tenant: the release revalidates against the live order and its invoice (#394), so a held cancellation that is released needs one. */
      const realOrderId = async (tenant: any) => {
        const { result } = await createOrderWorkflow(c()).run({ input: { region_id: tenant.region_id, sales_channel_id: tenant.sales_channel_id, currency_code: "bhd", status: "pending", items: [{ title: "Synthetic widget", quantity: 2, unit_price: 4.995, tax_lines: [{ code: "VAT", rate: 10, description: "VAT 10%", provider_id: "tp_system" }] }], shipping_methods: [{ name: "Standard", amount: 0.5, tax_lines: [{ code: "VAT", rate: 10, description: "VAT 10%", provider_id: "tp_system" }] }] } as any })
        return (result as any).id as string
      }
      /** Invoice applied, cancellation refused with credit_note_open, refund applied later. Returns the ids. */
      const holdScenario = async (tenantId: string, orderId: string, refundId: string) => {
        await enq(tenantId, "order.invoiced", invoice(orderId), orderId)
        const cn = cancel(orderId), rf = refund(refundId, orderId)
        await enq(tenantId, "order.cancelled", cn, orderId, [`ord_${orderId}:invoiced`])
        await enq(tenantId, "payment.refunded", rf, refundId, [`ord_${orderId}:invoiced`])
        const before = await byId(cn.event_id)
        const gw = fake((ev) => (ev.type === "order.cancelled" ? refuse("credit_note_open") : ok(ev)))
        // Pass 1: the invoice. Pass 2: the cancellation (the refund waits behind it) is refused and held.
        await deliver(gw.send)
        const s2 = await deliver(gw.send)
        return { cn, rf, before, gw, s2 }
      }

      it("credit_note_open moves the cancellation to held with the original payload and event id intact, and records the blocking dependency", async () => {
        const { cn, before, s2 } = await holdScenario(t.A.tenant.id, "order_cn_a1", "ref_cn_a1")
        const held = await byId(cn.event_id)
        expect(s2.held).toBe(1)
        expect(s2.dead_lettered).toBe(0)
        expect(held.status).toBe("held")
        expect(held.last_error_reason).toBe("erp_credit_note_open")
        expect(held.event_id).toBe(before.event_id)
        expect(md5(held.payload)).toBe(md5(before.payload))
        expect(held.payload).toEqual(cn)
        expect(held.meta.erp_hold).toMatchObject({ code: "credit_note_open", original_event_id: cn.event_id, eligible: false, blocking: { kind: "related_refund", order_id: "order_cn_a1", named_by_erp: false } })
        expect(held.meta.erp_hold.waiting_on).toEqual(["ref_ref_cn_a1:refunded"])
        const st: any = await erpSyncStatus(c(), t.A.tenant.id, ON)
        expect(st.outbox.held_credit_note_open).toBe(1)
        expect(st.outbox.dead_letter).toBe(0)
      })

      it("revalidates after the related refund is applied, then still needs the allowlist, a bound preview and approval; the released resend uses the same event id exactly once", async () => {
        const o2 = await realOrderId(t.A)
        const { cn, rf, before, gw } = await holdScenario(t.A.tenant.id, o2, "ref_cn_a2")
        // The related refund has not been applied yet: not eligible.
        expect((await revalidateCreditNoteHolds(c(), t.A.tenant.id)).eligible).toBe(0)
        expect((await byId(cn.event_id)).meta.erp_hold.detail).toBe("related_refund_waiting")
        // The refund is applied in the next pass (the cancellation no longer blocks it: it is held, not pending).
        await deliver(gw.send)
        expect((await byId(rf.event_id)).status).toBe("applied")
        const rv = await revalidateCreditNoteHolds(c(), t.A.tenant.id)
        expect(rv).toMatchObject({ checked: 1, eligible: 1 })
        const h = await byId(cn.event_id)
        expect(h.status).toBe("held")
        expect(h.meta.erp_hold).toMatchObject({ eligible: true, resolved_by: [rf.event_id] })
        expect(md5(h.payload)).toBe(md5(before.payload))
        expect(gw.calls.filter((x) => x === cn.event_id)).toHaveLength(1)   // revalidation sent nothing
        // No automatic release: nothing moves without the allowlist, the preview's ids and digest.
        expect(await reasonOf(release(t.A.tenant.id, { dryRun: true }, ON))).toBe("release_allowlist_empty")
        expect(await reasonOf(release(t.A.tenant.id, {}))).toBe("release_not_bound_to_preview")
        const preview = await release(t.A.tenant.id, { dryRun: true })
        expect(preview.event_ids).toEqual([cn.event_id])
        expect(await reasonOf(release(t.A.tenant.id, { eventIds: [cn.event_id], digest: "0".repeat(64) }))).toBe("release_set_changed")
        expect((await byId(cn.event_id)).status).toBe("held")
        // Two concurrent approved releases: one wins, the other is refused; one outbox send follows.
        const res = await Promise.allSettled([release(t.A.tenant.id, { eventIds: preview.event_ids, digest: preview.digest }), release(t.A.tenant.id, { eventIds: preview.event_ids, digest: preview.digest })])
        expect(res.filter((r) => r.status === "fulfilled")).toHaveLength(1)
        expect(res.filter((r) => r.status === "rejected")).toHaveLength(1)
        const r2 = await byId(cn.event_id)
        expect(r2.status).toBe("pending")
        expect(r2.event_id).toBe(cn.event_id)
        expect(md5(r2.payload)).toBe(md5(before.payload))
        // Delivery sends the same event id once; a retry-failed in between and a second delivery pass add no second send or row.
        const ok2 = fake(ok)
        await retryFailedErpEvents(c(), t.A.tenant.id)
        await drain(ok2.send, 3)
        await retryFailedErpEvents(c(), t.A.tenant.id)
        await drain(ok2.send, 2)
        expect(ok2.calls.filter((x) => x === cn.event_id)).toHaveLength(1)
        expect((await rows({ event_id: cn.event_id }))).toHaveLength(1)
        expect((await byId(cn.event_id)).status).toBe("applied")
        // Re-enqueueing the same fact is idempotent; a changed payload under that id is refused.
        expect((await enq(t.A.tenant.id, "order.cancelled", cn, o2)).status).toBe("exists")
        expect((await enq(t.A.tenant.id, "order.cancelled", { ...cn, date: "2026-01-01" }, o2)).status).toBe("refused")
        expect((await byId(cn.event_id)).payload).toEqual(cn)
      })

      it("a second credit_note_open after a release holds again: eligibility reset, new approval needed, no dead letter", async () => {
        const { cn, gw } = await holdScenario(t.A.tenant.id, await realOrderId(t.A), "ref_cn_a3")
        await deliver(gw.send)
        await revalidateCreditNoteHolds(c(), t.A.tenant.id)
        const p = await release(t.A.tenant.id, { dryRun: true })
        await release(t.A.tenant.id, { eventIds: p.event_ids, digest: p.digest })
        await deliver(gw.send)    // ERP says credit_note_open again (a partial refund left a balance)
        const again = await byId(cn.event_id)
        expect(again.status).toBe("held")
        expect(again.meta.erp_hold).toMatchObject({ episode: 2, eligible: false })
        const p2 = await release(t.A.tenant.id, { dryRun: true })
        expect(p2.event_ids).toEqual([])
        expect(p2.blocked[0]).toMatchObject({ event_id: cn.event_id, detail: "credit_note:no_related_refund_applied" })
        expect((await erpSyncStatus(c(), t.A.tenant.id, ON) as any).outbox.dead_letter).toBe(0)
      })

      it("an unresolved or dead-lettered related refund keeps the hold; other codes and types stay dead-lettered", async () => {
        const { cn } = await holdScenario(t.A.tenant.id, "order_cn_a4", "ref_cn_a4")
        const dead = fake((ev) => (ev.type === "payment.refunded" ? refuse("refund_exceeds_invoice") : ok(ev)))
        await deliver(dead.send)
        const h: any = (await revalidateCreditNoteHolds(c(), t.A.tenant.id))
        expect(h).toMatchObject({ checked: 1, eligible: 0, blocked: 1 })
        expect((await byId(cn.event_id)).meta.erp_hold.detail).toBe("related_refund_dead_lettered")
        expect((await release(t.A.tenant.id, { dryRun: true })).blocked[0].detail).toBe("credit_note:related_refund_dead_lettered")
        // refund_credit_note_required and credit_note_open on another type are dead letters, not holds.
        await enq(t.A.tenant.id, "order.invoiced", invoice("order_cn_a5"), "order_cn_a5")
        const c5 = cancel("order_cn_a5"), r5 = refund("ref_cn_a5", "order_cn_a5")
        await enq(t.A.tenant.id, "order.cancelled", c5, "order_cn_a5", ["ord_order_cn_a5:invoiced"])
        await enq(t.A.tenant.id, "payment.refunded", r5, "ref_cn_a5", ["ord_order_cn_a5:invoiced"])
        const gw = fake((ev) => (ev.type === "order.cancelled" ? refuse("refund_credit_note_required") : ev.type === "payment.refunded" ? refuse("credit_note_open") : ok(ev)))
        await drain(gw.send, 4)
        expect((await byId(c5.event_id)).status).toBe("failed_permanent")
        expect((await byId(r5.event_id)).status).toBe("failed_permanent")
      })

      it("tenant isolation: another business's refund never resolves a hold, and its rows cannot be released", async () => {
        const a = await holdScenario(t.A.tenant.id, await realOrderId(t.A), "ref_cn_ia")
        const b = await holdScenario(t.B.tenant.id, "order_cn_ib", "ref_cn_ib")
        // Only A's refund is applied.
        const onlyA = fake((ev) => (ev.event_id === a.rf.event_id ? ok(ev) : ev.type === "payment.refunded" ? refuse("refund_exceeds_invoice") : ok(ev)))
        await deliver(onlyA.send)
        await revalidateCreditNoteHolds(c(), t.A.tenant.id)
        expect((await byId(a.cn.event_id)).meta.erp_hold.eligible).toBe(true)
        await revalidateCreditNoteHolds(c(), t.B.tenant.id)
        expect((await byId(b.cn.event_id)).meta.erp_hold.eligible).toBe(false)
        const pa = await release(t.A.tenant.id, { dryRun: true })
        expect(pa.event_ids).toEqual([a.cn.event_id])
        // A cannot name B's event.
        const cross = await release(t.A.tenant.id, { dryRun: true, eventIds: [b.cn.event_id], digest: pa.digest }).catch((e) => e)
        expect(cross).toBeInstanceOf(Error)
        expect((await byId(b.cn.event_id)).status).toBe("held")
      })

      /* ------------------------------------------------------------------ period_closed */

      const periodScenario = async (tenantId: string, orderId: string, refundId: string, withWindow = true) => {
        await enqInvoice(tenantId, orderId)
        const rf = refund(refundId, orderId, new Date("2026-10-15T09:00:00Z"))
        const dep = await enq(tenantId, "payment.refunded", rf, refundId, [`ord_${orderId}:invoiced`])
        expect(dep.status).toBe("created")
        if (withWindow) await enq(tenantId, "vat.period_closed", { type: "vat.period_closed", event_id: `bnk_vat_${orderId}:cleared`, period_start: "2026-10-01", period_end: "2026-10-31", return_reference: `VAT-${orderId}` }, `vat_${orderId}`)
        const gw = fake((ev) => (ev.type === "payment.refunded" ? refuse("period_closed") : ok(ev)))
        await drain(gw.send, 3)
        return { rf, gw }
      }

      it("period_closed stays blocked as the original event, visible in reconciliation with the window; retry never alters the date", async () => {
        const { rf, gw } = await periodScenario(t.A.tenant.id, "order_pc_1", "ref_pc_1")
        const orig = await byId(rf.event_id)
        expect(orig.status).toBe("failed_permanent")
        expect(orig.meta.erp_code).toBe("period_closed")
        expect(orig.payload.date).toBe("2026-10-15")
        const sum = md5(orig.payload)
        expect(orig.meta.closed_period).toMatchObject({ period_start: "2026-10-01", period_end: "2026-10-31" })
        const rec = await periodBlockedItems(c(), t.A.tenant.id)
        expect(rec.items).toEqual([expect.objectContaining({ event_id: rf.event_id, origin: "erp_refused", date: "2026-10-15", window: { period_start: "2026-10-01", period_end: "2026-10-31" }, correction_required: true, superseded_by: null })])
        expect((await erpSyncStatus(c(), t.A.tenant.id, ON) as any).outbox.dead_period_closed).toBe(1)
        // A retry requeues the same bytes (no date change) and ERP refuses it again.
        const r = await retryFailedErpEvents(c(), t.A.tenant.id)
        expect(r.event_ids).toContain(rf.event_id)
        expect(md5((await byId(rf.event_id)).payload)).toBe(sum)
        await drain(gw.send, 2)
        const again = await byId(rf.event_id)
        expect(again.status).toBe("failed_permanent")
        expect(md5(again.payload)).toBe(sum)
        expect(again.payload.date).toBe("2026-10-15")
        // Another business sees nothing.
        expect((await periodBlockedItems(c(), t.B.tenant.id)).items).toEqual([])
      })

      it("a window ERP did not name and Core does not know is null, never invented", async () => {
        const { rf } = await periodScenario(t.A.tenant.id, "order_pc_2", "ref_pc_2", false)
        const item = (await periodBlockedItems(c(), t.A.tenant.id)).items.find((i) => i.event_id === rf.event_id)!
        expect(item.window).toBeNull()
        expect(item.date).toBe("2026-10-15")
      })

      it("a correction is a NEW audited event with a new id and a reference; the original is untouched, out of retry, and a changed payload under an id is refused", async () => {
        const { rf, gw } = await periodScenario(t.A.tenant.id, "order_pc_3", "ref_pc_3")
        const orig = await byId(rf.event_id)
        const sum = md5(orig.payload)
        const base = { tenantId: t.A.tenant.id, originalEventId: rf.event_id, reason: "Filed return reopened by the accountant", by: "user_accountant", env: ON, closedPeriods: erpPeriods([{ from: "2026-10-01", to: "2026-10-31" }]) }
        const newId = correctionEventId(rf.event_id, "2026-11-02")
        // Dependants that name the original wait for the correction.
        await enq(t.A.tenant.id, "payment.captured", { type: "payment.captured", event_id: "pay_pc_3_dep:captured", order_id: "order_pc_3", date: "2026-12-04", amount: 1, provider: "other" }, "pc_3_dep", [rf.event_id])
        // Refusals first: date unchanged, inside the filed period, another business, bad date.
        expect(await reasonOf(supersedeBlockedEvent(c(), { ...base, newDate: "2026-10-15" }))).toBe("superseding_date_in_closed_period")
        expect(await reasonOf(supersedeBlockedEvent(c(), { ...base, newDate: "2026-10-20" }))).toBe("superseding_date_in_closed_period")
        expect(await reasonOf(supersedeBlockedEvent(c(), { ...base, newDate: "2026-02-31" }))).toBe("supersede_date_invalid")
        expect(await reasonOf(supersedeBlockedEvent(c(), { ...base, tenantId: t.B.tenant.id, newDate: "2026-11-02" }))).toBe("supersede_original_not_found")
        expect((await byId(rf.event_id)).meta.superseded_by).toBeUndefined()
        const dry = await supersedeBlockedEvent(c(), { ...base, newDate: "2026-11-02", dryRun: true })
        expect(dry).toMatchObject({ dry_run: true, new_event_id: newId, from_date: "2026-10-15", to_date: "2026-11-02" })
        expect(await byId(newId)).toBeUndefined()
        // Two concurrent corrections with different dates: exactly one wins.
        const race = await Promise.allSettled([supersedeBlockedEvent(c(), { ...base, newDate: "2026-11-02" }), supersedeBlockedEvent(c(), { ...base, newDate: "2026-11-03" })])
        expect(race.filter((x) => x.status === "fulfilled")).toHaveLength(1)
        const created = (await rows({ tenant_id: t.A.tenant.id })).filter((r: any) => r.meta?.supersedes === rf.event_id)
        expect(created).toHaveLength(1)
        const fix = created[0]
        expect(fix.event_id).not.toBe(rf.event_id)
        expect(fix.event_id).toMatch(/^ref_ref_pc_3:refunded:corr[0-9a-f]{10}$/)
        expect(fix.payload).toEqual({ ...orig.payload, event_id: fix.event_id, date: fix.payload.date })
        expect(fix.payload.date).not.toBe("2026-10-15")
        expect(fix.meta).toMatchObject({ supersedes: rf.event_id, corrects_event_id: rf.event_id, correction: { kind: "accounting_date", from_date: "2026-10-15", by: "user_accountant" } })
        expect(fix.status).toBe("pending")
        // The original: same bytes, same status, only meta gained the pointer.
        const o2 = await byId(rf.event_id)
        expect(o2.status).toBe("failed_permanent")
        expect(md5(o2.payload)).toBe(sum)
        expect(o2.meta.superseded_by).toBe(fix.event_id)
        // Same correction again is idempotent, a different one is refused.
        expect((await supersedeBlockedEvent(c(), { ...base, newDate: fix.payload.date })).already).toBe(true)
        expect(await reasonOf(supersedeBlockedEvent(c(), { ...base, newDate: "2026-11-09" }))).toBe("already_superseded")
        // Reconciliation shows the link; retry_failed no longer requeues the original.
        const item = (await periodBlockedItems(c(), t.A.tenant.id)).items[0]
        expect(item).toMatchObject({ event_id: rf.event_id, superseded_by: fix.event_id, correction_required: false })
        expect((await retryFailedErpEvents(c(), t.A.tenant.id)).event_ids).not.toContain(rf.event_id)
        // Delivery: the correction posts once; the dependant that named the original is released through it; the original is never sent again.
        const gw2 = fake(ok)
        await drain(gw2.send, 4)
        expect(gw2.calls.filter((x) => x === fix.event_id)).toHaveLength(1)
        expect(gw2.calls).not.toContain(rf.event_id)
        expect(gw2.calls).toContain("pay_pc_3_dep:captured")
        expect((await erpSyncStatus(c(), t.A.tenant.id, ON) as any).outbox.dead_period_closed).toBe(0)
        // The original's id can never carry changed content.
        expect((await enq(t.A.tenant.id, "payment.refunded", { ...rf, date: "2026-11-02" }, "ref_pc_3")).status).toBe("refused")
        expect((await byId(rf.event_id)).payload).toEqual(orig.payload)
        // Nor can an applied row's id (the invoice).
        expect((await enq(t.A.tenant.id, "order.invoiced", { ...invoice("order_pc_3"), customer_name: "Other" }, "order_pc_3")).status).toBe("refused")
        void gw
      })


      /* ------------------------------------------------------------------ supersede: closed-period controls, caps, duplicates, audit */

      const sup = (rfId: string, over: any = {}) => ({ tenantId: t.A.tenant.id, originalEventId: rfId, newDate: "2026-11-02", reason: "Period reopened by the accountant", by: "user_accountant", env: ON, closedPeriods: erpPeriods([{ from: "2026-10-01", to: "2026-10-31" }]), ...over })
      const audits = async (tenantId: string) => (await (c().resolve(AGENT_GOVERNANCE_MODULE) as any).listAuditLogs({ tenant_id: tenantId, capability: "accounting.supersede_blocked" }, { take: 50 }))

      it("the capability is unavailable through the pipeline, for the owner too: dry run and execute are refused and the blocked event is untouched", async () => {
        const { rf } = await periodScenario(t.A.tenant.id, "order_off_1", "ref_off_1")
        const before = await byId(rf.event_id)
        const count = (await rows({ tenant_id: t.A.tenant.id })).length
        for (const channel of ["app", "admin"] as const)
          for (const dry_run of [true, false]) {
            const r = await invoke(c(), { type: "user", id: "user_owner", platformAdmin: false, memberships: { [t.A.tenant.id]: "owner" }, scopes: "*" } as any,
              { capability: "accounting.supersede_blocked", tenant: t.A.tenant.id, channel, input: { event_id: rf.event_id, new_date: "2026-11-02", reason: "Corrected by the accountant" }, dry_run, idempotency_key: `off-${channel}-${dry_run}` } as any)
            expect(r).toMatchObject({ ok: false, error: { code: "unavailable", details: { reason: "supersede_blocked_unavailable" } } })
          }
        expect((await rows({ tenant_id: t.A.tenant.id })).length).toBe(count)
        expect((await byId(rf.event_id)).meta).toEqual(before.meta)
      })

      it("closed-period controls: the date is never adjusted and never lands in a closed or filed period, at dry run and at execute", async () => {
        const { rf } = await periodScenario(t.A.tenant.id, "order_cp_1", "ref_cp_1")
        const sum = md5((await byId(rf.event_id)).payload)
        const code = async (over: any, dry = false) => reasonOf(supersedeBlockedEvent(c(), sup(rf.event_id, { ...over, dryRun: dry })))
        // The blocked date itself, another date in the same closed window, a date in Core's filed period, a date in an ERP-closed period Core does not know.
        for (const dry of [true, false]) {
          expect(await code({ newDate: "2026-10-15" }, dry)).toBe("superseding_date_in_closed_period")
          expect(await code({ newDate: "2026-10-31" }, dry)).toBe("superseding_date_in_closed_period")
          expect(await code({ newDate: "2026-09-10", closedPeriods: erpPeriods([{ from: "2026-09-01", to: "2026-09-30" }]) }, dry)).toBe("superseding_date_in_closed_period")
        }
        // ERP's list cannot be read: fail closed.
        expect(await code({ closedPeriods: erpPeriods(null) })).toBe("superseding_period_check_unavailable")
        expect((await byId(rf.event_id)).meta.superseded_by).toBeUndefined()
        // An open date is accepted exactly as given: the result and the stored event carry that date, never a shifted one.
        const dry = await supersedeBlockedEvent(c(), sup(rf.event_id, { dryRun: true, newDate: "2026-11-05" }))
        expect(dry.to_date).toBe("2026-11-05")
        // A period filed between the dry run and the execute is caught at execute.
        await enq(t.A.tenant.id, "vat.period_closed", { type: "vat.period_closed", event_id: "bnk_vat_cp1_nov:cleared", period_start: "2026-11-01", period_end: "2026-11-30", return_reference: "VAT-CP1-NOV" }, "vat_cp1_nov")
        expect(await code({ newDate: "2026-11-05" })).toBe("superseding_date_in_closed_period")
        expect((await byId(rf.event_id)).meta.superseded_by).toBeUndefined()
        const ok = await supersedeBlockedEvent(c(), sup(rf.event_id, { newDate: "2026-12-05" }))
        const fix = await byId(ok.new_event_id)
        expect(fix.payload.date).toBe("2026-12-05")
        expect(fix.status).toBe("pending")
        expect(md5((await byId(rf.event_id)).payload)).toBe(sum)
        // Nothing in the retry path moves a date either.
        await retryFailedErpEvents(c(), t.A.tenant.id)
        expect((await byId(rf.event_id)).payload.date).toBe("2026-10-15")
      })

      it("amount cap: the replacement cannot exceed what is still eligible on the order; the cap is re-read inside the lock (two corrections, a racing refund)", async () => {
        // Invoice 7.000; two blocked refunds of 5.000 each: only one replacement fits.
        await enqInvoice(t.A.tenant.id, "order_cap_1", 7)
        const r1 = refund("ref_cap_1a", "order_cap_1", new Date("2026-10-15T09:00:00Z")), r2 = refund("ref_cap_1b", "order_cap_1", new Date("2026-10-16T09:00:00Z"))
        await enq(t.A.tenant.id, "payment.refunded", r1, "ref_cap_1a", ["ord_order_cap_1:invoiced"])
        await enq(t.A.tenant.id, "payment.refunded", r2, "ref_cap_1b", ["ord_order_cap_1:invoiced"])
        await drain(fake((ev) => (ev.type === "payment.refunded" ? refuse("period_closed") : ok(ev))).send, 4)
        expect((await byId(r1.event_id)).status).toBe("failed_permanent")
        expect((await byId(r2.event_id)).status).toBe("failed_permanent")
        const race = await Promise.allSettled([supersedeBlockedEvent(c(), sup(r1.event_id)), supersedeBlockedEvent(c(), sup(r2.event_id))])
        expect(race.filter((x) => x.status === "fulfilled")).toHaveLength(1)
        const loser: any = race.find((x) => x.status === "rejected")
        expect(loser.reason?.details?.reason).toBe("superseding_amount_exceeds_remaining")
        expect(loser.reason?.details).toMatchObject({ amount: "5.000", remaining_eligible: "2.000" })
        expect((await rows({ tenant_id: t.A.tenant.id })).filter((r: any) => r.meta?.supersedes)).toHaveLength(1)

        // A correction racing a refund: the refund path holds the order credit lock (the key PR #409 takes), writes its credit, and only then does the correction read its caps.
        await enqInvoice(t.A.tenant.id, "order_cap_2", 7)
        const b1 = refund("ref_cap_2a", "order_cap_2", new Date("2026-10-15T09:00:00Z"))
        await enq(t.A.tenant.id, "payment.refunded", b1, "ref_cap_2a", ["ord_order_cap_2:invoiced"])
        await drain(fake((ev) => (ev.type === "payment.refunded" ? refuse("period_closed") : ok(ev))).send, 4)
        const preview = await supersedeBlockedEvent(c(), sup(b1.event_id, { dryRun: true }))
        expect(preview.remaining_eligible).toBe("7.000")
        let holding!: () => void
        const held = new Promise<void>((res) => (holding = res))
        const refundPath = withCreditLock(c(), t.A.tenant.id, "order_cap_2", async () => {
          holding()
          await new Promise((r) => setTimeout(r, 400))
          await enq(t.A.tenant.id, "payment.refunded", refund("ref_cap_2b", "order_cap_2"), "ref_cap_2b", ["ord_order_cap_2:invoiced"])
        })
        await held
        const correction = supersedeBlockedEvent(c(), sup(b1.event_id)).then(() => "ok", (e: any) => e?.details?.reason)
        await refundPath
        expect(await correction).toBe("superseding_amount_exceeds_remaining")
        expect((await byId(b1.event_id)).meta.superseded_by).toBeUndefined()
        // Without the other refund the same correction fits.
        await enqInvoice(t.A.tenant.id, "order_cap_3", 7)
        const b3 = refund("ref_cap_3a", "order_cap_3", new Date("2026-10-15T09:00:00Z"))
        await enq(t.A.tenant.id, "payment.refunded", b3, "ref_cap_3a", ["ord_order_cap_3:invoiced"])
        await drain(fake((ev) => (ev.type === "payment.refunded" ? refuse("period_closed") : ok(ev))).send, 4)
        expect((await supersedeBlockedEvent(c(), sup(b3.event_id))).amount).toBe("5.000")
      })

      it("amount cap: unknown basis or an unsupported type is refused, never guessed", async () => {
        // No invoice total on the invoice row.
        await enq(t.A.tenant.id, "order.invoiced", invoice("order_cap_4"), "order_cap_4")
        const r4 = refund("ref_cap_4a", "order_cap_4", new Date("2026-10-15T09:00:00Z"))
        await enq(t.A.tenant.id, "payment.refunded", r4, "ref_cap_4a", ["ord_order_cap_4:invoiced"])
        // A live (held) cancellation: its credit amount is not stored.
        await enqInvoice(t.A.tenant.id, "order_cap_5", 20)
        const r5 = refund("ref_cap_5a", "order_cap_5", new Date("2026-10-15T09:00:00Z"))
        await enq(t.A.tenant.id, "payment.refunded", r5, "ref_cap_5a", ["ord_order_cap_5:invoiced"])
        await enqueueErpEvent(c(), { tenantId: t.A.tenant.id, type: "order.cancelled", eventId: "ord_order_cap_5:cancelled", sourceId: "order_cap_5", event: cancel("order_cap_5"), actor: SYSTEM, dependsOn: ["ord_order_cap_5:invoiced"], hold: "erp_not_deployed" }, ON)
        await drain(fake((ev) => (ev.type === "payment.refunded" ? refuse("period_closed") : ok(ev))).send, 3)
        expect(await reasonOf(supersedeBlockedEvent(c(), sup(r4.event_id)))).toBe("superseding_amount_basis_unknown")
        expect(await reasonOf(supersedeBlockedEvent(c(), sup(r5.event_id)))).toBe("superseding_amount_basis_unknown")
        // order.cancelled is not a supersedable type.
        expect(await reasonOf(supersedeBlockedEvent(c(), sup("ord_order_cap_5:cancelled")))).toBe("supersede_type_not_supported")
      })

      it("duplicate prevention, tenant isolation and the audit relationship of a correction", async () => {
        const { rf } = await periodScenario(t.A.tenant.id, "order_au_1", "ref_au_1")
        const sum = md5((await byId(rf.event_id)).payload)
        // Another business cannot see, supersede or preview the event; nothing is written for it.
        expect(await reasonOf(supersedeBlockedEvent(c(), sup(rf.event_id, { tenantId: t.B.tenant.id })))).toBe("supersede_original_not_found")
        expect(await reasonOf(supersedeBlockedEvent(c(), sup(rf.event_id, { tenantId: t.B.tenant.id, dryRun: true })))).toBe("supersede_original_not_found")
        expect((await rows({ tenant_id: t.B.tenant.id })).filter((r: any) => r.meta?.supersedes)).toHaveLength(0)
        // The same correction twice gives one replacement, one deterministic id.
        const first = await supersedeBlockedEvent(c(), sup(rf.event_id))
        const again = await supersedeBlockedEvent(c(), sup(rf.event_id))
        expect(again).toMatchObject({ already: true, new_event_id: first.new_event_id })
        expect(first.new_event_id).toBe(correctionEventId(rf.event_id, "2026-11-02"))
        const reps = (await rows({ tenant_id: t.A.tenant.id })).filter((r: any) => r.meta?.supersedes === rf.event_id)
        expect(reps).toHaveLength(1)
        expect(reps[0].tenant_id).toBe(t.A.tenant.id)
        expect(await reasonOf(supersedeBlockedEvent(c(), sup(rf.event_id, { newDate: "2026-12-01" })))).toBe("already_superseded")
        // A replacement is not itself blocked, and an applied original cannot be superseded.
        expect(await reasonOf(supersedeBlockedEvent(c(), sup(first.new_event_id, { newDate: "2026-12-03" })))).toBe("not_period_blocked")
        expect(await reasonOf(supersedeBlockedEvent(c(), sup("ord_order_au_1:invoiced")))).toBe("supersede_type_not_supported")
        // Original untouched, pointer set once, replacement points back; the audit rows name each other and carry actor and reason only.
        const o = await byId(rf.event_id)
        expect(md5(o.payload)).toBe(sum)
        expect(o.meta.superseded_by).toBe(first.new_event_id)
        expect(reps[0].meta).toMatchObject({ supersedes: rf.event_id, corrects_event_id: rf.event_id, correction: { by: "user_accountant", reason: "Period reopened by the accountant" } })
        const log: any[] = await audits(t.A.tenant.id)
        const aOrig = log.find((l) => l.input_redacted?.role === "original" && l.input_redacted?.event_id === rf.event_id)
        const aRep = log.find((l) => l.input_redacted?.role === "replacement" && l.input_redacted?.event_id === first.new_event_id)
        expect(aOrig.input_redacted.superseded_by).toBe(first.new_event_id)
        expect(aRep.input_redacted.supersedes).toBe(rf.event_id)
        for (const a of [aOrig, aRep]) {
          expect(a).toMatchObject({ actor_id: "user_accountant", tenant_id: t.A.tenant.id, status: "success" })
          expect(a.input_redacted.reason).toBe("Period reopened by the accountant")
          expect(JSON.stringify(a)).not.toMatch(/secret|token|password|signature/i)
        }
        expect(log.filter((l) => l.input_redacted?.event_id === first.new_event_id)).toHaveLength(1)
        // An applied original is not blocked and cannot be superseded.
        const gw = fake(ok)
        await drain(gw.send, 3)
        expect(await reasonOf(supersedeBlockedEvent(c(), sup(first.new_event_id, { newDate: "2026-12-03" })))).toBe("not_period_blocked")
      })

      it("a fact Core itself skipped for a filed period cannot be superseded until Core can rebuild it", async () => {
        await enq(t.A.tenant.id, "vat.period_closed", { type: "vat.period_closed", event_id: "bnk_vat_sk:cleared", period_start: "2026-10-01", period_end: "2026-10-31", return_reference: "VAT-SK" }, "vat_sk")
        const r = await enq(t.A.tenant.id, "payment.refunded", refund("ref_pc_sk", "order_pc_sk", new Date("2026-10-15T09:00:00Z")), "ref_pc_sk")
        expect((r as any).row.status).toBe("skipped")
        const item = (await periodBlockedItems(c(), t.A.tenant.id)).items.find((i) => i.event_id === "ref_ref_pc_sk:refunded")!
        expect(item).toMatchObject({ origin: "core_filed_period", date: "2026-10-15", window: { period_start: "2026-10-01", period_end: "2026-10-31" }, correction_required: true })
        expect(await reasonOf(supersedeBlockedEvent(c(), { tenantId: t.A.tenant.id, originalEventId: "ref_ref_pc_sk:refunded", newDate: "2026-11-02", reason: "test reason", by: "user_x", env: ON }))).toBe("payload_not_stored")
      })
    })
  },
})
