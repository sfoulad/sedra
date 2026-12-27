import { beginReceiveReturnWorkflow, beginReturnOrderWorkflow, confirmReturnReceiveWorkflow, confirmReturnRequestWorkflow, dismissItemReturnRequestWorkflow, receiveItemReturnRequestWorkflow, requestItemReturnWorkflow } from "@medusajs/medusa/core-flows"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { cancelOrderFulfillmentWorkflow, createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { ContainerRegistrationKeys, MathBN, Modules } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { invoke } from "../../src/lib/foulad/pipeline"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { ERP_MODULE } from "../../src/modules/erp"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"
import { ensureErpBusiness } from "../../src/lib/foulad/erp/business"
import {
  INVENTORY_EMITTER_ENV, MISORDER_TOLERANCE_MS, MovementConflict, movementId, recordFulfilment, recordReturnReceived, recordFulfilmentCanceled, recordMovement, reconcileMovements, reverseMovement, sweepReturnMovements,
} from "../../src/lib/foulad/erp/inventory-movement"
import * as movementModule from "../../src/lib/foulad/erp/inventory-movement"

jest.setTimeout(240 * 1000)

/**
 * Inventory movement ledger (SEDRA_ERP_INVENTORY_EMITTER, default off) on real Postgres: flag off is a no-op, adjustments, bulk set,
 * fulfilment, cancellation, reversal, concurrency, reconciliation (missing, duplicated, misordered, per variant) and tenant isolation.
 * No ERP gateway is involved: delivery rows are only ever `held`.
 *
 * Golden scenario (docs/contracts/core-inventory-movement-and-accounting-setup.md A8). Starting-ledger baseline: 10 units on hand at
 * 2.000 each (the study lead's steps 2 to 4). Expected values are the study lead's, hand-derived and fixed here, never read from ERP:
 *   sale of 4 units: stock 6 units = inventory 12.000, COGS 8.000.
 *   partial delivery: deliver 1 -> 9 units = 18.000, COGS 2.000; deliver 3 more -> 6 units = 12.000, COGS 8.000.
 * The ledger legs (inventory value, COGS, revenue, VAT, receivable) are ERP's and are pending until ERP confirms the wire names (Q1, Q2)
 * and partial invoicing exists (Q3): see the `it.todo` entries.
 */
/** The process-wide flag is only set by tests that need the capability hooks; tests that call the recorders pass `ON` explicitly, so the (async) event subscriber never races them. */
const GOLDEN = { baselineUnits: 10, unitCost: "2.000", sale: { units: 4, remainingUnits: 6, inventory: "12.000", cogs: "8.000" }, partial: { day1: { units: 1, remaining: 9, inventory: "18.000", cogs: "2.000" }, day3: { units: 3, remaining: 6, inventory: "12.000", cogs: "8.000" } } }
const value = (units: number) => MathBN.mult(units, GOLDEN.unitCost).toNumber().toFixed(3)

medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("Inventory movement ledger", () => {
      const ctx: Record<string, any> = {}
      const c = () => getContainer()
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const ON = { ...process.env, [INVENTORY_EMITTER_ENV]: "1" } as NodeJS.ProcessEnv
      const owner = (tenantId: string) => ({ type: "user" as const, id: ctx.ownerId, scopes: "*" as const, platformAdmin: false, memberships: { [tenantId]: "owner" as const } })
      const call = (capability: string, input: any, extra: any = {}) => invoke(c(), owner(ctx.shop.id), { capability, tenant: ctx.shop.id, input, ...extra }, { channel: "app" }) as Promise<any>
      const moves = async (tenantId = ctx.shop.id) => (await pg().raw(`select * from foulad_erp_inventory_movement where tenant_id = ? and deleted_at is null order by inventory_item_id, location_id, seq`, [tenantId])).rows
      const outbox = async () => (await pg().raw(`select * from foulad_erp_outbox where type in ('inventory.movement', 'order.fulfilled', 'inventory.adjusted', 'inventory.counted', 'inventory.written_off', 'inventory.reversed') and deleted_at is null order by created_at`)).rows
      const level = async (item: string) => Number((await c().resolve(Modules.INVENTORY).listInventoryLevels({ inventory_item_id: item, location_id: ctx.loc }))[0]?.stocked_quantity)
      const flag = (on: boolean) => { if (on) process.env[INVENTORY_EMITTER_ENV] = "1"; else delete process.env[INVENTORY_EMITTER_ENV] }
      const base = (over: any = {}) => ({ tenantId: ctx.shop.id, movementId: `mv_test_${Math.random().toString(36).slice(2, 10)}`, type: "adjustment" as const, reason: "correction" as const, sourceRef: `adj:${Math.random().toString(36).slice(2, 10)}`, inventoryItemId: ctx.coffee.item, locationId: ctx.loc, quantity: 1, ...over })

      async function product(tenant: any, title: string, sku: string, stock: number) {
        const r: any = await invoke(c(), owner(tenant.id), { capability: "catalog.products.create", tenant: tenant.id, input: { title, variants: [{ sku, price: 1.5, initial_stock: stock }] }, idempotency_key: `it-mv-${sku}` }, { channel: "app" })
        expect(r.ok).toBe(true)
        await c().resolve(Modules.PRODUCT).updateProducts(r.data.id, { status: "published" })
        const { data: [p] }: any = await c().resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "product", fields: ["variants.id", "variants.inventory_items.inventory_item_id"], filters: { id: r.data.id } })
        return { variant: p.variants[0].id as string, item: p.variants[0].inventory_items[0].inventory_item_id as string }
      }
      /** An assisted order of `qty` units of the coffee, stock reserved; returns the order id and its line id. */
      async function order(qty: number) {
        const r = await call("orders.create", { contact: { name: "Walk In", phone: "+97333000111" }, items: [{ variant_id: ctx.coffee.variant, quantity: qty }] }, { idempotency_key: `it-mv-order-${Math.random()}` })
        expect(JSON.stringify(r.ok ? null : r.error)).toBe("null")
        const { data: [o] }: any = await c().resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "order", fields: ["id", "items.id"], filters: { id: r.data.order_id } })
        return { id: o.id as string, line: o.items[0].id as string }
      }
      const fulfil = async (o: { id: string; line: string }, qty?: number) => {
        const r = await call("orders.fulfillment.create", { order_id: o.id, ...(qty ? { items: [{ id: o.line, quantity: qty }] } : {}) }, { idempotency_key: `it-mv-ful-${Math.random()}` })
        expect(r.ok).toBe(true)
        return r.data.fulfillment_id as string
      }

      beforeEach(async () => {
        flag(false)
        const shop = await provisionTenant(c(), { handle: "mvshop", name: "Movement Shop", settings: { test_business: true } })
        const other = await provisionTenant(c(), { handle: "mvother", name: "Movement Other", settings: { test_business: true } })
        const { result } = await createUsersWorkflow(c()).run({ input: { users: [{ email: "owner@mvshop.bh" }] } as any })
        ctx.ownerId = result[0].id
        await (c().resolve(TENANT_MODULE) as any).createTenantMembers([{ tenant_id: shop.tenant.id, actor_type: "user", actor_id: ctx.ownerId, role: "owner" }])
        ctx.shop = shop.tenant
        ctx.other = other.tenant
        ctx.coffee = await product(shop.tenant, "Coffee", "QH-1", GOLDEN.baselineUnits)
        ctx.mug = await product(shop.tenant, "Mug", "MUG-1", 5)
        const [lvl] = await c().resolve(Modules.INVENTORY).listInventoryLevels({ inventory_item_id: ctx.coffee.item })
        ctx.loc = lvl.location_id
      })
      afterAll(() => flag(false))

      const ledger = (tenantId = ctx.shop.id) => ensureErpBusiness(c(), tenantId, { booksStartAt: new Date(Date.now() - 864e5) })

      it("flag off: every entry point is a no-op and stock behaves exactly as before", async () => {
        await ledger()
        const set = await call("inventory.levels.set", { variant_id: ctx.coffee.variant, location_id: ctx.loc, adjust_by: 3 }, { idempotency_key: "it-mv-off-1" })
        expect(set.data).toEqual({ variant_id: ctx.coffee.variant, location_id: ctx.loc, previous: 10, stocked_quantity: 13 })
        const bulk = await call("inventory.levels.bulk_set", { rows: [{ sku: "MUG-1", stocked_quantity: 9 }] }, { idempotency_key: "it-mv-off-2" })
        expect(bulk.data.counts).toEqual({ rows: 1, updated: 1, created_levels: 0, unchanged: 0 })
        const o = await order(4)
        const f = await fulfil(o)
        expect(await recordFulfilment(c(), o.id, f)).toEqual({ created: 0, existing: 0, skipped: "disabled" })
        expect(await recordFulfilmentCanceled(c(), o.id, f)).toMatchObject({ reversed: 0, skipped: "disabled" })
        expect((await recordMovement(c(), base())).status).toBe("disabled")
        expect(await moves()).toHaveLength(0)
        expect(await outbox()).toHaveLength(0)
        expect(await level(ctx.coffee.item)).toBe(9)
      })

      it("flag off: the module exposes no update or delete path for a movement", () => {
        expect(Object.keys(movementModule).filter((k) => /update|delete|remove|edit|set[A-Z]/.test(k))).toEqual([])
      })

      it("flag on without a ledger records nothing and creates no ledger", async () => {
        flag(true)
        await call("inventory.levels.set", { variant_id: ctx.coffee.variant, location_id: ctx.loc, adjust_by: 1 }, { idempotency_key: "it-mv-noledger" })
        expect(await moves()).toHaveLength(0)
        expect(await (c().resolve(ERP_MODULE) as any).listErpBusinesses({ tenant_id: ctx.shop.id })).toHaveLength(0)
      })

      it("records a set and a bulk set with before, after, sequence and a held outbox row; replays add nothing", async () => {
        await ledger()
        flag(true)
        await call("inventory.levels.set", { variant_id: ctx.coffee.variant, location_id: ctx.loc, stocked_quantity: 15, note: "delivery from supplier" }, { idempotency_key: "it-mv-set-1" })
        await call("inventory.levels.set", { variant_id: ctx.coffee.variant, location_id: ctx.loc, stocked_quantity: 15 }, { idempotency_key: "it-mv-set-2" }) // unchanged: no movement
        await call("inventory.levels.bulk_set", { rows: [{ sku: "QH-1", adjust_by: -2 }, { sku: "MUG-1", stocked_quantity: 8 }] }, { idempotency_key: "it-mv-bulk-1" })
        await call("inventory.levels.bulk_set", { rows: [{ sku: "QH-1", adjust_by: -2 }, { sku: "MUG-1", stocked_quantity: 8 }] }, { idempotency_key: "it-mv-bulk-1" }) // replay
        const m = await moves()
        const coffee = m.filter((r: any) => r.inventory_item_id === ctx.coffee.item)
        expect(coffee.map((r: any) => [Number(r.seq), Number(r.quantity), Number(r.stock_before), Number(r.stock_after), r.type])).toEqual([[1, 5, 10, 15, "adjustment"], [2, -2, 15, 13, "adjustment"]])
        expect(coffee[0]).toMatchObject({ note: "delivery from supplier", reason: "correction", actor_type: "user", tenant_id: ctx.shop.id })
        expect(m.filter((r: any) => r.inventory_item_id === ctx.mug.item).map((r: any) => Number(r.quantity))).toEqual([3])
        expect(await level(ctx.coffee.item)).toBe(13)
        const ob = await outbox()
        expect(ob).toHaveLength(3)
        expect(ob.every((r: any) => r.status === "held" && r.type === "inventory.adjusted" && r.last_error_reason === "erp_not_deployed" && r.payload.event_id === r.event_id && r.payload.sku)).toBe(true)
        expect(ob.map((r: any) => r.event_id).sort()).toEqual(m.map((r: any) => r.movement_id).sort())
        expect(ob.find((r: any) => r.event_id === coffee[1].movement_id).depends_on).toEqual([coffee[0].movement_id])
      })

      it("is idempotent and concurrency safe: parallel records of one id make one row, parallel distinct ids get distinct sequence numbers", async () => {
        await ledger()
        const same = base({ movementId: "mv_same_id_0001", sourceRef: "adj:same" })
        const rs = await Promise.all(Array.from({ length: 6 }, () => recordMovement(c(), same, ON)))
        expect(rs.filter((r) => r.status === "created")).toHaveLength(1)
        expect((await moves()).filter((r: any) => r.movement_id === "mv_same_id_0001")).toHaveLength(1)
        await Promise.all(Array.from({ length: 8 }, (_, i) => recordMovement(c(), base({ movementId: `mv_par_${i}_00001`, sourceRef: `adj:par${i}`, quantity: i + 1 }), ON)))
        const seqs = (await moves()).map((r: any) => Number(r.seq))
        expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9])
        await expect(recordMovement(c(), { ...same, quantity: 99 }, ON)).rejects.toThrow(MovementConflict)
        const dupSource = await recordMovement(c(), base({ movementId: "mv_other_id_0001", sourceRef: "adj:same" }), ON)
        expect(dupSource.status).toBe("exists") // one original per source
      })

      it("a reversal is a new opposite movement, once; a reversal cannot be reversed; nothing is edited", async () => {
        await ledger()
        const a: any = await recordMovement(c(), base({ movementId: "mv_rev_orig_001", sourceRef: "adj:r1", quantity: -3 }), ON)
        const r1: any = await reverseMovement(c(), a.row, { type: "system", id: null }, ON)
        const r2: any = await reverseMovement(c(), a.row, { type: "system", id: null }, ON)
        expect(r1.status).toBe("created")
        expect(r2.status).toBe("exists")
        expect(r1.row).toMatchObject({ movement_id: "rev_mv_rev_orig_001", quantity: 3, reverses: "mv_rev_orig_001", reason: "reversal" })
        await expect(reverseMovement(c(), r1.row, undefined, ON)).rejects.toThrow(MovementConflict)
        const rows = await moves()
        expect(rows.map((r: any) => Number(r.quantity))).toEqual([-3, 3])
        expect(Number(rows[0].quantity)).toBe(-3)
      })

      it("golden single step: fulfilling 4 of the 10 baseline units records one sale of -4; replay and cancellation behave", async () => {
        await ledger()
        const o = await order(GOLDEN.sale.units)
        const f = await fulfil(o)
        const first = await recordFulfilment(c(), o.id, f, ON)
        await recordFulfilment(c(), o.id, f, ON) // event bus redelivery
        const m = await moves()
        expect(m).toHaveLength(1)
        expect(m[0]).toMatchObject({ type: "sale", reason: "fulfilment", source_ref: f, inventory_item_id: ctx.coffee.item, location_id: ctx.loc, movement_id: `mv_ful_${f}_${ctx.coffee.item}_${ctx.loc}`.length <= 96 ? `mv_ful_${f}_${ctx.coffee.item}_${ctx.loc}` : m[0].movement_id })
        expect(Number(m[0].quantity)).toBe(-GOLDEN.sale.units)
        expect(first.created + (await moves()).length).toBeGreaterThanOrEqual(1)
        const remaining = await level(ctx.coffee.item)
        expect(remaining).toBe(GOLDEN.sale.remainingUnits)
        expect(value(remaining)).toBe(GOLDEN.sale.inventory) // 6 units * 2.000 = 12.000
        expect(value(-Number(m[0].quantity))).toBe(GOLDEN.sale.cogs) // 4 units * 2.000 = 8.000
        expect((await outbox()).map((r: any) => [r.type, r.status])).toEqual([["order.fulfilled", "held"]])

        // Cancelling the fulfilment restores stock in Medusa and records one reversing movement, once.
        await cancelOrderFulfillmentWorkflow(c()).run({ input: { order_id: o.id, fulfillment_id: f } as any })
        const rev = await recordFulfilmentCanceled(c(), o.id, f, ON)
        await recordFulfilmentCanceled(c(), o.id, f, ON)
        expect(rev).toMatchObject({ reversed: 1, none: false })
        const after = await moves()
        expect(after.map((r: any) => Number(r.quantity))).toEqual([-GOLDEN.sale.units, GOLDEN.sale.units])
        expect(after[1]).toMatchObject({ reverses: after[0].movement_id, reason: "reversal" })
        expect(await level(ctx.coffee.item)).toBe(GOLDEN.baselineUnits)
      })

      it("golden partial delivery: 1 then 3 units are two sales with exact running quantities", async () => {
        await ledger()
        const o = await order(4)
        const f1 = await fulfil(o, GOLDEN.partial.day1.units)
        await recordFulfilment(c(), o.id, f1, ON)
        expect(await level(ctx.coffee.item)).toBe(GOLDEN.partial.day1.remaining)
        expect(value(await level(ctx.coffee.item))).toBe(GOLDEN.partial.day1.inventory) // 18.000 in the study lead's table includes the 10 baseline units valued 20.000; here 9 units
        const f2 = await fulfil(o, GOLDEN.partial.day3.units)
        await recordFulfilment(c(), o.id, f2, ON)
        const m = (await moves()).filter((r: any) => r.type === "sale")
        expect(m.map((r: any) => [Number(r.seq), Number(r.quantity), r.source_ref])).toEqual([[1, -1, f1], [2, -3, f2]])
        expect(await level(ctx.coffee.item)).toBe(GOLDEN.partial.day3.remaining)
        expect(value(await level(ctx.coffee.item))).toBe(GOLDEN.partial.day3.inventory)
        expect(value(m.reduce((s: number, r: any) => s - Number(r.quantity), 0))).toBe(GOLDEN.partial.day3.cogs)
        const ob = await outbox()
        expect(ob.find((r: any) => r.event_id === m[1].movement_id).depends_on).toEqual([m[0].movement_id])
      })

      it("reconciliation: dry run reports missing, misordered, chain breaks and gaps per variant and changes nothing; apply repairs only what is missing", async () => {
        await ledger()
        const o = await order(2)
        const f1 = await fulfil(o, 1)
        await recordFulfilment(c(), o.id, f1, ON)
        // f2 is never recorded: the process-wide flag stays off in this test, so the event subscriber cannot race the explicit calls.
        const f2 = await fulfil(o, 1)
        const a: any = await recordMovement(c(), base({ inventoryItemId: ctx.mug.item, movementId: "mv_chain_a_0001", sourceRef: "adj:ca", quantity: 5, stockBefore: 5, stockAfter: 10 }), ON)
        await recordMovement(c(), base({ inventoryItemId: ctx.mug.item, movementId: "mv_chain_b_0001", sourceRef: "adj:cb", quantity: 3, stockBefore: 12, stockAfter: 15, effectiveAt: new Date(Date.now() - 36e5) }), ON) // chain break (10 vs 12) and earlier than its predecessor
        expect(a.status).toBe("created")
        await pg().raw(`delete from foulad_erp_outbox where event_id = 'mv_chain_b_0001'`) // test-only: a lost outbox row
        await pg().raw(`update foulad_erp_inventory_movement set seq = 4 where movement_id = 'mv_chain_b_0001'`) // test-only: a gap

        const before = (await moves()).length
        const dry = await reconcileMovements(c(), { tenantId: ctx.shop.id }, ON)
        expect(dry).toMatchObject({ dry_run: true, movements: before, series: 2, missing: { fulfilments: 1, outbox_rows: 1, chain_breaks: 1, seq_gaps: 1, reversal_originals: 0 }, duplicated: { sources: 0, reversals: 0 }, misordered: 1, applied: { movements_created: 0, outbox_rows_created: 0 } })
        expect(dry.samples.fulfilments[0].fulfillment_id).toBe(f2)
        expect((await moves()).length).toBe(before)

        const applied = await reconcileMovements(c(), { tenantId: ctx.shop.id, dryRun: false }, ON)
        expect(applied.applied).toEqual({ movements_created: 1, outbox_rows_created: 1 })
        const again = await reconcileMovements(c(), { tenantId: ctx.shop.id }, ON)
        expect(again.missing).toMatchObject({ fulfilments: 0, outbox_rows: 0, chain_breaks: 1, seq_gaps: 1 }) // anomalies are reported, never rewritten
      })

      it("kit components and two lines of one item: one movement per inventory item, equal to what Medusa took off the level", async () => {
        await ledger()
        const inv: any = c().resolve(Modules.INVENTORY)
        const [itemB] = await inv.createInventoryItems([{ sku: "KIT-B" }])
        await inv.createInventoryLevels([{ inventory_item_id: itemB.id, location_id: ctx.loc, stocked_quantity: 20 }])
        await (c().resolve(ContainerRegistrationKeys.LINK) as any).create({ [Modules.PRODUCT]: { variant_id: ctx.coffee.variant }, [Modules.INVENTORY]: { inventory_item_id: itemB.id }, data: { required_quantity: 2 } })
        const o = await order(3)
        const f = await fulfil(o)
        expect((await recordFulfilment(c(), o.id, f, ON)).created).toBe(2)
        const m = await moves()
        const byItem = Object.fromEntries(m.map((r: any) => [r.inventory_item_id, Number(r.quantity)]))
        // Medusa takes ordered quantity times required_quantity off each component: A 3 x 1, B 3 x 2. The movement equals it.
        expect(byItem).toEqual({ [ctx.coffee.item]: -3, [itemB.id]: -6 })
        expect(await level(ctx.coffee.item)).toBe(GOLDEN.baselineUnits - 3)
        const [lb] = await inv.listInventoryLevels({ inventory_item_id: itemB.id, location_id: ctx.loc })
        expect(Number(lb.stocked_quantity)).toBe(20 - 6)
      })

      it("two order lines of the same item fold into one movement (no silent undercount, no conflict)", async () => {
        await ledger()
        const r = await call("orders.create", { contact: { name: "Walk In", phone: "+97333000112" }, items: [{ variant_id: ctx.coffee.variant, quantity: 2 }, { variant_id: ctx.coffee.variant, quantity: 1 }] }, { idempotency_key: `it-mv-two-${Math.random()}` })
        expect(JSON.stringify(r.ok ? null : r.error)).toBe("null")
        const f = await fulfil({ id: r.data.order_id, line: "" })
        const res = await recordFulfilment(c(), r.data.order_id, f, ON)
        expect(res.skipped).toBeUndefined()
        const m = await moves()
        expect(m).toHaveLength(1)
        expect(Number(m[0].quantity)).toBe(-(GOLDEN.baselineUnits - (await level(ctx.coffee.item))))
        expect(Number(m[0].quantity)).toBe(-3)
      })

      it("a permanent conflict is held visibly (failed audit, no throw, so the event bus does not retry forever)", async () => {
        await ledger()
        const o = await order(2)
        const f = await fulfil(o)
        await recordMovement(c(), base({ movementId: movementId("mv_ful", f, ctx.coffee.item, ctx.loc), type: "sale", reason: "fulfilment", sourceRef: "other-source", quantity: -9 }), ON)
        const res = await recordFulfilment(c(), o.id, f, ON)
        expect(res.skipped).toBe("movement_conflict")
        const audits = await (c().resolve(AGENT_GOVERNANCE_MODULE) as any).listAuditLogs({ tenant_id: ctx.shop.id, capability: "inventory.movement_record", status: "failed" })
        expect(audits).toHaveLength(1)
        expect(audits[0].result_summary.reason).toMatch(/different facts/)
        expect((await moves()).map((r: any) => Number(r.quantity))).toEqual([-9]) // nothing was changed
      })

      it("the module service has no way to update, delete, soft-delete, restore or create a movement", async () => {
        await ledger()
        const a: any = await recordMovement(c(), base({ movementId: "mv_blocked_0001" }), ON)
        const svc: any = c().resolve(ERP_MODULE)
        for (const name of ["updateErpInventoryMovements", "deleteErpInventoryMovements", "softDeleteErpInventoryMovements", "restoreErpInventoryMovements", "createErpInventoryMovements"]) {
          await expect(svc[name]({ id: a.row.id })).rejects.toThrow(/insert-only/)
        }
        expect(await moves()).toHaveLength(1)
        expect(Number((await moves())[0].quantity)).toBe(1)
      })

      it("the chain check counts sale and return rows, so a break is not masked, and checks stock_after = stock_before + quantity", async () => {
        await ledger()
        await recordMovement(c(), base({ movementId: "mv_cc_adj_00001", sourceRef: "adj:c1", quantity: 5, stockBefore: 10, stockAfter: 15 }), ON)
        await recordMovement(c(), base({ movementId: "mv_cc_sale_0001", sourceRef: "ful_x", type: "sale", reason: "fulfilment", quantity: -4 }), ON) // no levels recorded
        await recordMovement(c(), base({ movementId: "mv_cc_adj_00002", sourceRef: "adj:c2", quantity: 1, stockBefore: 11, stockAfter: 12 }), ON) // 15 - 4 = 11: consistent
        expect((await reconcileMovements(c(), { tenantId: ctx.shop.id }, ON)).missing.chain_breaks).toBe(0)
        await recordMovement(c(), base({ movementId: "mv_cc_adj_00003", sourceRef: "adj:c3", quantity: 1, stockBefore: 14, stockAfter: 15 }), ON) // 12 expected: break
        await recordMovement(c(), base({ movementId: "mv_cc_adj_00004", sourceRef: "adj:c4", quantity: 2, stockBefore: 15, stockAfter: 99 }), ON) // arithmetic break
        const rep = await reconcileMovements(c(), { tenantId: ctx.shop.id }, ON)
        expect(rep.missing.chain_breaks).toBe(2)
        expect(rep.samples.chain_breaks.map((x: any) => [x.movement_id, x.kind])).toEqual([["mv_cc_adj_00003", "continuity"], ["mv_cc_adj_00004", "arithmetic"]])
      })

      it("misordered uses the latest time in the series with a tolerance: non-adjacent is caught, small skew and reversals are not", async () => {
        await ledger()
        const t0 = Date.now()
        const at = (ms: number) => new Date(t0 + ms)
        await recordMovement(c(), base({ movementId: "mv_mo_a_000001", sourceRef: "adj:ma", effectiveAt: at(10 * 60_000) }), ON)
        await recordMovement(c(), base({ movementId: "mv_mo_b_000001", sourceRef: "adj:mb", effectiveAt: at(5 * 60_000) }), ON) // earlier than A: misordered
        await recordMovement(c(), base({ movementId: "mv_mo_c_000001", sourceRef: "adj:mc", effectiveAt: at(7 * 60_000) }), ON) // earlier than A, later than B: misordered (not adjacent to A)
        await recordMovement(c(), base({ movementId: "mv_mo_d_000001", sourceRef: "adj:md", effectiveAt: at(10 * 60_000 - MISORDER_TOLERANCE_MS / 2) }), ON) // within tolerance
        const a: any = await recordMovement(c(), base({ movementId: "mv_mo_e_000001", sourceRef: "adj:me", effectiveAt: at(11 * 60_000) }), ON)
        await reverseMovement(c(), a.row, undefined, ON) // dated when recorded
        const rep = await reconcileMovements(c(), { tenantId: ctx.shop.id }, ON)
        expect(rep.misordered).toBe(2)
        expect(rep.samples.misordered.map((x: any) => x.movement_id)).toEqual(["mv_mo_b_000001", "mv_mo_c_000001"])
      })

      it("reconciliation pages through a series with the same result, and a repaired outbox row depends on the previous movement", async () => {
        await ledger()
        for (let i = 1; i <= 7; i++) await recordMovement(c(), base({ movementId: `mv_pg_${i}_00001`, sourceRef: `adj:pg${i}`, quantity: i, stockBefore: (i * (i - 1)) / 2, stockAfter: (i * (i + 1)) / 2 }), ON)
        await recordMovement(c(), base({ inventoryItemId: ctx.mug.item, movementId: "mv_pg_mug_0001", sourceRef: "adj:pgm" }), ON)
        const whole = await reconcileMovements(c(), { tenantId: ctx.shop.id }, ON)
        const paged = await reconcileMovements(c(), { tenantId: ctx.shop.id, pageSize: 3 }, ON)
        expect(paged).toEqual(whole)
        expect(whole).toMatchObject({ movements: 8, series: 2, missing: { chain_breaks: 0, seq_gaps: 0, outbox_rows: 0 } })
        await pg().raw(`delete from foulad_erp_outbox where event_id in ('mv_pg_3_00001', 'mv_pg_mug_0001')`)
        const fixed = await reconcileMovements(c(), { tenantId: ctx.shop.id, dryRun: false, pageSize: 3 }, ON)
        expect(fixed.applied.outbox_rows_created).toBe(2)
        const rows = (await pg().raw(`select event_id, depends_on from foulad_erp_outbox where event_id in ('mv_pg_3_00001', 'mv_pg_mug_0001')`)).rows
        expect(rows.find((r: any) => r.event_id === "mv_pg_3_00001").depends_on).toEqual(["mv_pg_2_00001"])
        expect(rows.find((r: any) => r.event_id === "mv_pg_mug_0001").depends_on).toEqual([])
      })

      it("the database refuses a second original for one source and a second chain position", async () => {
        await ledger()
        await recordMovement(c(), base({ movementId: "mv_idx_first_001", sourceRef: "adj:idx" }), ON)
        const ins = (id: string, seq: number, src: string) => pg().raw(
          `insert into foulad_erp_inventory_movement (id, movement_id, tenant_id, type, reason, source_ref, inventory_item_id, location_id, quantity, effective_at, seq, created_at, updated_at) values (?, ?, ?, 'adjustment', 'other', ?, ?, ?, 1, now(), ?, now(), now())`,
          [`erpm_${id}`, id, ctx.shop.id, src, ctx.coffee.item, ctx.loc, seq])
        await expect(ins("mv_idx_second_01", 2, "adj:idx")).rejects.toThrow()
        await expect(ins("mv_idx_third_001", 1, "adj:other")).rejects.toThrow()
      })

      it("tenant isolation: another business's movements are never seen or recorded under this business", async () => {
        await ledger()
        await ledger(ctx.other.id)
        const o2 = await recordMovement(c(), base({ tenantId: ctx.other.id, movementId: "mv_other_biz_001", sourceRef: "adj:ob" }), ON)
        expect(o2.status).toBe("created")
        expect(await moves()).toHaveLength(0)
        const rep = await reconcileMovements(c(), { tenantId: ctx.shop.id }, ON)
        expect(rep.movements).toBe(0)
        expect((await moves(ctx.other.id))).toHaveLength(1)
      })

      it.todo("ERP legs, pending ERP confirmation of the wire names (Q1, Q2): delivered Delivery Note, inventory 12.000 and COGS 8.000 from ERP, compared with the constants above")
      it.todo("partial delivery invoice legs (days 2 and 4: revenue 15.000, VAT 1.500, receivable 16.500; cumulative 20.000, 2.000, 22.000), pending partial invoices (Q3)")
      it("the sweep records a received return whose movement was lost (order lock timeout), once; flag off does nothing", async () => {
        await ledger()
        const o = await order(2)
        await fulfil(o)
        await recordMovement(c(), base(), ON) // the business's ledger has started
        const { result: change }: any = await beginReturnOrderWorkflow(c()).run({ input: { order_id: o.id, location_id: ctx.loc } })
        const returnId = change.return_id as string
        await requestItemReturnWorkflow(c()).run({ input: { return_id: returnId, items: [{ id: o.line, quantity: 2 }] } })
        await confirmReturnRequestWorkflow(c()).run({ input: { return_id: returnId } })
        const step = async () => {
          await beginReceiveReturnWorkflow(c()).run({ input: { return_id: returnId } })
          await receiveItemReturnRequestWorkflow(c()).run({ input: { return_id: returnId, items: [{ id: o.line, quantity: 1 }] } })
          await confirmReturnReceiveWorkflow(c()).run({ input: { return_id: returnId } })
        }
        const returned = async () => (await moves()).filter((m: any) => m.type === "return").map((m: any) => Number(m.quantity))
        const since = new Date(Date.now() - 864e5)
        await step()
        expect(await sweepReturnMovements(c(), ctx.shop.id, since, 200, process.env)).toEqual({ created: 0, errors: 0 })
        expect(await returned()).toEqual([])
        expect((await sweepReturnMovements(c(), ctx.other.id, since, 200, ON)).created).toBe(0)
        expect((await sweepReturnMovements(c(), ctx.shop.id, since, 200, ON)).created).toBe(1)
        expect((await sweepReturnMovements(c(), ctx.shop.id, since, 200, ON)).created).toBe(0)
        await step() // a second lost step of the same return
        expect((await sweepReturnMovements(c(), ctx.shop.id, since, 200, ON)).created).toBe(1)
        expect(await returned()).toEqual([1, 1])
      })

      it("a return received in steps records one movement per restocked step, equal to what Medusa put back; damaged units none", async () => {
        await ledger()
        const o = await order(4)
        await fulfil(o)
        const before = await level(ctx.coffee.item)
        const { result: change }: any = await beginReturnOrderWorkflow(c()).run({ input: { order_id: o.id, location_id: ctx.loc } })
        const returnId = change.return_id as string
        await requestItemReturnWorkflow(c()).run({ input: { return_id: returnId, items: [{ id: o.line, quantity: 4 }] } })
        await confirmReturnRequestWorkflow(c()).run({ input: { return_id: returnId } })
        const step = async (quantity: number, damaged = false) => {
          await beginReceiveReturnWorkflow(c()).run({ input: { return_id: returnId } })
          await (damaged ? dismissItemReturnRequestWorkflow : receiveItemReturnRequestWorkflow)(c()).run({ input: { return_id: returnId, items: [{ id: o.line, quantity }] } })
          await confirmReturnReceiveWorkflow(c()).run({ input: { return_id: returnId } })
        }
        const returned = async () => (await moves()).filter((m: any) => m.type === "return").map((m: any) => Number(m.quantity))
        const record = () => recordReturnReceived(c(), o.id, returnId, ON)
        await step(1)
        expect(await record()).toEqual({ created: 1 })
        await step(1) // the same quantity again: received_quantity holds only this step
        await Promise.all([record(), record()])
        expect(await returned()).toEqual([1, 1])
        await step(1, true) // damaged: Medusa does not restock it
        expect(await record()).toEqual({ created: 0 })
        await step(1)
        expect(await record()).toEqual({ created: 1 })
        expect(await record()).toEqual({ created: 0 })
        expect(await returned()).toEqual([1, 1, 1])
        expect((await level(ctx.coffee.item)) - before).toBe(3)
      })
    })
  },
})
