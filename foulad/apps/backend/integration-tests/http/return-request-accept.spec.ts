import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { beginReturnOrderWorkflow, createAndCompleteReturnOrderWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { decideApproval, invoke } from "../../src/lib/foulad/pipeline"
import { listOptions } from "../../src/lib/foulad/capabilities/delivery"
import "../../src/lib/foulad/capabilities"
import { setRootContainer } from "../../src/lib/foulad/root-container"

jest.setTimeout(600 * 1000)

medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    it("accepting a return request opens one receivable return; the receipt is once, by a permitted person of that business", async () => {
      const c = getContainer() as any
      setRootContainer(c)
      const pg = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
      const shop: any = await provisionTenant(c, { handle: "ret-accept", name: "Return Accept", settings: { test_business: true } })
      const other: any = await provisionTenant(c, { handle: "ret-other", name: "Return Other", settings: { test_business: true } })
      const T = shop.tenant.id as string
      const { rows: options } = await pg.raw(`select so.id from shipping_option so join shipping_option_rule r on r.shipping_option_id = so.id and r.deleted_at is null join shipping_option_type t on t.id = so.shipping_option_type_id where r.attribute = 'is_return' and r.value::text = '"true"' and t.code = 'ret-accept-return' and so.deleted_at is null`)
      expect(options).toHaveLength(1)
      expect((await listOptions({ container: c, tenantId: T })).map((o: any) => o.name)).not.toContain("Return")

      let n = 0
      const person = (tenant: string, role: "owner" | "manager") => ({ type: "user" as const, id: `user_${role}_${tenant}`, scopes: "*" as const, platformAdmin: false, memberships: { [tenant]: role } })
      const run = (capability: string, input: any, actor: any = person(T, "owner"), tenant = T, key = `return-accept-test-${++n}`): Promise<any> =>
        invoke(c, actor, { capability, tenant, input, idempotency_key: key }, { channel: "app" })
      const ok = async (p: Promise<any>) => { const r = await p; expect(r.error).toBeUndefined(); return r.data }

      expect((await run("delivery.options.update", { id: options[0].id, name: "Hijack" })).error?.code).toBe("not_found")
      await ok(run("catalog.products.create", { title: "Mug", status: "published", variants: [{ price: 4.995, initial_stock: 5 }] }))
      const { data: [variant] } = await c.resolve("query").graph({ entity: "variant", fields: ["id", "inventory_items.inventory_item_id"] })
      const level = async () => Number((await c.resolve(Modules.INVENTORY).listInventoryLevels({ inventory_item_id: variant.inventory_items[0].inventory_item_id }))[0].stocked_quantity)
      const order = await ok(run("orders.create", { contact: { email: "buyer@example.com" }, items: [{ variant_id: variant.id, quantity: 2 }] }))
      const orderId = order.order_id ?? order.id ?? order.order?.id
      const { rows: [item] } = await pg.raw(`select item_id from order_item where order_id = ? and deleted_at is null limit 1`, [orderId])
      const request = { id: "creq_returnaccept1", kind: "return", reason: "Chipped", status: "requested", at: new Date().toISOString() }
      await pg.raw(`update "order" set metadata = coalesce(metadata, '{}'::jsonb) || ?::jsonb where id = ?`, [JSON.stringify({ customer_requests: [request] }), orderId])
      const decide = (extra: any = {}, actor?: any, tenant?: string) => run("orders.customer_requests.decide", { order_id: orderId, request_id: request.id, decision: "accept", reason: "Accepted", ...extra }, actor, tenant)
      const returns = async () => (await pg.raw(`select id, status from "return" where order_id = ? and deleted_at is null and canceled_at is null`, [orderId])).rows

      // Another business cannot accept it.
      expect((await decide({}, person(other.tenant.id, "owner"), other.tenant.id)).error?.code).toBe("not_found")
      // Nothing fulfilled yet: accepted, no return.
      const early = await ok(decide())
      expect(early).toMatchObject({ status: "accepted", return: null, return_pending_reason: "nothing_returnable" })
      expect(early.return_id).toBeNull()
      expect(await returns()).toHaveLength(0)

      await ok(run("orders.fulfillment.create", { order_id: orderId }))
      const one = (quantity: number) => ({ items: [{ item_id: item.item_id, quantity }] })
      // No units are guessed.
      expect(await ok(decide())).toMatchObject({ return: null, return_pending_reason: "items_required" })
      expect((await decide(one(3))).error?.details?.reason).toBe("return_quantity_exceeds_returnable")
      // An assistant only proposes; approval executes exactly the proposed units.
      const ai = { type: "api_client" as const, id: "apic_ret_accept", scopes: "*" as const, platformAdmin: false, memberships: { [T]: "manager" as const } }
      const proposal: any = await invoke(c, ai, { capability: "orders.customer_requests.decide", tenant: T, input: { order_id: orderId, request_id: request.id, decision: "accept", reason: "Accepted", ...one(2) }, idempotency_key: "return-accept-test-ai-1" }, { channel: "mcp" })
      expect(proposal).toMatchObject({ ok: true, status: "pending_approval" })
      expect(await returns()).toHaveLength(0)
      // A leftover from a stopped run (never confirmed) is discarded, not reused.
      const stale: any = (await beginReturnOrderWorkflow(c).run({ input: { order_id: orderId, metadata: { sedra_customer_request_id: request.id } } as any })).result
      // Two people accept at once: one return.
      const [a, b] = await Promise.all([ok(decide(one(2))), ok(decide(one(2)))])
      expect(a.return.return_id).toBe(b.return.return_id)
      expect(a.return.return_id).not.toBe(stale.return_id)
      expect(await returns()).toEqual([{ id: a.return.return_id, status: "requested" }])
      expect(await decideApproval(c, person(T, "owner"), proposal.approval_id, "approve")).toMatchObject({ status: "executed" })
      expect(await returns()).toEqual([{ id: a.return.return_id, status: "requested" }])
      // The customer hands back one: the wrong return is replaced, only when named.
      expect((await decide(one(1))).error?.details?.reason).toBe("return_already_open")
      const accepted = await ok(decide({ ...one(1), replace_return_id: a.return.return_id }))
      expect(accepted.return).toMatchObject({ status: "requested", items: [{ item_id: item.item_id, quantity: 1 }] })
      expect((await ok(decide())).return.return_id).toBe(accepted.return.return_id)
      expect(await returns()).toEqual([{ id: accepted.return.return_id, status: "requested" }])
      const { rows: log } = await pg.raw(`select 1 from foulad_audit_log where capability = 'orders.return.requested' and tenant_id = ?`, [T])
      expect(log).toHaveLength(2)

      const receipt = { return_id: accepted.return.return_id, lines: [{ item_id: item.item_id, received_quantity: 1, damaged_quantity: 0 }] }
      const before = await level()
      expect((await run("orders.returns.confirm_receipt", receipt, person(T, "manager"))).error?.code).toBe("forbidden")
      expect((await run("orders.returns.confirm_receipt", receipt, person(other.tenant.id, "owner"), other.tenant.id)).error?.code).toBe("not_found")
      expect((await ok(run("orders.returns.confirm_receipt", receipt))).fully_received).toBe(true)
      expect((await run("orders.returns.confirm_receipt", receipt)).error?.details?.reason).toBe("already_received")
      expect(await level()).toBe(before + 1)

      // The shopper already opened a return for one unit: accepting links it and creates no second one.
      const second = await ok(run("orders.create", { contact: { email: "buyer@example.com" }, items: [{ variant_id: variant.id, quantity: 2 }] }))
      const id2 = second.order_id ?? second.id ?? second.order?.id
      await ok(run("orders.fulfillment.create", { order_id: id2 }))
      const { rows: [item2] } = await pg.raw(`select item_id from order_item where order_id = ? and deleted_at is null limit 1`, [id2])
      const [option] = options
      const shopper: any = (await createAndCompleteReturnOrderWorkflow(c).run({ input: { order_id: id2, items: [{ id: item2.item_id, quantity: 1 }], return_shipping: { option_id: option.id } } as any })).result
      const request2 = { ...request, id: "creq_returnaccept2" }
      await pg.raw(`update "order" set metadata = coalesce(metadata, '{}'::jsonb) || ?::jsonb where id = ?`, [JSON.stringify({ customer_requests: [request2] }), id2])
      const decide2 = (extra: any = {}) => run("orders.customer_requests.decide", { order_id: id2, request_id: request2.id, decision: "accept", reason: "Accepted", ...extra })
      const linked = await ok(decide2())
      expect(linked.return.items).toEqual([{ item_id: item2.item_id, quantity: 1 }])
      expect(linked.return.return_id).toBe(shopper.return_id ?? shopper.id ?? linked.return.return_id)
      // And it can be replaced (its return fulfillment is canceled with it).
      const replaced = await ok(decide2({ items: [{ item_id: item2.item_id, quantity: 2 }], replace_return_id: linked.return.return_id }))
      const { rows: live } = await pg.raw(`select id from "return" where order_id = ? and deleted_at is null and canceled_at is null`, [id2])
      expect(live).toEqual([{ id: replaced.return.return_id }])
    })
  },
})
