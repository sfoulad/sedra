import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { invoke } from "../../src/lib/foulad/pipeline"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"

jest.setTimeout(240 * 1000)

/**
 * Bulk stock updates on real Postgres: inventory.levels.bulk_set (dry run, all-or-nothing apply, reserved stock,
 * idempotency, one audit row per batch, tenant isolation) and the Sedra app CSV routes (export, import preview,
 * apply with the preview token, replay, Arabic CSV, role and business checks).
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("Inventory bulk update", () => {
      const ctx: Record<string, any> = {}
      const H = (token: string) => ({ headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
      const owner = (tenantId: string) => ({ type: "user" as const, id: ctx.ownerId, scopes: "*" as const, platformAdmin: false, memberships: { [tenantId]: "owner" as const } })

      async function user(email: string) {
        const { result } = await createUsersWorkflow(getContainer()).run({ input: { users: [{ email }] } as any })
        return result[0].id as string
      }
      async function product(tenant: any, title: string, sku: string, stock: number) {
        const r: any = await invoke(getContainer(), owner(tenant.id), { capability: "catalog.products.create", tenant: tenant.id, input: { title, variants: [{ sku, price: 1.5, initial_stock: stock }] }, idempotency_key: `it-bulk-${sku}` }, { channel: "app" })
        expect(r.ok).toBe(true)
        const { data: [p] }: any = await getContainer().resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "product", fields: ["variants.id", "variants.inventory_items.inventory_item_id"], filters: { id: r.data.id } })
        return { variant: p.variants[0].id as string, item: p.variants[0].inventory_items[0].inventory_item_id as string }
      }
      const stocked = async (item: string, location: string) => {
        const [l] = await getContainer().resolve(Modules.INVENTORY).listInventoryLevels({ inventory_item_id: item, location_id: location })
        return l ? Number(l.stocked_quantity) : null
      }
      const bulk = (tenantId: string, input: any, extra: any = {}) => invoke(getContainer(), owner(tenantId), { capability: "inventory.levels.bulk_set", tenant: tenantId, input, ...extra }, { channel: "app" }) as Promise<any>

      beforeEach(async () => {
        const c = getContainer()
        const shop = await provisionTenant(c, { handle: "bulkshop", name: "Bulk Shop", settings: { test_business: true } })
        const other = await provisionTenant(c, { handle: "bulkother", name: "Bulk Other", settings: { test_business: true } })
        ctx.ownerId = await user("owner@bulkshop.bh")
        ctx.viewerId = await user("viewer@bulkshop.bh")
        await (c.resolve(TENANT_MODULE) as any).createTenantMembers([
          { tenant_id: shop.tenant.id, actor_type: "user", actor_id: ctx.ownerId, role: "owner" },
          { tenant_id: shop.tenant.id, actor_type: "user", actor_id: ctx.viewerId, role: "viewer" },
        ])
        ctx.shop = shop.tenant
        ctx.other = other.tenant
        ctx.coffee = await product(shop.tenant, "قهوة عربية", "QH-1", 10)
        ctx.mug = await product(shop.tenant, "Mug", "MUG-1", 2)
        ctx.foreign = await product(other.tenant, "Other lamp", "OTH-1", 9)
        const [lvl] = await c.resolve(Modules.INVENTORY).listInventoryLevels({ inventory_item_id: ctx.coffee.item })
        ctx.loc = lvl.location_id
        ctx.tOwner = (await issueSession(c, ctx.ownerId, "email")).access_token
        ctx.tViewer = (await issueSession(c, ctx.viewerId, "email")).access_token
      })

      it("dry run previews per row and changes nothing; apply writes the batch with one audit row and replays", async () => {
        const input = { rows: [{ sku: "QH-1", stocked_quantity: 25 }, { variant_id: ctx.mug.variant, adjust_by: 3 }] }
        const dry = await bulk(ctx.shop.id, input, { dry_run: true })
        expect(dry.status).toBe("dry_run")
        expect(dry.data.preview).toMatchObject({ valid: true, default_location_id: ctx.loc, counts: { rows: 2, changes: 2, errors: 0 } })
        expect(dry.data.preview.rows.map((r: any) => [r.before, r.after])).toEqual([[10, 25], [2, 5]])
        expect(await stocked(ctx.coffee.item, ctx.loc)).toBe(10)

        const ok = await bulk(ctx.shop.id, input, { idempotency_key: "it-bulk-apply-1" })
        expect(ok).toMatchObject({ ok: true, status: "success", data: { applied: true, counts: { rows: 2, updated: 2, created_levels: 0, unchanged: 0 } } })
        expect(await stocked(ctx.coffee.item, ctx.loc)).toBe(25)
        expect(await stocked(ctx.mug.item, ctx.loc)).toBe(5)

        const again = await bulk(ctx.shop.id, input, { idempotency_key: "it-bulk-apply-1" })
        expect(again.status).toBe("replayed")
        expect(await stocked(ctx.mug.item, ctx.loc)).toBe(5) // adjust_by not applied twice

        const audits = await (getContainer().resolve(AGENT_GOVERNANCE_MODULE) as any).listAuditLogs({ tenant_id: ctx.shop.id, capability: "inventory.levels.bulk_set", status: "success" })
        expect(audits).toHaveLength(1)
        expect(audits[0].result_summary.counts).toEqual({ rows: 2, updated: 2, created_levels: 0, unchanged: 0 })
      })

      it("two concurrent applies with the same idempotency key apply adjust_by once (review B1)", async () => {
        const input = { rows: [{ sku: "QH-1", adjust_by: 5 }] }
        const [a, b] = await Promise.all([bulk(ctx.shop.id, input, { idempotency_key: "it-bulk-race-1" }), bulk(ctx.shop.id, input, { idempotency_key: "it-bulk-race-1" })])
        expect(await stocked(ctx.coffee.item, ctx.loc)).toBe(15)
        const outcomes = [a, b].map((r: any) => (r.ok ? r.status : r.error.details?.reason)).sort()
        expect(outcomes).toEqual(expect.arrayContaining(["success"]))
        expect(outcomes.filter((o) => o === "success")).toHaveLength(1)
        for (const o of outcomes.filter((x) => x !== "success")) expect(["already_applied", "replayed"]).toContain(o)
        const again = await bulk(ctx.shop.id, input, { idempotency_key: "it-bulk-race-1" })
        expect(again.ok ? again.status : again.error.details.reason).toMatch(/replayed|already_applied/)
        expect(await stocked(ctx.coffee.item, ctx.loc)).toBe(15)
      })

      it("an oversold item can be restocked even while still below reserved", async () => {
        await getContainer().resolve(Modules.INVENTORY).createReservationItems([{ inventory_item_id: ctx.mug.item, location_id: ctx.loc, quantity: 2 }])
        await getContainer().resolve(Modules.INVENTORY).updateInventoryLevels([{ inventory_item_id: ctx.mug.item, location_id: ctx.loc, stocked_quantity: 1 }])
        const up = await bulk(ctx.shop.id, { rows: [{ sku: "MUG-1", adjust_by: 0 }, { sku: "QH-1", stocked_quantity: 10 }] }, { dry_run: true })
        expect(up.data.preview.rows.map((r: any) => r.status)).toEqual(["unchanged", "unchanged"])
        expect((await bulk(ctx.shop.id, { rows: [{ sku: "MUG-1", stocked_quantity: 1 }] }, { idempotency_key: "it-bulk-oversold-1" })).ok).toBe(true)
      })

      it("is all or nothing, refuses stock below reserved, and never reaches another business", async () => {
        await getContainer().resolve(Modules.INVENTORY).createReservationItems([{ inventory_item_id: ctx.coffee.item, location_id: ctx.loc, quantity: 4 }])
        const r = await bulk(ctx.shop.id, { rows: [{ sku: "MUG-1", stocked_quantity: 50 }, { sku: "QH-1", stocked_quantity: 3 }, { sku: "OTH-1", stocked_quantity: 1 }, { variant_id: ctx.foreign.variant, stocked_quantity: 1 }] }, { idempotency_key: "it-bulk-bad-1" })
        expect(r.ok).toBe(false)
        expect(r.error).toMatchObject({ code: "invalid_input", details: { reason: "bulk_rows_invalid", counts: { rows: 4, errors: 3 } } })
        expect(r.error.details.errors.map((e: any) => [e.row, e.reason])).toEqual([[2, "below_reserved"], [3, "variant_not_found"], [4, "variant_not_found"]])
        expect(r.error.user_message.ar).toBeTruthy()
        expect(await stocked(ctx.mug.item, ctx.loc)).toBe(2)
        expect(JSON.stringify(r)).not.toContain("Other lamp")
        const otherLoc = await bulk(ctx.shop.id, { rows: [{ sku: "MUG-1", stocked_quantity: 1 }], default_location_id: "sloc_not_mine" }, { idempotency_key: "it-bulk-bad-2" })
        expect(otherLoc.error.code).toBe("not_found")
      })

      it("CSV round trip through the app: export, preview with Arabic text, apply with the token, replay", async () => {
        const exp = await api.get(`/sedra/app/businesses/${ctx.shop.handle}/inventory/export`, H(ctx.tOwner))
        expect(exp.status).toBe(200)
        expect(exp.headers["content-type"]).toMatch(/text\/csv/)
        expect(exp.headers["cache-control"]).toMatch(/no-store/)
        const csv: string = exp.data
        expect(csv).toContain("قهوة عربية")
        expect(csv).not.toContain("OTH-1")

        // Edit the exported file: set coffee to ١٥ (Arabic-Indic digits) and keep the mug row unchanged.
        const edited = csv.replace(/(QH-1,[^\r\n]*?,)10(,\d+,\d+\r\n)/, "$1١٥$2")
        const prev = await api.post(`/sedra/app/businesses/${ctx.shop.handle}/inventory/import`, { csv: edited }, H(ctx.tOwner))
        expect(prev.status).toBe(200)
        expect(prev.data).toMatchObject({ status: "preview", valid: true, counts: { rows: 2, changes: 1, unchanged: 1, errors: 0 } })
        expect(prev.data.preview_token).toMatch(/^invp_/)
        expect(await stocked(ctx.coffee.item, ctx.loc)).toBe(10)

        const viewer = await api.post(`/sedra/app/businesses/${ctx.shop.handle}/inventory/import`, { preview_token: prev.data.preview_token }, H(ctx.tViewer))
        expect(viewer.status).toBe(409) // bound to the person who previewed it
        const applied = await api.post(`/sedra/app/businesses/${ctx.shop.handle}/inventory/import`, { preview_token: prev.data.preview_token }, H(ctx.tOwner))
        expect(applied.status).toBe(200)
        expect(applied.data).toMatchObject({ status: "applied", applied: true, counts: { rows: 2, updated: 1, unchanged: 1 } })
        expect(await stocked(ctx.coffee.item, ctx.loc)).toBe(15)
        const replay = await api.post(`/sedra/app/businesses/${ctx.shop.handle}/inventory/import`, { preview_token: prev.data.preview_token }, H(ctx.tOwner))
        expect(replay.data.status).toBe("replayed")

        // Two concurrent applies of one new preview (adjust): applied once, the other call gets the first result.
        const prev2 = await api.post(`/sedra/app/businesses/${ctx.shop.handle}/inventory/import`, { csv: "sku,adjust\nQH-1,5\n" }, H(ctx.tOwner))
        expect(prev2.data.valid).toBe(true)
        const both = await Promise.all([1, 2].map(() => api.post(`/sedra/app/businesses/${ctx.shop.handle}/inventory/import`, { preview_token: prev2.data.preview_token }, H(ctx.tOwner))))
        expect(both.map((r) => r.status)).toEqual([200, 200])
        expect(both.map((r) => r.data.status).sort()).toEqual(["applied", "replayed"])
        expect(await stocked(ctx.coffee.item, ctx.loc)).toBe(20)
      })

      it("CSV preview reports row errors by line and gives no token; file and role limits apply", async () => {
        const url = `/sedra/app/businesses/${ctx.shop.handle}/inventory/import`
        const prev = await api.post(url, { csv: "رمز المنتج,الكمية\nQH-1,abc\nOTH-1,3\nMUG-1,4\n" }, H(ctx.tOwner))
        expect(prev.status).toBe(200)
        expect(prev.data).toMatchObject({ valid: false, preview_token: null, counts: { rows: 3, errors: 2, changes: 1 } })
        expect(prev.data.errors.map((e: any) => [e.line, e.reason])).toEqual([[2, "invalid_quantity"], [3, "variant_not_found"]])

        const missing = await api.post(url, { csv: "name,price\nx,1\n" }, H(ctx.tOwner))
        expect([missing.status, missing.data.error.details.reason]).toEqual([400, "csv_missing_columns"])
        const bad = await api.post(url, { csv_base64: Buffer.from([0x73, 0x6b, 0x75, 0xff]).toString("base64") }, H(ctx.tOwner))
        expect(bad.data.error.details.reason).toBe("csv_not_utf8")
        const viewer = await api.post(url, { csv: "sku,quantity\nMUG-1,4\n" }, H(ctx.tViewer))
        expect(viewer.status).toBe(403)
        // Even when no row parses, a viewer is refused (no preview of a file it may not import).
        const viewerBad = await api.post(url, { csv: "sku,quantity\nMUG-1,abc\n" }, H(ctx.tViewer))
        expect(viewerBad.status).toBe(403)
        const foreign = await api.post(`/sedra/app/businesses/${ctx.other.handle}/inventory/import`, { csv: "sku,quantity\nOTH-1,4\n" }, H(ctx.tOwner))
        expect(foreign.status).toBe(403)
        expect(await stocked(ctx.mug.item, ctx.loc)).toBe(2)
      })
    })
  },
})
