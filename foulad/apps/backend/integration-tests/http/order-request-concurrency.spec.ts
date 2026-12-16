import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { Modules } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { requestOnOrder } from "../../src/lib/foulad/account-center"

jest.setTimeout(180 * 1000)

/**
 * CORE-021: a customer's cancellation request is once-only, also under concurrency, on real Postgres.
 * Before the fix, requestOnOrder read the order's metadata, checked it and wrote it back, so 8 simultaneous requests
 * were all accepted. The fix appends the request with one conditional UPDATE, so exactly one is accepted.
 */
medusaIntegrationTestRunner({
  // Optional local override so a parallel run can use its own database name; CI uses the runner's default.
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("customer order requests under concurrency", () => {
      let orderId: string
      let customerId: string
      let tenantId: string

      beforeEach(async () => {
        const c = getContainer()
        const t = await provisionTenant(c, { handle: "race", name: "Race" })
        tenantId = t.tenant.id
        const [customer] = await c.resolve(Modules.CUSTOMER).createCustomers([{ email: "race-customer@example.com", first_name: "Race" }])
        customerId = customer.id
        const [order] = await c.resolve(Modules.ORDER).createOrders([{
          email: "race-customer@example.com", currency_code: "bhd", customer_id: customerId, sales_channel_id: (t as any).sales_channel_id,
          region_id: (t as any).region_id, status: "pending",
          items: [{ title: "Race item", quantity: 1, unit_price: 2 }],
        } as any])
        orderId = order.id
      })

      it("8 concurrent cancellation requests: exactly 1 accepted, 7 refused, 1 stored", async () => {
        const c = getContainer()
        const N = 8
        const results = await Promise.allSettled(Array.from({ length: N }, (_, i) => requestOnOrder(c, customerId, orderId, "cancel", `concurrent ${i}`, tenantId)))
        const accepted = results.filter((r) => r.status === "fulfilled")
        const refused = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[]
        expect({ accepted: accepted.length, refused: refused.length }).toEqual({ accepted: 1, refused: N - 1 })
        for (const r of refused) expect(r.reason).toMatchObject({ code: "conflict", status: 409 })

        const [order] = await c.resolve(Modules.ORDER).listOrders({ id: orderId }, { select: ["id", "metadata"] })
        const stored = ((order as any).metadata?.customer_requests ?? []).filter((r: any) => r.kind === "cancel")
        expect(stored).toHaveLength(1)
        expect(stored[0].id).toBe((accepted[0] as PromiseFulfilledResult<any>).value.id)

        // A later, sequential repeat is refused too.
        await expect(requestOnOrder(c, customerId, orderId, "cancel", "later", tenantId)).rejects.toMatchObject({ code: "conflict" })
      })

      it("a malformed stored request list is treated as empty, and other metadata keys are kept", async () => {
        const c = getContainer()
        await c.resolve(Modules.ORDER).updateOrders(orderId, { metadata: { customer_requests: { bogus: true }, keep_me: "yes" } } as any)
        const req = await requestOnOrder(c, customerId, orderId, "cancel", "malformed list", tenantId)
        const [order] = await c.resolve(Modules.ORDER).listOrders({ id: orderId }, { select: ["id", "metadata"] })
        const meta = (order as any).metadata
        expect(meta.keep_me).toBe("yes")
        expect(meta.customer_requests).toEqual([expect.objectContaining({ id: req.id, kind: "cancel", status: "requested" })])
      })
    })
  },
})
