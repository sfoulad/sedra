import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createOrderWorkflow } from "@medusajs/medusa/core-flows"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { ERP_MODULE } from "../../src/modules/erp"
import { deliverDue, enqueueErpEvent, type Sender } from "../../src/lib/foulad/erp/outbox"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { classifyResponse, ERP_TAX_TREATMENT_PERMANENT_CODES } from "../../src/lib/foulad/erp/client"
import { emitOrderInvoiced } from "../../src/lib/foulad/erp/emit"
import { LINE_TAX_CLASS_ENV } from "../../src/lib/foulad/erp/line-tax-treatment"
import { erpContractViolation, ORDER_FIELDS, REFUND_TAX_ORDER_FIELDS_EXTRA, DELIVERY_SKU } from "../../src/lib/foulad/erp/events"
import { emitPaymentRefunded } from "../../src/lib/foulad/erp/emit"
import { assertRefundWithinInvoice, recordedInvoiceOf, refundContextOf } from "../../src/lib/foulad/erp/refund-ledger"
import { invoiceBasis, refundSplit, REFUND_HOLD_REASONS } from "../../src/lib/foulad/erp/refund-basis"
import { isReleasableHold } from "../../src/lib/foulad/erp/outbox"
import { Modules } from "@medusajs/framework/utils"

jest.setTimeout(240 * 1000)

/**
 * order.invoiced per-line tax treatment (SEDRA_ERP_LINE_TAX_CLASS) at the persistence boundary: real Postgres, Medusa's own
 * persisted tax lines, the real emitter and the outbox row. No gateway is involved (nothing is delivered).
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("order.invoiced per-line tax treatment", () => {
      const BASE = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "" } as NodeJS.ProcessEnv
      const ON = { ...BASE, [LINE_TAX_CLASS_ENV]: "1" } as NodeJS.ProcessEnv
      const OFF = { ...BASE, [LINE_TAX_CLASS_ENV]: "" } as NodeJS.ProcessEnv
      const c = () => getContainer()
      const t: Record<string, any> = {}

      beforeEach(async () => {
        const tenants: any = c().resolve(TENANT_MODULE)
        const r = await provisionTenant(c(), { handle: "erp-line-tax-a", name: "erp-line-tax-a" })
        await tenants.updateTenants({ id: r.tenant.id, settings: { ...(r.tenant.settings ?? {}), test_business: true } })
        t.A = r
      })

      const std = [{ code: "BH-VAT", description: "VAT", rate: 10 }]
      const zero = [{ code: "BH-ZERO", description: "Zero rated", rate: 0 }]
      const exempt = [{ code: "BH-EXEMPT", description: "Exempt supply", rate: 0 }]
      const mixedOrder = async () => {
        const { result } = await createOrderWorkflow(c()).run({
          input: {
            region_id: t.A.region_id, sales_channel_id: t.A.sales_channel_id, currency_code: "bhd", status: "pending",
            items: [
              { title: "Standard item", quantity: 2, unit_price: 4, tax_lines: std },
              { title: "Zero item", quantity: 1, unit_price: 5, tax_lines: zero },
              { title: "Exempt item", quantity: 1, unit_price: 3, tax_lines: exempt },
              { title: "Untaxed item", quantity: 1, unit_price: 2 },
            ],
            shipping_methods: [{ name: "Standard", amount: 1, tax_lines: std }],
          } as any,
        })
        return result as any
      }
      const ensureReady = async (tenantId: string) => { await ensureErpBusiness(c(), tenantId, { booksStartAt: new Date(Date.now() - 864e5) }); await setErpProvisioningState(c(), tenantId, "ready") }
      const row = async (orderId: string) => (await (c().resolve(ERP_MODULE) as any).listErpOutboxEvents({ event_id: `ord_${orderId}:invoiced` }, { take: 5 }))[0]

      it("flag on: each invoiced line states the class Core applied, the untaxed line states nothing, and the refund splits match", async () => {
        const order = await mixedOrder()
        const r = (await emitOrderInvoiced(c(), order.id, "req_line_tax_1", ON)) as any
        expect(r.status).toBe("created")
        const stored = await row(order.id)
        // The read order of the lines is the database's: identify them by their (distinct) unit price.
        const lines = [...stored.payload.lines].sort((a: any, b: any) => b.price - a.price)
        expect(lines.map((l: any) => [l.price, l.qty, l.tax_class ?? null, l.rate ?? null])).toEqual([
          [5, 1, "zero", "0.00"], [4, 2, "standard", "10.00"], [3, 1, "exempt", "0.00"], [2, 1, null, null], [1, 1, "standard", "10.00"],
        ])
        expect(lines[4].sku).toBe(DELIVERY_SKU)
        const invoicedRate = new Map<string, string>(lines.map((l: any) => [l.sku, l.rate ?? "0.00"]))
        expect(erpContractViolation(stored.payload)).toBeNull()

        // The invoice states a class on four lines and none on the untaxed one: the ERP then takes that line's class from the item master, which Core does not know, so the
        // VAT of the invoice is not known to Core and a refund of it is HELD (never guessed, never sent): a person decides.
        const recorded = await recordedInvoiceOf(c(), t.A.tenant.id, `ord_${order.id}:invoiced`)
        expect(recorded.seen).toBe(true)
        expect(invoiceBasis(recorded.invoice)).toMatchObject({ ok: false, reason: "held_refund_basis_unresolved" })
        expect(invoicedRate.get(lines[0].sku)).toBe("0.00")
      })

      const standardZeroOrder = () => orderOf([{ title: "Half fil item", quantity: 1, unit_price: 1.005, tax_lines: std }, { title: "Zero item", quantity: 1, unit_price: 2.5, tax_lines: zero }], [])


      const orderOf = async (items: any[], shipping: any[]) => {
        const { result } = await createOrderWorkflow(c()).run({
          input: { region_id: t.A.region_id, sales_channel_id: t.A.sales_channel_id, currency_code: "bhd", status: "pending", items, shipping_methods: shipping } as any,
        })
        return result as any
      }
      const five = [{ code: "BH-VAT5", description: "VAT 5", rate: 5 }]

      it("flag on, delivery taxed two ways: the invoice is HELD with its reason (no event, nothing sent), and its payment waits behind it", async () => {
        const order = await orderOf(
          [{ title: "Standard item", quantity: 1, unit_price: 4, tax_lines: std }],
          [{ name: "Standard", amount: 1, tax_lines: std }, { name: "Zero rated", amount: 2, tax_lines: zero }]
        )
        const r = (await emitOrderInvoiced(c(), order.id, "req_line_tax_mixed", ON)) as any
        expect(r.status).toBe("created")
        const stored = await row(order.id)
        expect(stored).toMatchObject({ status: "held", last_error_reason: "held_mixed_delivery_tax", type: "order.invoiced" })
        expect(stored.payload.lines).toBeUndefined()   // no event body: a held fact, never a dead letter, never delivered
        expect(stored.meta.held_reason).toBe("held_mixed_delivery_tax")

        // Its payment depends on the invoice: not claimed, so nothing goes to the gateway.
        await ensureReady(t.A.tenant.id)
        await enqueueErpEvent(c(), { tenantId: t.A.tenant.id, type: "payment.captured", eventId: `pay_mixed01:captured`, sourceId: "pay_mixed01", actor: { type: "system", id: null, correlation_id: null }, dependsOn: [`ord_${order.id}:invoiced`],
          event: { type: "payment.captured", event_id: "pay_mixed01:captured", order_id: order.id, date: "2026-12-20", amount: 7, provider: "other" } }, ON)
        const sent: string[] = []
        const send: Sender = async (_c, _b, req) => { sent.push(String(req.event.event_id)); return { kind: "applied", document: "D-1", status: 200, duplicate: false } as any }
        const summary = await deliverDue(c(), { env: ON, config: { url: "http://erp-gateway.invalid", keyId: "k", secret: "not-a-real-secret", timeoutMs: 2000 }, send })
        expect(sent).toEqual([])
        expect(summary.claimed).toBe(0)

        // The same order with the flag off is one delivery line, exactly as before.
        const order2 = await orderOf([{ title: "Standard item", quantity: 1, unit_price: 4, tax_lines: std }], [{ name: "Standard", amount: 1, tax_lines: std }, { name: "Zero rated", amount: 2, tax_lines: zero }])
        await emitOrderInvoiced(c(), order2.id, "req_line_tax_mixed_off", OFF)
        const off = await row(order2.id)
        expect(off.status).toBe("pending")
        expect(off.payload.lines.filter((l: any) => l.sku === DELIVERY_SKU)).toEqual([{ sku: DELIVERY_SKU, qty: 1, price: 3 }])
      })

      it("flag on, delivery methods sharing a treatment: ONE delivery line with the summed shipping", async () => {
        const order = await orderOf([{ title: "Standard item", quantity: 1, unit_price: 4, tax_lines: std }], [{ name: "A", amount: 1, tax_lines: std }, { name: "B", amount: 0.5, tax_lines: std }])
        await emitOrderInvoiced(c(), order.id, "req_line_tax_one_delivery", ON)
        const stored = await row(order.id)
        expect(stored.status).toBe("pending")
        expect(stored.payload.lines.filter((l: any) => l.sku === DELIVERY_SKU)).toEqual([{ sku: DELIVERY_SKU, qty: 1, price: 1.5, tax_class: "standard", rate: "10.00" }])
        expect(stored.payload.prices_include_tax).toBe(false)
        expect(erpContractViolation(stored.payload)).toBeNull()
      })

      it("flag on, a standard rate the ERP does not accept: HELD (held_unsupported_tax_rate), the persisted 5.00 is never sent or rewritten", async () => {
        const order = await orderOf([{ title: "Five percent item", quantity: 1, unit_price: 10, tax_lines: five }], [])
        await emitOrderInvoiced(c(), order.id, "req_line_tax_rate5", ON)
        expect(await row(order.id)).toMatchObject({ status: "held", last_error_reason: "held_unsupported_tax_rate" })
      })

      it("flag on, tax-inclusive prices: net prices and prices_include_tax false when the ERP total equals the charge; HELD when rounding would make it differ", async () => {
        // 11.000 gross at 10 percent: net 10.000 exactly, the ERP total is the charge.
        const clean = await orderOf([{ title: "Inclusive item", quantity: 1, unit_price: 11, is_tax_inclusive: true, tax_lines: std }], [])
        await emitOrderInvoiced(c(), clean.id, "req_line_tax_incl_ok", ON)
        const ok = await row(clean.id)
        expect(ok.status).toBe("pending")
        expect(ok.payload.lines).toEqual([{ sku: expect.any(String), qty: 1, price: 10, tax_class: "standard", rate: "10.00" }])
        expect(ok.payload.prices_include_tax).toBe(false)
        // Three lines of 0.006 gross: nets of 0.005 each and a VAT row of 0.002, the customer was charged 0.018 and the ERP would total 0.017.
        const drift = await orderOf([0, 1, 2].map((i) => ({ title: `Tiny ${i}`, quantity: 1, unit_price: 0.006, is_tax_inclusive: true, tax_lines: std })), [])
        await emitOrderInvoiced(c(), drift.id, "req_line_tax_incl_drift", ON)
        expect(await row(drift.id)).toMatchObject({ status: "held", last_error_reason: "held_total_drift" })
      })

      it("a permanent tax-treatment answer of the ERP dead-letters the row at once, with its code, and is not retried", async () => {
        for (const [i, code] of ERP_TAX_TREATMENT_PERMANENT_CODES.entries()) {
          const orderId = `order_perm_${i}`
          await ensureReady(t.A.tenant.id)
          await enqueueErpEvent(c(), { tenantId: t.A.tenant.id, type: "order.invoiced", eventId: `ord_${orderId}:invoiced`, sourceId: orderId, actor: { type: "system", id: null, correlation_id: null },
            event: { type: "order.invoiced", event_id: `ord_${orderId}:invoiced`, order_id: orderId, date: "2026-12-20", customer_id: "cus_test", customer_name: "T", lines: [{ sku: "A", qty: 1, price: 5 }] } }, ON)
          let calls = 0
          const send: Sender = async () => { calls++; return classifyResponse(422, { message: { error: "invalid", code } }) }
          await deliverDue(c(), { env: ON, config: { url: "http://erp-gateway.invalid", keyId: "k", secret: "not-a-real-secret", timeoutMs: 2000 }, send })
          const stored = await row(orderId)
          expect(stored).toMatchObject({ status: "failed_permanent", last_error_reason: `http_422:invalid:${code}` })
          expect(calls).toBe(1)
          await deliverDue(c(), { env: ON, config: { url: "http://erp-gateway.invalid", keyId: "k", secret: "not-a-real-secret", timeoutMs: 2000 }, send, now: new Date(Date.now() + 7 * 864e5) })
          expect(calls).toBe(1)
        }
      })

      // ------------------------------------------------------------------------------------------------ refund basis (owner decision 2026-12-22)
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      let nPay = 0
      /** A captured payment of `amount` linked to the order through the real payment tables. */
      const payment = async (orderId: string, amount: number) => {
        const id = `pay_basis_${++nPay}_${orderId.slice(-6)}`
        const paymentSvc: any = c().resolve(Modules.PAYMENT)
        const link: any = c().resolve(ContainerRegistrationKeys.LINK)
        const [pc] = await paymentSvc.createPaymentCollections([{ currency_code: "bhd", amount }])
        await link.create({ [Modules.ORDER]: { order_id: orderId }, [Modules.PAYMENT]: { payment_collection_id: pc.id } })
        const raw = JSON.stringify({ value: String(amount), precision: 20 })
        await pg().raw(`insert into payment_session (id, currency_code, amount, raw_amount, provider_id, data, context, status, payment_collection_id, created_at, updated_at) values (?, 'bhd', ?, ?::jsonb, 'pp_system_default', '{}', '{}', 'authorized', ?, now(), now())`, [`ps_${id}`, amount, raw, pc.id])
        await pg().raw(`insert into payment (id, amount, raw_amount, currency_code, provider_id, data, payment_collection_id, payment_session_id, captured_at, created_at, updated_at) values (?, ?, ?::jsonb, 'bhd', 'pp_system_default', '{}'::jsonb, ?, ?, now(), now(), now())`, [id, amount, raw, pc.id, `ps_${id}`])
        await pg().raw(`insert into capture (id, amount, raw_amount, payment_id, created_by, created_at, updated_at) values (?, ?, ?::jsonb, ?, 'user_x', now(), now())`, [`capt_${id}`, amount, raw, id])
        return id
      }
      const refundRow = (id: string, paymentId: string, amount: number) =>
        pg().raw(`insert into refund (id, amount, raw_amount, payment_id, created_by, status, created_at, updated_at) values (?, ?, ?::jsonb, ?, 'user_x', 'succeeded', now(), now())`, [id, amount, JSON.stringify({ value: String(amount), precision: 20 }), paymentId])
      const STANDALONE = { ...ON, SEDRA_ERP_STANDALONE_REFUND: "1" } as NodeJS.ProcessEnv
      const STANDALONE_OFF = { ...OFF, SEDRA_ERP_STANDALONE_REFUND: "1" } as NodeJS.ProcessEnv
      const refundOut = async (id: string) => (await (c().resolve(ERP_MODULE) as any).listErpOutboxEvents({ event_id: `ref_${id}:refunded` }, { take: 2 }))[0]
      const filsOf = (v: string) => Math.round(Number(v) * 1000)

      it("flag on, half-fil invoice: the refunds of the ORIGINAL invoice (recorded lines + the ERP VAT model) add up to its net, VAT and gross; one fil more is REFUSED (dead letter), never sent or adjusted", async () => {
        await ensureReady(t.A.tenant.id)
        const order = await standardZeroOrder()
        await emitOrderInvoiced(c(), order.id, "req_basis_1", ON)
        const inv = await row(order.id)
        expect(inv.status).toBe("pending")
        // net 1.005 + 2.500 = 3.505; the ERP model rounds the VAT row once, half up: 0.1005 -> 0.101; gross 3.606 (the unproven assumption, B1)
        const basis: any = invoiceBasis((await recordedInvoiceOf(c(), t.A.tenant.id, `ord_${order.id}:invoiced`)).invoice)
        expect(basis).toMatchObject({ ok: true, net: 3505, tax: 101, gross: 3606, classed: true })
        const pay = await payment(order.id, 3.606)
        const taken: any[] = []
        for (const [i, amount] of [1.0, 1.505, 1.101].entries()) {
          await refundRow(`refu_basis_${order.id.slice(-6)}_${i}`, pay, amount)
          const out = (await emitPaymentRefunded(c(), pay, null, STANDALONE)).filter((x: any) => x.status === "created")
          expect(out).toHaveLength(1)
          const stored = await refundOut(`refu_basis_${order.id.slice(-6)}_${i}`)
          expect(stored.status).toBe("pending")
          expect(erpContractViolation(stored.payload)).toBeNull()
          expect(stored.payload.tax_lines.reduce((sum: number, l: any) => sum + filsOf(l.taxable_amount) + filsOf(l.tax_amount), 0)).toBe(filsOf(String(amount)))
          for (const l of stored.payload.tax_lines) if (l.rate === "0.00") expect(l.tax_amount).toBe("0.000")   // never VAT on a line the invoice did not tax
          taken.push(...stored.payload.tax_lines)
        }
        expect(taken.reduce((sum, l) => sum + filsOf(l.taxable_amount), 0)).toBe(3505)
        expect(taken.reduce((sum, l) => sum + filsOf(l.tax_amount), 0)).toBe(101)
        // The invoice is used up: one fil more is REFUSED (#442 and owner directive h(1), changed from #408's hold): a stable dead letter (invalid_amount), never delivered, never adjusted, never rebuilt by a rerun.
        await refundRow(`refu_basis_${order.id.slice(-6)}_x`, pay, 0.001)
        expect((await emitPaymentRefunded(c(), pay, null, STANDALONE)).filter((x: any) => x.status === "created")).toHaveLength(1)
        const held = await refundOut(`refu_basis_${order.id.slice(-6)}_x`)
        expect(held).toMatchObject({ status: "failed_permanent", type: "payment.refunded" })
        expect(String(held.last_error_reason)).toMatch(/invalid_amount/)
        expect(held.payload.tax_lines).toBeUndefined()
        expect(isReleasableHold(held)).toBe(false)
        expect((await emitPaymentRefunded(c(), pay, null, STANDALONE)).filter((x: any) => x.status === "created")).toHaveLength(0)
        expect((await refundOut(`refu_basis_${order.id.slice(-6)}_x`)).status).toBe("failed_permanent")
        const sent: string[] = []
        const send: Sender = async (_c, _b, req) => { sent.push(String(req.event.event_id)); return { kind: "applied", document: "D", status: 200, duplicate: false } as any }
        await deliverDue(c(), { env: STANDALONE, config: { url: "http://erp-gateway.invalid", keyId: "k", secret: "not-a-real-secret", timeoutMs: 2000 }, send })
        expect(sent).not.toContain(`ref_refu_basis_${order.id.slice(-6)}_x:refunded`)
        // The refused refund (dead letter, #442) credits nothing and is not a prior credit: it blocks no later refund (changed from #408, where the held refund was an unsplit prior).
        const ctx = await refundContextOf(c(), t.A.tenant.id, order.id, "ref_none:refunded")
        expect(ctx.priorUnsplit).toBe(false)
        expect(ctx.priors.length).toBeGreaterThan(0)
      })

      it("an invoice that is itself held (or not enqueued yet) has no basis: the refund waits (skipped) or is held, never split against the live order", async () => {
        await ensureReady(t.A.tenant.id)
        const order = await orderOf([{ title: "Standard item", quantity: 1, unit_price: 4, tax_lines: std }], [{ name: "Standard", amount: 1, tax_lines: std }, { name: "Zero rated", amount: 2, tax_lines: zero }])
        const pay = await payment(order.id, 7)
        await refundRow(`refu_nobasis_${order.id.slice(-6)}`, pay, 1)
        // no invoice row yet: nothing is created, the sweep retries
        expect((await emitPaymentRefunded(c(), pay, null, STANDALONE)).map((x: any) => x.reason)).toEqual(["invoice_not_recorded_yet"])
        await emitOrderInvoiced(c(), order.id, "req_basis_held", ON)   // held_mixed_delivery_tax: a stub, no lines
        expect((await emitPaymentRefunded(c(), pay, null, STANDALONE)).filter((x: any) => x.status === "created")).toHaveLength(1)
        expect(await refundOut(`refu_nobasis_${order.id.slice(-6)}`)).toMatchObject({ status: "held", last_error_reason: "held_refund_basis_unrecorded" })
      })

      it("flag off (no class recorded): the split uses the recorded totals and the persisted tax lines, reconciles to the invoice, and an order amended after invoicing is held (invoice_amended)", async () => {
        await ensureReady(t.A.tenant.id)
        const order = await orderOf([{ title: "Standard item", quantity: 2, unit_price: 4, tax_lines: std }, { title: "Zero item", quantity: 1, unit_price: 5, tax_lines: zero }], [{ name: "Standard", amount: 1, tax_lines: std }])
        await emitOrderInvoiced(c(), order.id, "req_basis_off", OFF)
        const pay = await payment(order.id, 14.9)   // net 8 + 5 + 1, VAT 0.9
        await refundRow(`refu_off_${order.id.slice(-6)}_1`, pay, 4.9)
        await refundRow(`refu_off_${order.id.slice(-6)}_2`, pay, 10.0)
        await emitPaymentRefunded(c(), pay, null, STANDALONE_OFF)
        const a = await refundOut(`refu_off_${order.id.slice(-6)}_1`), b = await refundOut(`refu_off_${order.id.slice(-6)}_2`)
        expect(a.status).toBe("pending"); expect(b.status).toBe("pending")
        const all = [...a.payload.tax_lines, ...b.payload.tax_lines]
        expect(all.reduce((sum: number, l: any) => sum + filsOf(l.taxable_amount), 0)).toBe(14000)
        expect(all.reduce((sum: number, l: any) => sum + filsOf(l.tax_amount), 0)).toBe(900)
        expect(all.every((l: any) => (l.rate === "10.00") === (l.sku !== all.find((x: any) => x.rate === "0.00")?.sku))).toBe(true)
        // An order changed after it was invoiced no longer matches the recorded invoice.
        const order2 = await orderOf([{ title: "Standard item", quantity: 1, unit_price: 4, tax_lines: std }], [])
        await emitOrderInvoiced(c(), order2.id, "req_basis_amend", OFF)
        const pay2 = await payment(order2.id, 4.4)
        await pg().raw(`update order_line_item set unit_price = 5, raw_unit_price = '{"value":"5","precision":20}'::jsonb where id in (select item_id from order_item where order_id = ?)`, [order2.id])
        await refundRow(`refu_amend_${order2.id.slice(-6)}`, pay2, 1)
        await emitPaymentRefunded(c(), pay2, null, STANDALONE_OFF)
        expect(await refundOut(`refu_amend_${order2.id.slice(-6)}`)).toMatchObject({ status: "held", last_error_reason: "invoice_amended" })
      })

      it("an invoice with no tax data: two refunds are built with an explicit empty tax_lines, the one above what remains is refused", async () => {
        await ensureReady(t.A.tenant.id)
        const order = await orderOf([{ title: "Untaxed item", quantity: 1, unit_price: 10 }], [])
        await emitOrderInvoiced(c(), order.id, "req_untaxed", OFF)
        const pay = await payment(order.id, 10)
        const sfx = order.id.slice(-6)
        for (const [i, amount] of [4, 6, 0.001].entries()) await refundRow(`refu_unt_${sfx}_${i}`, pay, amount)
        await emitPaymentRefunded(c(), pay, null, STANDALONE_OFF)
        for (const i of [0, 1]) { const r = await refundOut(`refu_unt_${sfx}_${i}`); expect(r.status).toBe("pending"); expect(r.payload.tax_lines).toEqual([]) }
        expect(await refundOut(`refu_unt_${sfx}_2`)).toMatchObject({ status: "failed_permanent" })   // #442 / owner directive h(1): refused, was held in #408
        expect(String((await refundOut(`refu_unt_${sfx}_2`)).last_error_reason)).toMatch(/invalid_amount/)
      })

      it("money side: a refund can never take the order's refunds above the invoice the ledger holds (reason refund_exceeds_invoice); nothing changes when ERP sync is off or no invoice is posted", async () => {
        await ensureReady(t.A.tenant.id)
        const order = await standardZeroOrder()
        await emitOrderInvoiced(c(), order.id, "req_basis_guard", ON)
        const pay = await payment(order.id, 3.606)
        await refundRow(`refu_guard_${order.id.slice(-6)}`, pay, 3.0)
        await expect(assertRefundWithinInvoice(c(), t.A.tenant.id, order.id, 0.606, { env: ON })).resolves.toBeUndefined()
        await expect(assertRefundWithinInvoice(c(), t.A.tenant.id, order.id, "0.607", { env: ON })).rejects.toMatchObject({ details: { reason: "refund_exceeds_invoice" } })
        // The refund being replayed under its own key is not counted twice.
        await pg().raw(`update refund set idempotency_key = 'k_replay' where id = ?`, [`refu_guard_${order.id.slice(-6)}`])
        await expect(assertRefundWithinInvoice(c(), t.A.tenant.id, order.id, 3.606, { env: ON, replayKey: "k_replay" })).resolves.toBeUndefined()
        // ERP sync off: not checked at all. No posted invoice: not checked.
        await expect(assertRefundWithinInvoice(c(), t.A.tenant.id, order.id, 99, { env: { ...process.env, SEDRA_DISABLE_ERP_SYNC: "1" } as NodeJS.ProcessEnv })).resolves.toBeUndefined()
        const bare = await standardZeroOrder()
        await expect(assertRefundWithinInvoice(c(), t.A.tenant.id, bare.id, 99, { env: ON })).resolves.toBeUndefined()
      })

      it("every refund-basis hold reason is a held row that is never released by a rerun or by the allowlist", () => {
        for (const r of REFUND_HOLD_REASONS) expect(isReleasableHold({ status: "held", last_error_reason: r })).toBe(false)
        expect(refundSplit).toBeDefined()
      })

      it("flag off: no line carries tax_class or rate, whatever tax lines the order has", async () => {
        const order = await mixedOrder()
        await emitOrderInvoiced(c(), order.id, "req_line_tax_2", OFF)
        const stored = await row(order.id)
        expect(JSON.stringify(stored.payload)).not.toMatch(/tax_class|"rate"/)
        expect([...stored.payload.lines].sort((a: any, b: any) => b.price - a.price).map((l: any) => [l.price, l.qty])).toEqual([[5, 1], [4, 2], [3, 1], [2, 1], [1, 1]])
      })
    })
  },
})
