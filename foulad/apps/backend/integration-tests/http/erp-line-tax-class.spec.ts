import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createOrderWorkflow } from "@medusajs/medusa/core-flows"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { ERP_MODULE } from "../../src/modules/erp"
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
