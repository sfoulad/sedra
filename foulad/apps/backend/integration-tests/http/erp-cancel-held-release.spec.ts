import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createOrderWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { ERP_MODULE } from "../../src/modules/erp"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { creditHeld, emitOrderCancelled, emitOrderInvoiced, emitPaymentRefunded, priorCredits } from "../../src/lib/foulad/erp/emit"
import { deliverDue, type Sender } from "../../src/lib/foulad/erp/outbox"
import { erpContractViolation } from "../../src/lib/foulad/erp/events"
import { releaseHeldEvents } from "../../src/lib/foulad/erp/release-held"
import { CANCEL_AMOUNT_WIRE_CONFIRMED } from "../../src/lib/foulad/erp/cancel-correction"
import { decideApproval, invoke } from "../../src/lib/foulad/pipeline"

jest.setTimeout(240 * 1000)

const AMT = "erp_amount_cancel_unconfirmed"
const PAIR = `${AMT}:order.cancelled`
const ENV_KEYS = ["SEDRA_DISABLE_ERP_SYNC", "SEDRA_ERP_RELEASE_HELD_ALLOWLIST", "SEDRA_ERP_STANDALONE_REFUND"] as const

/**
 * The amount-aware cancellation (order.cancelled with credit_amount + tax_lines) is held `erp_amount_cancel_unconfirmed` with the exact event in
 * its payload while ERP has not confirmed those fields, and is released ONLY through accounting.release_held (release-held.ts): the
 * allowlist must name the pair AND the contract mirror must accept the fields. Real Postgres, real Medusa orders, the real emitters and the
 * real release logic. The only simulation is ERP readiness: CANCEL_AMOUNT_WIRE_CONFIRMED is mocked to true for the module graph that runs the
 * release (jest.isolateModules); nothing else is mocked, and no gateway is contacted. Synthetic tenants, orders and amounts.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("held amount-aware cancellation: explicit release (real PostgreSQL)", () => {
      const c = () => getContainer() as any
      const erp = () => c().resolve(ERP_MODULE) as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const t: Record<string, any> = {}
      const saved: Record<string, string | undefined> = {}
      let n = 0
      const ON = () => ({ ...process.env, SEDRA_DISABLE_ERP_SYNC: "", SEDRA_ERP_STANDALONE_REFUND: "1" }) as NodeJS.ProcessEnv
      const std = [{ code: "BH-VAT", description: "VAT", rate: 10 }]

      // SYNTHETIC: 2 x 5.000 net + 10% VAT = 11.000 invoice. A standalone refund of 4.000 leaves 7.000 for the cancellation to credit.
      const order = async (tenant: any) => {
        const { result } = await createOrderWorkflow(c()).run({ input: { region_id: tenant.region_id, sales_channel_id: tenant.sales_channel_id, currency_code: "bhd", status: "pending", items: [{ title: "Synthetic widget", quantity: 2, unit_price: 5, tax_lines: std }] } as any })
        return result as any
      }
      const captured = async (orderId: string, id: string, amount = 11) => {
        const paymentSvc: any = c().resolve(Modules.PAYMENT)
        const link: any = c().resolve(ContainerRegistrationKeys.LINK)
        const [pc] = await paymentSvc.createPaymentCollections([{ currency_code: "bhd", amount }])
        await link.create({ [Modules.ORDER]: { order_id: orderId }, [Modules.PAYMENT]: { payment_collection_id: pc.id } })
        const raw = JSON.stringify({ value: String(amount), precision: 20 })
        await pg().raw(`insert into payment_session (id, currency_code, amount, raw_amount, provider_id, data, context, status, payment_collection_id, created_at, updated_at) values (?, 'bhd', ?, ?::jsonb, 'pp_system_default', '{}', '{}', 'authorized', ?, now(), now())`, [`payses_${id}`, amount, raw, pc.id])
        await pg().raw(`insert into payment (id, amount, raw_amount, currency_code, provider_id, data, payment_collection_id, payment_session_id, captured_at, created_at, updated_at) values (?, ?, ?::jsonb, 'bhd', 'pp_system_default', '{}'::jsonb, ?, ?, now(), now(), now())`, [id, amount, raw, pc.id, `payses_${id}`])
        await pg().raw(`insert into capture (id, amount, raw_amount, payment_id, created_by, created_at, updated_at) values (?, ?, ?::jsonb, ?, 'user_x', now(), now())`, [`capt_${id}`, amount, raw, id])
      }
      const refund = (id: string, paymentId: string, amount: number) =>
        pg().raw(`insert into refund (id, amount, raw_amount, payment_id, created_by, status, created_at, updated_at) values (?, ?, ?::jsonb, ?, 'user_x', 'succeeded', now(), now())`, [id, amount, JSON.stringify({ value: String(amount), precision: 20 }), paymentId])

      /** Real order, real invoice, a standalone refund of 4.000 (pending: the standalone flag is on for these calls), then the real cancellation (held). */
      const scenario = async (tenant: any, tag: string) => {
        const o = await order(tenant)
        await emitOrderInvoiced(c(), o.id, null, ON())
        await captured(o.id, `pay_${tag}`)
        await refund(`refu_${tag}`, `pay_${tag}`, 4)
        await emitPaymentRefunded(c(), `pay_${tag}`, null, ON())
        const cancelled = (await emitOrderCancelled(c(), o.id, null, ON())) as any
        return { o, cancelled, id: `ord_${o.id}:cancelled` }
      }
      const ready = async (tenantId: string) => { await ensureErpBusiness(c(), tenantId, { booksStartAt: new Date(Date.now() - 10 * 864e5) }); await setErpProvisioningState(c(), tenantId, "ready") }
      const rowOf = async (eventId: string) => (await erp().listErpOutboxEvents({ event_id: eventId }, { take: 5 }))
      const state = async () => (await pg().raw("select event_id, tenant_id, status, last_error_reason, depends_on::text as depends_on, md5(payload::text) as payload_md5, payload::text as payload_text, meta::text as meta_text from foulad_erp_outbox order by event_id")).rows as any[]
      const one = async (eventId: string) => (await state()).find((r) => r.event_id === eventId)!

      let platform = { type: "user" as const, id: "user_it_platform_0", scopes: "*" as const, platformAdmin: true, memberships: {} as Record<string, "owner"> }
      const owner = (id = "user_it_owner") => ({ type: "user" as const, id, scopes: "*" as const, platformAdmin: false, memberships: { [t.A.tenant.id]: "owner" as const } })
      const call = async (input: any, dry = false, tenant: string = t.A.tenant.id): Promise<any> =>
        invoke(c(), platform, { capability: "accounting.release_held", tenant, input, dry_run: dry, idempotency_key: `it-cancel-release-${++n}-${Math.random()}` }, { channel: "rest" })

      /** The release module graph with ONLY the ERP-readiness constant simulated; the release logic, the contract mirror and the SQL are the real ones. */
      const releaseWithWireConfirmed = () => {
        let mod: any
        jest.isolateModules(() => {
          jest.doMock("../../src/lib/foulad/erp/cancel-correction", () => ({ ...jest.requireActual("../../src/lib/foulad/erp/cancel-correction"), CANCEL_AMOUNT_WIRE_CONFIRMED: true }))
          mod = require("../../src/lib/foulad/erp/release-held")
          mod.__mirror = require("../../src/lib/foulad/erp/events").erpContractViolation
        })
        jest.dontMock("../../src/lib/foulad/erp/cancel-correction")
        return mod as { releaseHeldEvents: typeof releaseHeldEvents; __mirror: typeof erpContractViolation }
      }
      const base = (o: any = {}) => ({ tenantId: t.A.tenant.id, reasons: [AMT], env: process.env, ...o })

      beforeEach(async () => {
        for (const k of ENV_KEYS) saved[k] = process.env[k]
        process.env.SEDRA_DISABLE_ERP_SYNC = ""
        delete process.env.SEDRA_ERP_RELEASE_HELD_ALLOWLIST
        const tenants: any = c().resolve(TENANT_MODULE)
        const mk = async (handle: string) => {
          const r = await provisionTenant(c(), { handle, name: handle })
          await tenants.updateTenants({ id: r.tenant.id, settings: { ...(r.tenant.settings ?? {}), test_business: true } })
          await ready(r.tenant.id)
          return r
        }
        t.A = await mk("erp-cancel-a")
        t.B = await mk("erp-cancel-b")
        platform = { ...platform, id: `user_it_platform_${++n}_${Math.random().toString(36).slice(2, 8)}` }
        await tenants.createPlatformAdmins([{ user_id: platform.id }])
      })
      afterEach(() => { for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k] } })

      it("the constant stays false; the real cancellation is stored `held` with the exact event in payload, same id, depends_on intact; replay is the same row", async () => {
        expect(CANCEL_AMOUNT_WIRE_CONFIRMED).toBe(false)
        const { o, cancelled, id } = await scenario(t.A, "a1")
        expect(cancelled.status).toBe("created")
        const [row] = await rowOf(id)
        expect(row).toMatchObject({ event_id: `ord_${o.id}:cancelled`, tenant_id: t.A.tenant.id, type: "order.cancelled", status: "held", last_error_reason: AMT, depends_on: [`ord_${o.id}:invoiced`] })
        expect(row.payload).toMatchObject({ type: "order.cancelled", event_id: id, order_id: o.id, credit_amount: "7.000" })
        expect(row.payload.tax_lines.map((l: any) => [l.taxable_amount, l.tax_amount])).toEqual([["6.364", "0.636"]])   // 11.000 invoice - 4.000 refunded (rounded half up, exact sum)
        expect(Object.keys(row.payload).sort()).toEqual(["credit_amount", "date", "event_id", "order_id", "tax_lines", "type"])
        // Never a skipped row and no side copy of the event in meta.
        expect(JSON.stringify(row.meta ?? {})).not.toMatch(/held_event/)
        // The real contract mirror still refuses the fields while the wire is unconfirmed: the row can be neither delivered nor released.
        expect(erpContractViolation(row.payload)).toMatch(/(credit_amount|tax_lines): unknown field/)
        // Re-running the emitter returns the same row: no duplicate, nothing rewritten.
        const before = await one(id)
        const again = (await emitOrderCancelled(c(), o.id, null, ON())) as any
        expect(again.status).toBe("exists")
        expect(again.row.id).toBe(row.id)
        expect(await rowOf(id)).toHaveLength(1)
        expect(await one(id)).toEqual(before)
      })

      it("delivery picks only pending: the held cancellation is never sent, while its pending siblings are", async () => {
        const { id } = await scenario(t.A, "a2")
        const sent: string[] = []
        const send: Sender = async (_c, _b, req) => { sent.push(String(req.event.event_id)); return { kind: "applied", document: "D-1", status: 200, duplicate: false } as any }
        // The refund waits REFUND_SETTLE_MS; the invoice is due now.
        await deliverDue(c(), { env: ON(), config: { url: "http://erp-gateway.invalid", keyId: "k", secret: "not-a-real-secret", timeoutMs: 2000 }, send })
        expect(sent.some((s) => s.endsWith(":invoiced"))).toBe(true)
        expect(sent).not.toContain(id)
        expect((await one(id)).status).toBe("held")
      })

      it("a held cancellation counts as prior credit: a later return that would credit the invoice twice is held back, and a plain refund is not standalone", async () => {
        const { o, id } = await scenario(t.A, "a3")
        const prior = await priorCredits(c(), t.A.tenant.id, o.id, "none")
        expect(prior.standalone.map((r: any) => r.event_id).sort()).toEqual([id, "ref_refu_a3:refunded"].sort())
        const query = c().resolve(ContainerRegistrationKeys.QUERY)
        const { data: [full] } = await query.graph({ entity: "order", fields: ["id", "items.id", "items.variant_id", "items.variant_sku"], filters: { id: o.id } })
        const sku = String(full.items[0].variant_sku || full.items[0].variant_id || full.items[0].id)
        // 4.000 refunded + 7.000 held cancellation = the whole 11.000 invoice: any further return would credit it a second time.
        expect(await creditHeld(c(), t.A.tenant.id, full, [{ sku, qty: 1 }], "ret_none:returned")).toBe(true)
        // Control: the same return without the held cancellation (the cancellation itself excluded) fits (4.000 + 5.500 <= 11.000).
        expect(await creditHeld(c(), t.A.tenant.id, full, [{ sku, qty: 1 }], id)).toBe(false)
        // A later refund of the payment is no longer standalone (a cancellation row of any status exists): the plain five fields, never invoice_ref + tax_lines.
        await refund("refu_a3b", "pay_a3", 1)
        await emitPaymentRefunded(c(), "pay_a3", null, ON())
        const [later] = await rowOf("ref_refu_a3b:refunded")
        expect(Object.keys(later.payload).sort()).toEqual(["amount", "date", "event_id", "order_id", "type"])
      })

      it("release is refused while the wire is unconfirmed: allowlist unset -> release_allowlist_empty; pair listed but the constant false -> refused with a clear reason; payload bytes unchanged", async () => {
        const { id } = await scenario(t.A, "a4")
        const before = await state()
        // 1. OFF by default: the allowlist is unset; the preview and the handler both refuse.
        expect(await call({ reasons: [AMT] }, true)).toMatchObject({ ok: false, error: { details: { reason: "release_allowlist_empty" } } })
        expect(await call({ reasons: [AMT] })).toMatchObject({ ok: false, error: { details: { reason: "release_allowlist_empty" } } })
        expect(await state()).toEqual(before)
        // 2. The pair is listed, ERP has not confirmed: nothing is releasable, and the reason says why.
        process.env.SEDRA_ERP_RELEASE_HELD_ALLOWLIST = PAIR
        const d: any = await call({ reasons: [AMT] }, true)
        expect(d.data.preview.event_ids).toEqual([])
        expect(d.data.preview.blocked).toEqual([{ event_id: id, reason: AMT, detail: "cancel_amount_wire_unconfirmed" }])
        // Binding the id explicitly changes nothing: the set that would be released is empty, so the call is refused as drift.
        await expect(releaseHeldEvents(c(), base({ eventIds: [id], digest: d.data.preview.digest }))).rejects.toMatchObject({ details: { reason: "release_set_changed" } })
        const p: any = await call({ reasons: [AMT], event_ids: [id], digest: d.data.preview.digest })
        const done: any = p.approval_id ? await decideApproval(c(), owner(), p.approval_id, "approve").catch((e: any) => e) : p
        expect(JSON.stringify(done)).toMatch(/release_set_changed|release_/)
        // Naming the reason alone (no type) allowlists nothing.
        process.env.SEDRA_ERP_RELEASE_HELD_ALLOWLIST = AMT
        expect(await call({ reasons: [AMT] }, true)).toMatchObject({ ok: false, error: { details: { reason: "release_allowlist_empty" } } })
        const after = await state()
        expect(after).toEqual(before)
        expect((await one(id)).status).toBe("held")
      })

      it("with ERP readiness simulated (constant only) and the pair allowlisted: preview + digest + execute releases it to pending once; payload md5, event id, depends_on intact; replay and a concurrent double release are no-ops; tenant B untouched; no duplicate row", async () => {
        const a = await scenario(t.A, "a5")
        const b = await scenario(t.B, "b5")
        process.env.SEDRA_ERP_RELEASE_HELD_ALLOWLIST = PAIR
        const before = await state()
        const cancelBefore = await one(a.id)
        const bBefore = await one(b.id)
        const real = releaseWithWireConfirmed()
        // The simulated mirror accepts what the real one refused above; everything else is the shipped code.
        expect(real.__mirror(cancelBefore && JSON.parse(cancelBefore.payload_text))).toBeNull()
        expect(erpContractViolation(JSON.parse(cancelBefore.payload_text))).toMatch(/unknown field/)   // the unmocked graph (what production runs today) still refuses

        const preview = await real.releaseHeldEvents(c(), base({ dryRun: true }))
        expect(preview.event_ids).toEqual([a.id])                                          // tenant A only; B's identical row is another tenant's
        expect(await state()).toEqual(before)                                              // a dry run writes nothing

        // Two simultaneous executions bound to the same previewed ids: exactly one releases.
        const input = base({ eventIds: preview.event_ids, digest: preview.digest, by: platform.id })
        const res = await Promise.allSettled([real.releaseHeldEvents(c(), input), real.releaseHeldEvents(c(), input)])
        expect(res.filter((x) => x.status === "fulfilled")).toHaveLength(1)
        const lost: any = res.find((x) => x.status === "rejected")
        expect(lost.reason.details.reason).toBe("release_set_changed")

        const after = await state()
        const released = await one(a.id)
        expect(released).toMatchObject({ status: "pending", last_error_reason: null, payload_md5: cancelBefore.payload_md5, payload_text: cancelBefore.payload_text, event_id: a.id, depends_on: cancelBefore.depends_on })
        expect(JSON.parse(released.meta_text).released).toMatchObject({ from: AMT, from_status: "held", by: platform.id, digest: preview.digest })
        expect(after).toHaveLength(before.length)                                          // no row created
        expect(await rowOf(a.id)).toHaveLength(1)
        expect(await one(b.id)).toEqual(bBefore)                                           // tenant B still held, byte for byte
        for (const row of after) if (row.event_id !== a.id) expect(row).toEqual(before.find((x) => x.event_id === row.event_id))

        // Replay: the same approved ids and digest release nothing more and change nothing.
        await expect(real.releaseHeldEvents(c(), input)).rejects.toMatchObject({ details: { reason: "release_set_changed" } })
        expect(await state()).toEqual(after)
        // Re-running the emitter is a no-op too (the row is pending now; the older auto-release path never touches this reason).
        expect(((await emitOrderCancelled(c(), a.o.id, null, ON())) as any).status).toBe("exists")
        expect(await state()).toEqual(after)
        // Tenant B's own approved release still works for B only (its row was never part of A's).
        const bp = await real.releaseHeldEvents(c(), base({ tenantId: t.B.tenant.id, dryRun: true }))
        expect(bp.event_ids).toEqual([b.id])
      })

      it("#409 lock: a cancellation with correction and a concurrent standalone refund of one order never credit the invoice twice; the held payload is byte-identical afterwards (repeated)", async () => {
        for (let i = 0; i < 6; i++) {
          const o = await order(t.A)
          await emitOrderInvoiced(c(), o.id, null, ON())
          await captured(o.id, `pay_cc${i}`)
          await refund(`refu_cc${i}`, `pay_cc${i}`, 6)
          const [cancelled, refunded] = await Promise.all([emitOrderCancelled(c(), o.id, null, ON()), emitPaymentRefunded(c(), `pay_cc${i}`, null, ON())]) as any[]
          const rows = (await state()).filter((r) => r.payload_text.includes(o.id) && !["failed_permanent", "skipped"].includes(r.status)).map((r) => ({ ...r, p: JSON.parse(r.payload_text) }))
          const cancel = rows.find((r) => r.p.type === "order.cancelled")
          const standalone = rows.find((r) => r.p.type === "payment.refunded" && r.p.invoice_ref !== undefined)
          expect(cancel).toBeDefined()
          if (standalone) {
            // The refund was decided first: the cancellation must credit only the remainder (11.000 - 6.000), held as the amount-aware cancellation.
            expect(cancel.p.credit_amount).toBe("5.000")
            expect(cancel.status).toBe("held")
          } else {
            // The cancellation was decided first (full credit): the refund is not standalone any more (no invoice_ref), it pays the credit note.
            expect(cancel.p.credit_amount).toBeUndefined()
          }
          void cancelled; void refunded
          const before = await one(cancel.event_id)
          await emitOrderCancelled(c(), o.id, null, ON())      // replay: same row, payload untouched
          expect(await one(cancel.event_id)).toEqual(before)
        }
      })

      it("the release stays approval-gated: the real capability needs a person's approval, and its preview/handler refuse while the wire is unconfirmed", async () => {
        const { id } = await scenario(t.A, "a6")
        process.env.SEDRA_ERP_RELEASE_HELD_ALLOWLIST = PAIR
        const p: any = await call({ reasons: [AMT], event_ids: [id], digest: "a".repeat(64) })
        expect(p.status === "pending_approval" || p.ok === false).toBe(true)
        expect((await one(id)).status).toBe("held")
      })
    })
  },
})
