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
import { refundTaxLines } from "../../src/lib/foulad/erp/external-refund-event"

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

        // Refund of the same persisted order: rates equal the invoiced rates and taxable + tax equals the refund exactly.
        const query = c().resolve(ContainerRegistrationKeys.QUERY) as any
        const { data: [full] } = await query.graph({ entity: "order", fields: [...ORDER_FIELDS, ...REFUND_TAX_ORDER_FIELDS_EXTRA], filters: { id: order.id } })
        const fils = (v: string) => Math.round(Number(v) * 1000)
        // Invoice: net 8 + 5 + 3 + 2 + 1 = 19.000, VAT 0.800 + 0.100: total 19.900.
        for (const amount of ["3.333", "10.000", "19.900"]) {
          const split = refundTaxLines(full, amount, DELIVERY_SKU) as any
          expect(split.ok).toBe(true)
          expect(split.tax_lines.reduce((s: number, l: any) => s + fils(l.taxable_amount) + fils(l.tax_amount), 0)).toBe(fils(amount))
          expect(split.tax_lines).toHaveLength(5)
          for (const l of split.tax_lines) expect(l.rate).toBe(invoicedRate.get(l.sku))
          if (amount === "19.900") for (const l of split.tax_lines) expect(l.tax_amount).toBe(invoicedRate.get(l.sku) === "10.00" ? (l.sku === DELIVERY_SKU ? "0.100" : "0.800") : "0.000")
        }
      })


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
