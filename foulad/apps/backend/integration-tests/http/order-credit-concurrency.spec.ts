import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createOrderWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { OFFLINE_PROVIDER_ID, recordRefund } from "../../src/lib/foulad/offline-payments"
import { confirmExternalRefund, recordExternalRefund } from "../../src/lib/foulad/external-refunds"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { emitOrderCancelled, emitOrderInvoiced, emitPaymentRefunded } from "../../src/lib/foulad/erp/emit"
import { releaseHeldEvents } from "../../src/lib/foulad/erp/release-held"
import { HELD_NOT_DEPLOYED } from "../../src/lib/foulad/erp/external-refund-event"
import { ERP_MODULE } from "../../src/modules/erp"

jest.setTimeout(480 * 1000)

/**
 * The per-order credit lock (order-credit-lock.ts) on real PostgreSQL, on SYNTHETIC businesses and orders only (no provider is contacted,
 * nothing is delivered). Every wave fires 2 to 6 credits of ONE order at once (distinct idempotency keys) and checks, from the stored rows,
 * that the credits never exceed the invoice: the sum of the credit notes the ERP would issue (standalone refunds that carry invoice_ref, plus
 * a cancellation) is at most the invoice total, exactly the allowed credits were stored and the others refused with the stable reason, and
 * the stored events are never rewritten (md5 of every payload before and after a replay and a release).
 *
 * This spec does not import the lock: it must run, and fail, against the code without it.
 */
const ON = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "", SEDRA_ERP_STANDALONE_REFUND: "1" } as NodeJS.ProcessEnv
const OFF = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "", SEDRA_ERP_STANDALONE_REFUND: "" } as NodeJS.ProcessEnv
const RUNS = Number(process.env.SEDRA_CREDIT_RUNS ?? 4)
const dec = (v: unknown) => Math.round(Number(v) * 1000)

medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("order credit concurrency (real PostgreSQL)", () => {
      const c = () => getContainer() as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const erp = () => c().resolve(ERP_MODULE) as any
      const t: Record<string, any> = {}
      let n = 0

      // A refund_in_progress (lock wait ended) changed nothing and is retryable: retried, never counted as a credit outcome.
      const settle = async <T>(fn: () => Promise<T>): Promise<T> => {
        for (let i = 0; ; i++) {
          try { return await fn() } catch (e: any) { if (e?.details?.reason === "refund_in_progress" && i < 8) continue; throw e }
        }
      }

      // An order whose invoice is 11.000 BHD (10.000 net + 10% VAT), with synthetic payments of the given providers and amounts.
      const order = async (tenant: any, vat = true) => {
        const { result } = await createOrderWorkflow(c()).run({ input: { region_id: tenant.region_id, sales_channel_id: tenant.sales_channel_id, currency_code: "bhd", status: "pending", items: [{ title: "Widget", quantity: 1, unit_price: 10, tax_lines: vat ? [{ code: "VAT", rate: 10, description: "VAT 10%" }] : [] }] } as any })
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
        await pg().raw(`insert into capture (id, amount, raw_amount, payment_id, created_by, created_at, updated_at) values (?, ?, ?::jsonb, ?, 'user_x', now(), now())`, [`capt_${id}`, amount, raw, id])
      }
      const refundRow = (id: string, paymentId: string, amount: number) =>
        pg().raw(`insert into refund (id, amount, raw_amount, payment_id, created_by, status, created_at, updated_at) values (?, ?, ?::jsonb, ?, 'user_x', 'succeeded', now(), now())`, [id, amount, JSON.stringify({ value: String(amount), precision: 20 }), paymentId])
      const refundedOn = async (paymentId: string) => dec((await pg().raw(`select coalesce(sum(amount), 0)::text as s from refund where payment_id = ? and deleted_at is null`, [paymentId])).rows[0].s)

      const owner = (tenant: any) => ({ type: "user" as const, id: `user_cc_${tenant.tenant.id}`, scopes: "*" as const, platformAdmin: false, memberships: { [tenant.tenant.id]: "owner" as const } })
      const ctx = (tenant: any): any => ({ container: c(), actor: owner(tenant), tenantId: tenant.tenant.id, channel: "app", requestId: `req_cc${++n}`, idempotencyKey: `idem-cc-${n}`, approvedExecution: null })

      /** Every outbox row of the order of this tenant (a dead letter keeps only its source id, here the refund id), with the md5 of its stored payload. */
      const rows = async (tenant: any, orderId: string, refundIds: string[] = []) =>
        (await pg().raw(`select event_id, type, status, last_error_reason, payload, md5(payload::text) as md5 from foulad_erp_outbox where tenant_id = ? and (payload->>'order_id' = ? or source_id = any(?)) and deleted_at is null order by event_id`, [tenant.tenant.id, orderId, refundIds])).rows as any[]
      const live = (r: any) => !["failed_permanent", "skipped"].includes(r.status)
      /** What the ERP would credit against the invoice: standalone refund credit notes, plus a full cancellation credit note. */
      const credited = (rs: any[], invoice: number) =>
        rs.filter((r) => r.type === "payment.refunded" && live(r) && r.payload?.invoice_ref).reduce((s, r) => s + dec(r.payload.amount), 0)
        + rs.filter((r) => r.type === "order.cancelled" && live(r)).reduce((s, r) => s + (r.payload?.credit_amount !== undefined ? dec(r.payload.credit_amount) : invoice), 0)   // #389: an amount-aware cancellation credits only its credit_amount
      /** Every outbox row of the tenant (any order), so a replay that adds or rewrites a row anywhere is seen. */
      const snapshot = async (tenant: any) => (await pg().raw(`select event_id, status, last_error_reason, md5(coalesce(payload::text, '')) as md5, updated_at from foulad_erp_outbox where tenant_id = ? order by event_id, id`, [tenant.tenant.id])).rows
      const md5s = (rs: any[]) => Object.fromEntries(rs.map((r) => [r.event_id, r.md5]))

      const INVOICE = 11000
      const setup = async (tenant: any, tag: string, invoiced = true) => {
        const o = await order(tenant)
        await pay(o.id, `pay_${tag}_1`, OFFLINE_PROVIDER_ID, 11)
        await pay(o.id, `pay_${tag}_2`, OFFLINE_PROVIDER_ID, 11)
        // #408: the refund basis is the invoice as recorded in the outbox (refund-basis.ts): a refund waits until that row exists. Setup only.
        if (invoiced) await emitOrderInvoiced(c(), o.id, null, ON)
        return o as { id: string }
      }

      beforeAll(async () => {
        for (const h of ["a", "b"]) {
          t[h] = await provisionTenant(c(), { handle: `order-credit-${h}`, name: `order-credit-${h}` })
          await ensureErpBusiness(c(), t[h].tenant.id, { booksStartAt: new Date(Date.now() - 864e5) })
          await setErpProvisioningState(c(), t[h].tenant.id, "ready")
        }
      })

      it("the invoice basis of the synthetic order is 11.000 BHD with VAT data (the cap is live)", async () => {
        const o = await setup(t.a, "basis")
        await refundRow("refu_basis_1", "pay_basis_1", 6.6)
        void o
        const r1 = await emitPaymentRefunded(c(), "pay_basis_1", null, ON)
        expect(r1.map((x: any) => x.status)).toEqual(["created"])
      })

      it(`wave 1, ${RUNS} fresh orders: offline refunds and an external record of one order at once never pass what each payment captured`, async () => {
        for (let k = 0; k < RUNS; k++) {
          const o = await setup(t.a, `w1_${k}`, false)   // no recorded invoice yet: the invoice-level money cap of #408 has nothing to compare with (the original wave)
          await pay(o.id, `pay_w1_${k}_b`, "pp_benefit_sedra", 11, { gateway: "benefit", amount: 11, tenant_id: t.a.tenant.id, reference: `sess_w1_${k}` })
          const off = (amount: number) => settle(() => recordRefund(ctx(t.a), { target: { type: "order", id: o.id }, amount, method: "cash_in_store", note: "cash returned", idempotency_key: `cc-off-${k}-${amount}-${++n}` }))
          const ext = (ref: string, amount: number) => settle(() => recordExternalRefund(ctx(t.a), { order_id: o.id, provider: "benefit", provider_refund_reference: ref, amount, currency_code: "bhd", confirmation_note: "seen in the provider portal" }))
          // 6.600 twice on payments of 11.000: the offline ones fit one payment each only through the per-payment check; 6.600 + 6.600 on ONE payment never both pass.
          const res = await Promise.allSettled([off(6.6), off(6.6), off(6.6), ext(`BNF-W1-${k}-A`, 6.6), ext(`BNF-W1-${k}-B`, 6.6)])
          const ok = res.filter((x) => x.status === "fulfilled").length
          const refused = res.filter((x): x is PromiseRejectedResult => x.status === "rejected")
          for (const r of refused) expect(["exceeds_refundable", "refund_exceeds_remaining"]).toContain(r.reason?.details?.reason)
          // Offline: each request names a payment before the lock; two payments of 11.000 each fit one 6.600, so 1 or 2 succeed (never 3). External: one pending reservation fits 11.000, not two.
          const offOk = res.slice(0, 3).filter((x) => x.status === "fulfilled").length
          const extOk = res.slice(3).filter((x) => x.status === "fulfilled").length
          expect(offOk).toBeGreaterThanOrEqual(1)
          expect(offOk).toBeLessThanOrEqual(2)
          expect(extOk).toBe(1)
          expect(ok).toBe(offOk + 1)
          expect((await refundedOn(`pay_w1_${k}_1`)) + (await refundedOn(`pay_w1_${k}_2`))).toBe(offOk * 6600)
          expect(await refundedOn(`pay_w1_${k}_1`)).toBeLessThanOrEqual(11000)
          expect(await refundedOn(`pay_w1_${k}_2`)).toBeLessThanOrEqual(11000)
        }
      })

      it(`wave 1 with the invoice recorded (#408), ${RUNS} fresh orders: offline refunds and an external record of one order at once never pass what each payment captured`, async () => {
        for (let k = 0; k < RUNS; k++) {
          const o = await setup(t.a, `w1i_${k}`)
          await pay(o.id, `pay_w1i_${k}_b`, "pp_benefit_sedra", 11, { gateway: "benefit", amount: 11, tenant_id: t.a.tenant.id, reference: `sess_w1i_${k}` })
          const off = (amount: number) => settle(() => recordRefund(ctx(t.a), { target: { type: "order", id: o.id }, amount, method: "cash_in_store", note: "cash returned", idempotency_key: `cc-off-${k}-${amount}-${++n}` }))
          const ext = (ref: string, amount: number) => settle(() => recordExternalRefund(ctx(t.a), { order_id: o.id, provider: "benefit", provider_refund_reference: ref, amount, currency_code: "bhd", confirmation_note: "seen in the provider portal" }))
          // 6.600 twice on payments of 11.000: the offline ones fit one payment each only through the per-payment check; 6.600 + 6.600 on ONE payment never both pass.
          const res = await Promise.allSettled([off(6.6), off(6.6), off(6.6), ext(`BNF-W1I-${k}-A`, 6.6), ext(`BNF-W1I-${k}-B`, 6.6)])
          const ok = res.filter((x) => x.status === "fulfilled").length
          const refused = res.filter((x): x is PromiseRejectedResult => x.status === "rejected")
          for (const r of refused) expect(["exceeds_refundable", "refund_exceeds_remaining", "refund_exceeds_invoice"]).toContain(r.reason?.details?.reason)
          // Offline: each request names a payment before the lock; two payments of 11.000 each fit one 6.600, so 1 or 2 succeed (never 3). External: one pending reservation fits 11.000, not two.
          const offOk = res.slice(0, 3).filter((x) => x.status === "fulfilled").length
          const extOk = res.slice(3).filter((x) => x.status === "fulfilled").length
          // The invoice (11.000) caps the refunds of the order across payments (assertRefundWithinInvoice): 6.600 + 6.600 never both pass, so exactly one offline refund is made.
          expect(offOk).toBe(1)
          expect(extOk).toBeLessThanOrEqual(1)
          expect(ok).toBe(offOk + extOk)
          expect((await refundedOn(`pay_w1i_${k}_1`)) + (await refundedOn(`pay_w1i_${k}_2`))).toBe(offOk * 6600)
          expect(await refundedOn(`pay_w1i_${k}_1`)).toBeLessThanOrEqual(11000)
          expect(await refundedOn(`pay_w1i_${k}_2`)).toBeLessThanOrEqual(11000)
        }
      })

      it(`wave 2, ${RUNS} fresh orders: refunds of two payments and a cancellation emitted at once credit the invoice at most once`, async () => {
        for (let k = 0; k < RUNS; k++) {
          const o = await setup(t.a, `w2_${k}`)
          await refundRow(`refu_w2_${k}_1`, `pay_w2_${k}_1`, 6.6)
          await refundRow(`refu_w2_${k}_2`, `pay_w2_${k}_2`, 6.6)
          const res = await Promise.allSettled([
            settle(() => emitPaymentRefunded(c(), `pay_w2_${k}_1`, null, ON)),
            settle(() => emitPaymentRefunded(c(), `pay_w2_${k}_2`, null, ON)),
            settle(() => emitOrderCancelled(c(), o.id, null, ON)),
            settle(() => emitPaymentRefunded(c(), `pay_w2_${k}_1`, null, ON)),
            settle(() => emitOrderCancelled(c(), o.id, null, ON)),
          ])
          for (const r of res) expect(r.status).toBe("fulfilled")
          const ids2 = [`refu_w2_${k}_1`, `refu_w2_${k}_2`]
          const stored = await rows(t.a, o.id, ids2)
          expect(credited(stored, INVOICE)).toBeLessThanOrEqual(INVOICE)
          // Exactly one credit of 6.600 won: a standalone refund or a full cancellation. The one exception to "a cancellation means no standalone
          // refund" is #389's amount-aware cancellation, which credits only the remainder: it is held, and exactly 11.000 minus the refund.
          const standalone = stored.filter((r) => r.type === "payment.refunded" && live(r) && r.payload?.invoice_ref)
          const cancel = stored.filter((r) => r.type === "order.cancelled" && live(r) && r.payload?.credit_amount === undefined)
          expect(standalone.length + cancel.length).toBeGreaterThanOrEqual(1)
          if (cancel.length) expect(standalone).toHaveLength(0)
          else expect(standalone).toHaveLength(1)
          for (const r of stored.filter((x) => x.type === "order.cancelled" && live(x) && x.payload?.credit_amount !== undefined)) {
            expect(r).toMatchObject({ status: "held", payload: { credit_amount: "4.400" } })
            expect(credited(stored, INVOICE)).toBe(INVOICE)
          }
          // A refund beyond what the invoice can still take is refused, plain or standalone: one of the two 6.600 refunds, as a stable dead letter.
          const refunds = stored.filter((x) => x.type === "payment.refunded")
          expect(refunds.filter(live)).toHaveLength(1)
          expect(refunds.filter((x) => !live(x))).toHaveLength(1)
          for (const r of refunds.filter((x) => !live(x))) expect(String(r.last_error_reason)).toMatch(/invalid_amount/)
          // Replaying every emit adds no row and rewrites none.
          const before = md5s(stored), state = await snapshot(t.a)
          await Promise.all([emitPaymentRefunded(c(), `pay_w2_${k}_1`, null, ON), emitPaymentRefunded(c(), `pay_w2_${k}_2`, null, ON), emitOrderCancelled(c(), o.id, null, ON)])
          expect(md5s(await rows(t.a, o.id, ids2))).toEqual(before)
          expect(await snapshot(t.a)).toEqual(state)
        }
      })

      it(`wave 3, ${RUNS} fresh orders: a held refund released while new credits arrive never lets the credits pass the invoice, and its stored event is unchanged`, async () => {
        const allow = { ...ON, SEDRA_ERP_RELEASE_HELD_ALLOWLIST: `${HELD_NOT_DEPLOYED}:payment.refunded` } as NodeJS.ProcessEnv
        for (let k = 0; k < RUNS; k++) {
          const o = await setup(t.a, `w3_${k}`)
          await emitOrderInvoiced(c(), o.id, null, ON)   // the release revalidates against the order's live invoice row (#394): without it the held refund would be blocked (invoice_missing)
          await refundRow(`refu_w3_${k}_1`, `pay_w3_${k}_1`, 6.6)
          await refundRow(`refu_w3_${k}_2`, `pay_w3_${k}_2`, 6.6)
          expect((await emitPaymentRefunded(c(), `pay_w3_${k}_1`, null, OFF)).map((x: any) => x.status)).toEqual(["created"])
          const ids3 = [`refu_w3_${k}_1`, `refu_w3_${k}_2`]
          const held = (await rows(t.a, o.id, ids3)).find((r) => r.event_id === `ref_refu_w3_${k}_1:refunded`)
          expect(held).toMatchObject({ status: "held", last_error_reason: HELD_NOT_DEPLOYED })
          const input = { tenantId: t.a.tenant.id, reasons: [HELD_NOT_DEPLOYED], env: allow }
          const preview = await releaseHeldEvents(c(), { ...input, dryRun: true })
          expect(preview.event_ids).toEqual([`ref_refu_w3_${k}_1:refunded`])
          const res = await Promise.allSettled([
            settle(() => releaseHeldEvents(c(), { ...input, eventIds: preview.event_ids, digest: preview.digest })),
            settle(() => emitPaymentRefunded(c(), `pay_w3_${k}_2`, null, ON)),
            settle(() => emitOrderCancelled(c(), o.id, null, ON)),
            settle(() => releaseHeldEvents(c(), { ...input, eventIds: preview.event_ids, digest: preview.digest })),
          ])
          // Of the two identical approved releases exactly one runs; the loser is refused with the stable reason.
          const rel = [res[0], res[3]]
          expect(rel.filter((x) => x.status === "fulfilled")).toHaveLength(1)
          for (const x of rel.filter((y): y is PromiseRejectedResult => y.status === "rejected")) expect(x.reason?.details?.reason).toBe("release_set_changed")
          expect(res[1].status).toBe("fulfilled")
          expect(res[2].status).toBe("fulfilled")
          const stored = await rows(t.a, o.id, ids3)
          expect(credited(stored, INVOICE)).toBeLessThanOrEqual(INVOICE)
          const after = stored.find((r) => r.event_id === held.event_id)
          expect(after.status).toBe("pending")
          expect(after.md5).toBe(held.md5)                 // the stored event is never rewritten by the release
          expect(after.payload).toEqual(held.payload)
          expect(stored.filter((r) => r.type === "order.cancelled" && live(r) && r.payload?.credit_amount === undefined)).toHaveLength(0) // the released refund already credits 6.600: a full cancellation would pass the invoice
          for (const r of stored.filter((x) => x.type === "order.cancelled" && live(x))) expect(r).toMatchObject({ status: "held", payload: { credit_amount: "4.400" } })   // #389: the remainder only, never sent
          expect(stored.find((r) => r.event_id === `ref_refu_w3_${k}_2:refunded`)).toMatchObject({ status: "failed_permanent" })
          // #408 (kept with #442): the sum of ALL live credits never passes the invoice, plain refunds included, and a plain refund is never more than the amount-aware credit note it pays.
          const plainTotal = stored.filter((r) => r.type === "payment.refunded" && live(r) && !r.payload?.invoice_ref && r.payload?.amount !== undefined).reduce((sum, r) => sum + dec(r.payload.amount), 0)
          const amountCredit = stored.filter((r) => r.type === "order.cancelled" && live(r) && r.payload?.credit_amount !== undefined).reduce((sum, r) => sum + dec(r.payload.credit_amount), 0)
          if (amountCredit > 0) expect(plainTotal).toBeLessThanOrEqual(amountCredit)
          expect(credited(stored, INVOICE) + plainTotal).toBeLessThanOrEqual(INVOICE)
          const before = md5s(stored), state = await snapshot(t.a)
          await Promise.all([emitPaymentRefunded(c(), `pay_w3_${k}_1`, null, ON), emitPaymentRefunded(c(), `pay_w3_${k}_2`, null, ON), emitOrderCancelled(c(), o.id, null, ON)])
          expect(md5s(await rows(t.a, o.id, ids3))).toEqual(before)
          expect(await snapshot(t.a)).toEqual(state)
        }
      })

      // The 6.600 / 4.400 scenario in every ordering, one emit after the other: cumulative credit, money refunded, VAT and the ledger-bound
      // refunds are each checked on their own. (Two full captures on one 11.000 order is a double payment: the money refunds are legitimate
      // against the captures, the second one is not against the invoice.)
      const release = async () => {
        const input = { tenantId: t.a.tenant.id, reasons: [HELD_NOT_DEPLOYED], env: { ...ON, SEDRA_ERP_RELEASE_HELD_ALLOWLIST: `${HELD_NOT_DEPLOYED}:payment.refunded` } as NodeJS.ProcessEnv }
        const p = await releaseHeldEvents(c(), { ...input, dryRun: true })
        await releaseHeldEvents(c(), { ...input, eventIds: p.event_ids, digest: p.digest })
      }
      for (const [name, steps] of [
        ["refund, refund, cancel", "R1 R2 C"], ["second refund first", "R2 R1 C"], ["refund, cancel, refund", "R1 C R2"], ["cancel first", "C R1 R2"],
        ["held refund, cancel, refund, release", "H1 C R2 REL"], ["held refund, refund, cancel, release", "H1 R2 C REL"], ["held refund released first", "H1 REL R2 C"],
      ] as const) {
        it(`ordering (${name}): the refund beyond the invoice is refused, credit and VAT stay within it, a replay changes nothing`, async () => {
          const tag = `ord_${steps.replace(/ /g, "")}`
          const o = await setup(t.a, tag)
          await emitOrderInvoiced(c(), o.id, null, ON)
          await refundRow(`refu_${tag}_1`, `pay_${tag}_1`, 6.6)
          await refundRow(`refu_${tag}_2`, `pay_${tag}_2`, 6.6)
          const run = (s: string) => s === "C" ? emitOrderCancelled(c(), o.id, null, ON) : emitPaymentRefunded(c(), `pay_${tag}_${s.slice(-1)}`, null, s === "H1" ? OFF : ON)
          for (const s of steps.split(" ")) s === "REL" ? await release() : await run(s)
          const ids = [`refu_${tag}_1`, `refu_${tag}_2`]
          const stored = await rows(t.a, o.id, ids)
          const refunds = stored.filter((r) => r.type === "payment.refunded")
          const cancel = stored.filter((r) => r.type === "order.cancelled")
          expect(refunds.filter(live)).toHaveLength(1)
          expect(refunds.filter((r) => !live(r)).map((r) => [r.status, String(r.last_error_reason).includes("invalid_amount")])).toEqual([["failed_permanent", true]])
          expect(cancel).toHaveLength(1)                                   // the cancellation is always recorded
          expect(credited(stored, INVOICE)).toBe(INVOICE)                  // cumulative credit
          expect([await refundedOn(`pay_${tag}_1`), await refundedOn(`pay_${tag}_2`)]).toEqual([6600, 6600])   // money returned, per payment, within its own capture
          const tax = stored.filter(live).flatMap((r) => r.payload?.tax_lines ?? []).reduce((s: number, l: any) => s + dec(l.tax_amount), 0)
          if (steps.startsWith("C")) expect(tax).toBe(0)                   // a full credit note mirrors the invoice (no figures on the wire)
          else { expect(tax).toBe(1000); expect(cancel[0]).toMatchObject({ status: "held", payload: { credit_amount: "4.400" } }) }   // 0.600 + 0.400 = the invoice's VAT
          const before = md5s(stored), state = await snapshot(t.a)
          for (const s of ["R1", "R2", "C", "R2", "R1"]) await run(s)
          expect(md5s(await rows(t.a, o.id, ids))).toEqual(before)
          expect(await snapshot(t.a)).toEqual(state)
        })
      }

      it("plain refunds up to the invoice are all accepted after a cancellation (the cap refuses only what passes it)", async () => {
        const o = await order(t.a)
        await pay(o.id, "pay_split_1", OFFLINE_PROVIDER_ID, 6.6)
        await pay(o.id, "pay_split_2", OFFLINE_PROVIDER_ID, 4.4)
        await emitOrderInvoiced(c(), o.id, null, ON)
        await emitOrderCancelled(c(), o.id, null, ON)
        await refundRow("refu_split_1", "pay_split_1", 6.6)
        await refundRow("refu_split_2", "pay_split_2", 4.4)
        for (const p of ["pay_split_1", "pay_split_2"]) expect((await emitPaymentRefunded(c(), p, null, ON)).map((x: any) => x.row.status)).toEqual(["pending"])
      })

      it("a standalone refund, an amount-aware cancellation and a plain refund of its credit note: the one that fits is accepted, one fil more is refused as a dead letter (#408 on #442)", async () => {
        const o = await setup(t.a, "mix")
        await refundRow("refu_mix_1", "pay_mix_1", 6.6)
        await refundRow("refu_mix_2", "pay_mix_2", 4.4)
        await refundRow("refu_mix_3", "pay_mix_2", 0.001)
        expect((await emitPaymentRefunded(c(), "pay_mix_1", null, ON)).map((x: any) => x.status)).toEqual(["created"])
        expect((await emitOrderCancelled(c(), o.id, null, ON)).status).toBe("created")
        await emitPaymentRefunded(c(), "pay_mix_2", null, ON)
        const stored = await rows(t.a, o.id, ["refu_mix_1", "refu_mix_2", "refu_mix_3"])
        const by = (id: string) => stored.find((r) => r.event_id === `ref_${id}:refunded`)
        expect(by("refu_mix_1")).toMatchObject({ status: "pending" })
        expect(by("refu_mix_2")).toMatchObject({ status: "pending" })
        expect(by("refu_mix_2").payload.invoice_ref).toBeUndefined()
        expect(by("refu_mix_3")).toMatchObject({ status: "failed_permanent" })
        expect(String(by("refu_mix_3").last_error_reason)).toMatch(/invalid_amount/)
        const before = md5s(stored), state = await snapshot(t.a)
        await emitPaymentRefunded(c(), "pay_mix_2", null, ON)
        expect(md5s(await rows(t.a, o.id, ["refu_mix_1", "refu_mix_2", "refu_mix_3"]))).toEqual(before)
        expect(await snapshot(t.a)).toEqual(state)
      })

      it("an order without VAT is capped at its invoice total as well", async () => {
        const o = await order(t.a, false)
        await pay(o.id, "pay_novat_1", OFFLINE_PROVIDER_ID, 10)
        await pay(o.id, "pay_novat_2", OFFLINE_PROVIDER_ID, 10)
        await emitOrderInvoiced(c(), o.id, null, ON)
        await refundRow("refu_novat_1", "pay_novat_1", 6)
        await refundRow("refu_novat_2", "pay_novat_2", 6)
        for (const p of ["pay_novat_1", "pay_novat_2"]) await emitPaymentRefunded(c(), p, null, ON)
        const stored = await rows(t.a, o.id, ["refu_novat_1", "refu_novat_2"])
        expect(stored.filter((r) => r.type === "payment.refunded").map((r) => r.status).sort()).toEqual(["failed_permanent", "pending"])
      })

      it("tenant isolation: the same-looking order of another business, credited at the same moment, is judged on its own", async () => {
        for (let k = 0; k < Math.max(2, RUNS - 2); k++) {
          const a = await setup(t.a, `iso_a_${k}`), b = await setup(t.b, `iso_b_${k}`)
          for (const [o, tag] of [[a, "iso_a"], [b, "iso_b"]] as const) { await refundRow(`refu_${tag}_${k}_1`, `pay_${tag}_${k}_1`, 6.6); await refundRow(`refu_${tag}_${k}_2`, `pay_${tag}_${k}_2`, 6.6); void o }
          await Promise.all([
            settle(() => emitPaymentRefunded(c(), `pay_iso_a_${k}_1`, null, ON)), settle(() => emitPaymentRefunded(c(), `pay_iso_a_${k}_2`, null, ON)),
            settle(() => emitPaymentRefunded(c(), `pay_iso_b_${k}_1`, null, ON)), settle(() => emitPaymentRefunded(c(), `pay_iso_b_${k}_2`, null, ON)),
          ])
          for (const [tenant, o] of [[t.a, a], [t.b, b]] as const) {
            const stored = await rows(tenant, o.id, [`refu_${tenant === t.a ? "iso_a" : "iso_b"}_${k}_1`, `refu_${tenant === t.a ? "iso_a" : "iso_b"}_${k}_2`])
            expect(stored.every((r) => r.payload?.order_id === o.id || r.status === "failed_permanent")).toBe(true)
            expect(credited(stored, INVOICE)).toBe(6600) // each business has exactly one 6.600 credit: the other business's refund neither used nor blocked it
          }
          expect((await erp().listErpOutboxEvents({ tenant_id: t.a.tenant.id, event_id: [`ref_refu_iso_b_${k}_1:refunded`] }, { take: 1 }))).toHaveLength(0)
        }
      })
    })
  },
})
