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
      const order = async (tenant: any) => {
        const { result } = await createOrderWorkflow(c()).run({ input: { region_id: tenant.region_id, sales_channel_id: tenant.sales_channel_id, currency_code: "bhd", status: "pending", items: [{ title: "Widget", quantity: 1, unit_price: 10, tax_lines: [{ code: "VAT", rate: 10, description: "VAT 10%" }] }] } as any })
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
        + rs.filter((r) => r.type === "order.cancelled" && live(r) && !r.payload?.held).reduce((s, r) => s + (r.payload?.credit_amount !== undefined ? dec(r.payload.credit_amount) : invoice), 0)   // #389: an amount-aware cancellation credits only its credit_amount
      const md5s = (rs: any[]) => Object.fromEntries(rs.map((r) => [r.event_id, r.md5]))
      const INVOICE_VAT = 1000
      const taxOf = (r: any) => (r.payload?.tax_lines ?? []).reduce((s: number, l: any) => s + dec(l.tax_amount), 0)
      /** MONEY the stored events say went back to customers: every payment.refunded that carries an amount and is not dead-lettered or skipped (a held refund that kept its event counts, a refund held for exceeding the invoice kept none). */
      const moneyBack = (rs: any[]) => rs.filter((r) => r.type === "payment.refunded" && live(r) && r.payload?.amount !== undefined).reduce((s, r) => s + dec(r.payload.amount), 0)
      /** VAT credited by the credit notes the ERP would issue: tax_lines of standalone refunds and of an amount-aware cancellation, the whole invoice VAT of a full cancellation. */
      const vatCredited = (rs: any[]) => rs.filter((r) => live(r) && !r.payload?.held && ((r.type === "payment.refunded" && r.payload?.invoice_ref) || r.type === "order.cancelled"))
        .reduce((s, r) => s + (r.type === "order.cancelled" && r.payload?.credit_amount === undefined ? INVOICE_VAT : taxOf(r)), 0)
      /** The four financial invariants of one order, each on its own: credit, money, VAT and the ledger balances derived from them. */
      const invariants = (rs: any[]) => {
        const credit = credited(rs, INVOICE), money = moneyBack(rs), vat = vatCredited(rs)
        expect(credit).toBeLessThanOrEqual(INVOICE)           // credit: the credit notes never pass the invoice
        expect(money).toBeLessThanOrEqual(INVOICE)            // money: what the events pay back never passes the invoice
        expect(vat).toBeLessThanOrEqual(INVOICE_VAT)          // VAT: never more than the invoice's VAT
        expect(INVOICE - credit).toBeGreaterThanOrEqual(0)    // ledger: the invoice outstanding after the credit notes is never negative
        expect(credit - money).toBeGreaterThanOrEqual(0)      // ledger: the credit-note balance after the payouts is never negative (money refunded <= credit)
        return { credit, money, vat }
      }

      const INVOICE = 11000
      const setup = async (tenant: any, tag: string) => {
        const o = await order(tenant)
        await pay(o.id, `pay_${tag}_1`, OFFLINE_PROVIDER_ID, 11)
        await pay(o.id, `pay_${tag}_2`, OFFLINE_PROVIDER_ID, 11)
        // The refund basis is the invoice as recorded in the outbox (refund-basis.ts): a refund waits until that row exists.
        await emitOrderInvoiced(c(), o.id, null, ON)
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
          const o = await setup(t.a, `w1_${k}`)
          await pay(o.id, `pay_w1_${k}_b`, "pp_benefit_sedra", 11, { gateway: "benefit", amount: 11, tenant_id: t.a.tenant.id, reference: `sess_w1_${k}` })
          const off = (amount: number) => settle(() => recordRefund(ctx(t.a), { target: { type: "order", id: o.id }, amount, method: "cash_in_store", note: "cash returned", idempotency_key: `cc-off-${k}-${amount}-${++n}` }))
          const ext = (ref: string, amount: number) => settle(() => recordExternalRefund(ctx(t.a), { order_id: o.id, provider: "benefit", provider_refund_reference: ref, amount, currency_code: "bhd", confirmation_note: "seen in the provider portal" }))
          // 6.600 twice on payments of 11.000: the offline ones fit one payment each only through the per-payment check; 6.600 + 6.600 on ONE payment never both pass.
          const res = await Promise.allSettled([off(6.6), off(6.6), off(6.6), ext(`BNF-W1-${k}-A`, 6.6), ext(`BNF-W1-${k}-B`, 6.6)])
          const ok = res.filter((x) => x.status === "fulfilled").length
          const refused = res.filter((x): x is PromiseRejectedResult => x.status === "rejected")
          for (const r of refused) expect(["exceeds_refundable", "refund_exceeds_remaining", "refund_exceeds_invoice"]).toContain(r.reason?.details?.reason)
          // Offline: each request names a payment before the lock; two payments of 11.000 each fit one 6.600, so 1 or 2 succeed (never 3). External: one pending reservation fits 11.000, not two.
          const offOk = res.slice(0, 3).filter((x) => x.status === "fulfilled").length
          const extOk = res.slice(3).filter((x) => x.status === "fulfilled").length
          // The invoice (11.000) now caps the refunds of the order across payments (assertRefundWithinInvoice): 6.600 + 6.600 never both pass, so exactly one offline refund is made.
          expect(offOk).toBe(1)
          // An external record is a pending reservation, not yet a refund: one fits (two never do), and it is refused once the offline refund already used the invoice.
          expect(extOk).toBeLessThanOrEqual(1)
          expect(ok).toBe(offOk + extOk)
          expect((await refundedOn(`pay_w1_${k}_1`)) + (await refundedOn(`pay_w1_${k}_2`))).toBe(offOk * 6600)
          expect(await refundedOn(`pay_w1_${k}_1`)).toBeLessThanOrEqual(11000)
          expect(await refundedOn(`pay_w1_${k}_2`)).toBeLessThanOrEqual(11000)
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
          // Exactly one credit won: a standalone refund of 6.600 (the other refund is refused by the cap) or the cancellation (its refunds are plain payments of the credit note).
          const standalone = stored.filter((r) => r.type === "payment.refunded" && live(r) && r.payload?.invoice_ref)
          const cancel = stored.filter((r) => r.type === "order.cancelled" && live(r))
          const amountAware = cancel.filter((r) => r.payload?.credit_amount !== undefined)   // #389: a cancellation after a standalone refund credits only the remainder
          expect(standalone.length + cancel.length).toBeGreaterThanOrEqual(1)
          if (cancel.length > amountAware.length) expect(standalone).toHaveLength(0)        // a FULL cancellation is the only credit
          else expect(standalone).toHaveLength(1)                                           // one standalone refund; an amount-aware cancellation is the remainder of THAT refund's invoice, never a second full credit
          for (const r of amountAware) expect(dec(r.payload.credit_amount) + dec(standalone[0].payload.amount)).toBe(INVOICE)   // together exactly the invoice, never more
          // The refused refund is a stable dead letter or a held row, never a second credit note: a dead letter says invalid_amount, a held refund says held_refund_exceeds_invoice, carries no event and no invoice_ref (#408).
          for (const r of stored.filter((x) => x.type === "payment.refunded" && x.status === "failed_permanent")) expect(String(r.last_error_reason)).toMatch(/invalid_amount/)
          for (const r of stored.filter((x) => x.type === "payment.refunded" && x.status === "held")) { expect(r.last_error_reason).toBe("held_refund_exceeds_invoice"); expect(r.payload?.invoice_ref).toBeUndefined(); expect(r.payload?.amount).toBeUndefined() }
          expect(stored.filter((x) => x.type === "payment.refunded" && live(x) && x.status !== "held").length + stored.filter((x) => x.status === "held").length).toBeGreaterThanOrEqual(1)
          invariants(stored)
          // Replaying every emit rewrites nothing and adds nothing: the same row ids and the same md5 of every stored row.
          const before = md5s(stored)
          await Promise.all([emitPaymentRefunded(c(), `pay_w2_${k}_1`, null, ON), emitPaymentRefunded(c(), `pay_w2_${k}_2`, null, ON), emitOrderCancelled(c(), o.id, null, ON)])
          expect(md5s(await rows(t.a, o.id, ids2))).toEqual(before)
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
          expect(stored.filter((r) => r.type === "order.cancelled" && live(r) && r.payload?.credit_amount === undefined)).toHaveLength(0) // the released refund already credits 6.600: a FULL cancellation would pass the invoice
          // CREDIT (#389: the cancellation after the 6.600 standalone refund is the amount-aware remainder, so "no live cancellation at all" no longer holds by design; the same invariant is exact instead):
          // the only live cancellation is the remainder of the invoice, 4.400, and the credit notes are exactly the invoice, never more.
          const cancels = stored.filter((r) => r.type === "order.cancelled" && live(r))
          expect(cancels).toHaveLength(1)
          expect(cancels[0].payload.credit_amount).toBe("4.400")
          expect(credited(stored, INVOICE)).toBe(INVOICE)
          // The second refund never credits the invoice a second time. Refused by the cap it is HELD for a person (never sent, never a credit note), whichever of the
          // refund and the cancellation was decided first (#408): standalone, it is above what remains of the invoice; after the amount-aware cancellation it is
          // a plain refund of that credit note and the same cap holds it. Not failed_permanent as before #408 (the over-cap standalone refund is a hold now), and it keeps no event.
          const second = stored.find((r) => r.event_id === `ref_refu_w3_${k}_2:refunded`)
          expect(second).toMatchObject({ status: "held", last_error_reason: "held_refund_exceeds_invoice" })
          expect(second.payload.invoice_ref).toBeUndefined()
          expect(second.payload.amount).toBeUndefined()
          expect(second.payload.tax_lines).toBeUndefined()
          // MONEY: the events pay back 6.600 (the released standalone refund), and never more than the credit note they pay: a 6.600 plain refund against the 4.400 credit note is the case this guards.
          const plainTotal = stored.filter((r) => r.type === "payment.refunded" && live(r) && !r.payload?.invoice_ref && r.payload?.amount !== undefined).reduce((sum, r) => sum + dec(r.payload.amount), 0)
          expect(plainTotal).toBeLessThanOrEqual(dec(cancels[0].payload.credit_amount))
          expect(moneyBack(stored)).toBe(6600)
          // VAT: 0.600 (the standalone refund) + 0.400 (the remainder) is exactly the invoice VAT.
          expect(vatCredited(stored)).toBe(INVOICE_VAT)
          // LEDGER: invoice outstanding 0, credit notes 11.000, payouts 6.600, credit-note balance 4.400 still to be paid (never negative).
          expect(invariants(stored)).toEqual({ credit: INVOICE, money: 6600, vat: INVOICE_VAT })
          // The held refund cannot be released by naming its reason: it is outside the release catalogue.
          const secondMd5 = second.md5
          await expect(releaseHeldEvents(c(), { tenantId: t.a.tenant.id, reasons: ["held_refund_exceeds_invoice"], env: { ...ON, SEDRA_ERP_RELEASE_HELD_ALLOWLIST: "held_refund_exceeds_invoice:payment.refunded" } as NodeJS.ProcessEnv, dryRun: true })).rejects.toBeDefined()
          // Replaying every emit creates no row and rewrites none: the full id set and the md5 of every stored row are the same.
          const snapshot = md5s(stored)
          await Promise.all([emitPaymentRefunded(c(), `pay_w3_${k}_1`, null, ON), emitPaymentRefunded(c(), `pay_w3_${k}_2`, null, ON), emitOrderCancelled(c(), o.id, null, ON), emitOrderInvoiced(c(), o.id, null, ON)])
          const replayed = await rows(t.a, o.id, ids3)
          expect(md5s(replayed)).toEqual(snapshot)
          expect(replayed.find((r) => r.event_id === second.event_id).md5).toBe(secondMd5)
        }
      })

      it("a plain refund of an amount-aware cancellation's credit note stays plain while the money paid back fits the invoice, and is held (held_refund_exceeds_invoice) the moment it would not", async () => {
        const o = await setup(t.a, "plain")
        await refundRow("refu_plain_1", "pay_plain_1", 6.6)
        expect((await emitPaymentRefunded(c(), "pay_plain_1", null, ON)).map((x: any) => x.status)).toEqual(["created"])   // standalone: invoice_ref + tax_lines, 6.600 of 11.000
        expect((await emitOrderCancelled(c(), o.id, null, ON)).status).toBe("created")                                   // #389: only the remaining 4.400, held until ERP confirms the wire
        await refundRow("refu_plain_2", "pay_plain_2", 4.4)
        await refundRow("refu_plain_3", "pay_plain_2", 1)
        expect((await emitPaymentRefunded(c(), "pay_plain_2", null, ON)).map((x: any) => x.status)).toEqual(["created", "created"])
        const stored = await rows(t.a, o.id, ["refu_plain_1", "refu_plain_2", "refu_plain_3"])
        const by = (id: string) => stored.find((r) => r.event_id === `ref_${id}:refunded`)
        expect(by("refu_plain_1")).toMatchObject({ status: "pending" })
        expect(by("refu_plain_1").payload.invoice_ref).toBeDefined()
        // 6.600 + 4.400 = 11.000: the refund that pays the cancellation's credit note fits, exactly, and carries no invoice_ref (main's plain shape)
        expect(by("refu_plain_2")).toMatchObject({ status: "pending" })
        expect(by("refu_plain_2").payload.invoice_ref).toBeUndefined()
        // one more fil of money back would credit beyond the original invoice: held for a person, never dead-lettered, never sent
        expect(by("refu_plain_3")).toMatchObject({ status: "held", last_error_reason: "held_refund_exceeds_invoice" })
        expect(by("refu_plain_3").payload.invoice_ref).toBeUndefined()
        // replaying changes nothing
        const before = md5s(stored)
        await emitPaymentRefunded(c(), "pay_plain_2", null, ON)
        expect(md5s(await rows(t.a, o.id, ["refu_plain_1", "refu_plain_2", "refu_plain_3"]))).toEqual(before)
      })

      it("the plain-refund cap does not depend on which refund is emitted first: the refund created first can be the one that is held", async () => {
        const o = await setup(t.a, "plainrev")
        await refundRow("refu_plainrev_1", "pay_plainrev_1", 6.6)
        await refundRow("refu_plainrev_2", "pay_plainrev_2", 6.6)
        expect((await emitPaymentRefunded(c(), "pay_plainrev_2", null, ON)).map((x: any) => x.status)).toEqual(["created"])   // the later refund is emitted first: standalone, credited 6.600
        expect((await emitOrderCancelled(c(), o.id, null, ON)).status).toBe("created")                                       // the remaining 4.400, held until ERP confirms the wire
        expect((await emitPaymentRefunded(c(), "pay_plainrev_1", null, ON)).map((x: any) => x.status)).toEqual(["created"])   // now plain: 6.600 + 6.600 would pass the invoice
        const stored = await rows(t.a, o.id, ["refu_plainrev_1", "refu_plainrev_2"])
        const by = (id: string) => stored.find((r) => r.event_id === `ref_${id}:refunded`)
        expect(by("refu_plainrev_2")).toMatchObject({ status: "pending" })
        expect(by("refu_plainrev_1")).toMatchObject({ status: "held", last_error_reason: "held_refund_exceeds_invoice" })
        expect(by("refu_plainrev_1").payload.invoice_ref).toBeUndefined()
        expect(credited(stored, INVOICE)).toBeLessThanOrEqual(INVOICE)
      })

      // The 6.600 / 4.400 case on an 11.000 invoice, in BOTH orders of decision, with credit, money, VAT and ledger asserted on their own.
      for (const first of ["refund", "cancellation"] as const) {
        it(`6.600 standalone refund + 4.400 amount-aware cancellation + a second 6.600 refund, ${first} decided first: the second refund is refused, credit and VAT stay exactly the invoice, nothing is rewritten on replay`, async () => {
          const allow = { ...ON, SEDRA_ERP_RELEASE_HELD_ALLOWLIST: `${HELD_NOT_DEPLOYED}:payment.refunded` } as NodeJS.ProcessEnv
          const tag = `six_${first}`
          const o = await setup(t.a, tag)
          const ids = [`refu_${tag}_1`, `refu_${tag}_2`]
          await refundRow(ids[0], `pay_${tag}_1`, 6.6)
          await refundRow(ids[1], `pay_${tag}_2`, 6.6)
          // The first 6.600 is a standalone refund (flag off: held, then released: pending), the order is then credited for the remainder.
          await emitPaymentRefunded(c(), `pay_${tag}_1`, null, OFF)
          await releaseHeldEvents(c(), { tenantId: t.a.tenant.id, reasons: [HELD_NOT_DEPLOYED], env: allow, ...(await (async () => { const pv = await releaseHeldEvents(c(), { tenantId: t.a.tenant.id, reasons: [HELD_NOT_DEPLOYED], env: allow, dryRun: true }); return { eventIds: pv.event_ids, digest: pv.digest } })()) })
          if (first === "refund") await emitPaymentRefunded(c(), `pay_${tag}_2`, null, ON)
          expect((await emitOrderCancelled(c(), o.id, null, ON)).status).toBe("created")
          if (first === "cancellation") await emitPaymentRefunded(c(), `pay_${tag}_2`, null, ON)
          const stored = await rows(t.a, o.id, ids)
          const by = (id: string) => stored.find((r) => r.event_id === `ref_${id}:refunded`)
          const cancel = stored.find((r) => r.type === "order.cancelled")

          // CREDIT: 6.600 standalone + 4.400 amount-aware remainder = exactly the invoice, nothing above it.
          expect(by(ids[0])).toMatchObject({ status: "pending" })
          expect(cancel.payload.credit_amount).toBe("4.400")
          expect(credited(stored, INVOICE)).toBe(INVOICE)
          // The second refund is refused for a person: held, no event, no invoice_ref; never sent, never a credit note, never a dead letter.
          expect(by(ids[1])).toMatchObject({ status: "held", last_error_reason: "held_refund_exceeds_invoice" })
          expect(by(ids[1]).payload.invoice_ref).toBeUndefined()
          expect(by(ids[1]).payload.amount).toBeUndefined()
          // MONEY: what the events pay back is 6.600, never more than the credit note it pays; the Medusa refund rows (the money that left, which Core never edits) stay 13.200 and the 6.600 of the second one is the difference a person decides.
          expect(moneyBack(stored)).toBe(6600)
          expect(moneyBack(stored)).toBeLessThanOrEqual(credited(stored, INVOICE))
          expect((await refundedOn(`pay_${tag}_1`)) + (await refundedOn(`pay_${tag}_2`))).toBe(13200)
          // VAT: the credit notes reverse 0.600 + 0.400 = the invoice VAT 1.000, per credit note and in total.
          expect(taxOf(by(ids[0]))).toBe(600)
          expect(taxOf(cancel)).toBe(400)
          expect(vatCredited(stored)).toBe(INVOICE_VAT)
          // LEDGER: invoice outstanding 11.000 - 11.000 = 0; credit-note balance 11.000 - 6.600 = 4.400 stays to be paid; never negative.
          expect(invariants(stored)).toEqual({ credit: INVOICE, money: 6600, vat: INVOICE_VAT })
          expect(INVOICE - credited(stored, INVOICE)).toBe(0)
          expect(credited(stored, INVOICE) - moneyBack(stored)).toBe(4400)
          // Replay of every emit creates no row and rewrites none (full id set and md5 of every row).
          const snapshot = md5s(stored)
          await Promise.all([emitPaymentRefunded(c(), `pay_${tag}_1`, null, ON), emitPaymentRefunded(c(), `pay_${tag}_2`, null, ON), emitOrderCancelled(c(), o.id, null, ON), emitPaymentRefunded(c(), `pay_${tag}_2`, null, ON)])
          expect(md5s(await rows(t.a, o.id, ids))).toEqual(snapshot)
        })
      }

      it("a FULL cancellation credit note is paid back at most once: of two 6.600 refunds against an 11.000 credit note the second is held, credit, money, VAT and ledger stay within the invoice", async () => {
        const o = await setup(t.a, "fullcn")
        const ids = ["refu_fullcn_1", "refu_fullcn_2"]
        await refundRow(ids[0], "pay_fullcn_1", 6.6)
        await refundRow(ids[1], "pay_fullcn_2", 6.6)
        expect((await emitOrderCancelled(c(), o.id, null, ON)).status).toBe("created")      // nothing credited before: the FULL credit note, 11.000
        await emitPaymentRefunded(c(), "pay_fullcn_2", null, ON)                              // emitted first on purpose: the earlier-created refund still wins
        await emitPaymentRefunded(c(), "pay_fullcn_1", null, ON)
        const stored = await rows(t.a, o.id, ids)
        const by = (id: string) => stored.find((r) => r.event_id === `ref_${id}:refunded`)
        const cancel = stored.find((r) => r.type === "order.cancelled")
        expect(cancel.payload.credit_amount).toBeUndefined()
        expect(by(ids[0])).toMatchObject({ status: "pending" })
        expect(by(ids[0]).payload.invoice_ref).toBeUndefined()                                // plain: it pays the cancellation's credit note
        expect(by(ids[1])).toMatchObject({ status: "held", last_error_reason: "held_refund_exceeds_invoice" })
        expect(credited(stored, INVOICE)).toBe(INVOICE)                                       // credit: the full credit note, once
        expect(moneyBack(stored)).toBe(6600)                                                  // money: 6.600 of the 11.000 credit note, the other 6.600 waits for a person
        expect(vatCredited(stored)).toBe(INVOICE_VAT)                                         // VAT: the full cancellation reverses the invoice VAT once
        expect(invariants(stored)).toEqual({ credit: INVOICE, money: 6600, vat: INVOICE_VAT })
        const snapshot = md5s(stored)
        await Promise.all([emitPaymentRefunded(c(), "pay_fullcn_1", null, ON), emitPaymentRefunded(c(), "pay_fullcn_2", null, ON), emitOrderCancelled(c(), o.id, null, ON)])
        expect(md5s(await rows(t.a, o.id, ids))).toEqual(snapshot)
      })

      it("plain-refund cap is decided by creation order, not by which refund is emitted first: of three refunds (6.600, 4.400, 6.600) of a full credit note the last one is held in every emit order and when all three race", async () => {
        const perms = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]
        const runs: (number[] | "race")[] = [...perms, ...Array.from({ length: RUNS }, () => "race" as const)]
        for (const [n2, how] of runs.entries()) {
          const tag = `perm${n2}`
          const o = await setup(t.a, tag)
          await pay(o.id, `pay_${tag}_3`, OFFLINE_PROVIDER_ID, 11)
          const amounts = [6.6, 4.4, 6.6]
          for (let i = 0; i < 3; i++) await refundRow(`refu_${tag}_${i + 1}`, `pay_${tag}_${i + 1}`, amounts[i])   // created in this order
          expect((await emitOrderCancelled(c(), o.id, null, ON)).status).toBe("created")                              // the FULL credit note: 11.000
          const emit = (i: number) => settle(() => emitPaymentRefunded(c(), `pay_${tag}_${i + 1}`, null, ON))
          if (how === "race") await Promise.all([emit(2), emit(0), emit(1)])
          else for (const i of how) await emit(i)
          const ids = [1, 2, 3].map((i) => `refu_${tag}_${i}`)
          const stored = await rows(t.a, o.id, ids)
          const by = (id: string) => stored.find((r) => r.event_id === `ref_${id}:refunded`)
          expect(by(ids[0])).toMatchObject({ status: "pending" })     // 6.600 fits
          expect(by(ids[1])).toMatchObject({ status: "pending" })     // 6.600 + 4.400 = 11.000 fits exactly
          expect(by(ids[2])).toMatchObject({ status: "held", last_error_reason: "held_refund_exceeds_invoice" })   // 17.600 would pass the invoice
          expect(moneyBack(stored)).toBe(INVOICE)
          expect(invariants(stored)).toEqual({ credit: INVOICE, money: INVOICE, vat: INVOICE_VAT })
          const snapshot = md5s(stored)
          await Promise.all([emit(0), emit(1), emit(2), settle(() => emitOrderCancelled(c(), o.id, null, ON))])
          expect(md5s(await rows(t.a, o.id, ids))).toEqual(snapshot)
        }
      })

      it("an untaxed invoice (a standalone refund records tax_lines []): the cancellation after it is HELD, never a full credit note on top of the refund; credit never passes the invoice", async () => {
        const { result } = await createOrderWorkflow(c()).run({ input: { region_id: t.a.region_id, sales_channel_id: t.a.sales_channel_id, currency_code: "bhd", status: "pending", items: [{ title: "Plain", quantity: 1, unit_price: 10 }] } as any })
        const o = result as any
        await pay(o.id, "pay_untaxed_1", OFFLINE_PROVIDER_ID, 10)
        await emitOrderInvoiced(c(), o.id, null, ON)
        await refundRow("refu_untaxed_1", "pay_untaxed_1", 4)
        expect((await emitPaymentRefunded(c(), "pay_untaxed_1", null, ON)).map((x: any) => x.status)).toEqual(["created"])
        expect((await emitOrderCancelled(c(), o.id, null, ON)).status).toBe("created")
        const stored = await rows(t.a, o.id, ["refu_untaxed_1", o.id])
        const refund = stored.find((r) => r.type === "payment.refunded")
        const cancel = stored.find((r) => r.type === "order.cancelled")
        expect(refund).toMatchObject({ status: "pending" })
        expect(refund.payload.tax_lines).toEqual([])
        // CREDIT: the refund credits 4.000; the cancellation is held, with no event: it credits nothing until a person places the remainder.
        expect(cancel).toMatchObject({ status: "held", last_error_reason: "held_cancel_prior_credit_unplaced" })
        expect(cancel.payload.credit_amount).toBeUndefined()
        expect(cancel.payload.date).toBeUndefined()
        const credit = credited(stored, 10000)
        expect(credit).toBe(4000)
        expect(credit).toBeLessThanOrEqual(10000)
        // MONEY and LEDGER: 4.000 paid back against the 4.000 credit note; invoice outstanding 6.000, credit-note balance 0.
        expect(moneyBack(stored)).toBe(4000)
        expect(10000 - credit).toBe(6000)
        expect(credit - moneyBack(stored)).toBe(0)
        // The held cancellation cannot be released by naming its reason, and a replay creates no row and rewrites none.
        await expect(releaseHeldEvents(c(), { tenantId: t.a.tenant.id, reasons: ["held_cancel_prior_credit_unplaced"], env: { ...ON, SEDRA_ERP_RELEASE_HELD_ALLOWLIST: "held_cancel_prior_credit_unplaced:order.cancelled" } as NodeJS.ProcessEnv, dryRun: true })).rejects.toBeDefined()
        const snapshot = md5s(stored)
        await Promise.all([emitPaymentRefunded(c(), "pay_untaxed_1", null, ON), emitOrderCancelled(c(), o.id, null, ON), emitOrderCancelled(c(), o.id, null, ON)])
        expect(md5s(await rows(t.a, o.id, ["refu_untaxed_1", o.id]))).toEqual(snapshot)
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
            expect(stored.every((r) => r.payload?.order_id === o.id || r.status === "failed_permanent" || r.last_error_reason === "held_refund_exceeds_invoice")).toBe(true)
            expect(credited(stored, INVOICE)).toBe(6600) // each business has exactly one 6.600 credit: the other business's refund neither used nor blocked it
          }
          expect((await erp().listErpOutboxEvents({ tenant_id: t.a.tenant.id, event_id: [`ref_refu_iso_b_${k}_1:refunded`] }, { take: 1 }))).toHaveLength(0)
        }
      })
    })
  },
})
