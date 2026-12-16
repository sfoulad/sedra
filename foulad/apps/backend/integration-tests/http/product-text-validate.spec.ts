import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { Modules } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { invoke } from "../../src/lib/foulad/pipeline"
import "../../src/lib/foulad/capabilities"

jest.setTimeout(240 * 1000)

/** catalog.products.validate_text: read-only, tenant-scoped, never saves. */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("Product text validation", () => {
      const ctx: Record<string, any> = {}
      let n = 0
      const person = (id: string, role: string, tenantId: string) => ({ type: "user" as const, id, scopes: "*" as const, platformAdmin: false, memberships: { [tenantId]: role as any } })
      const call = (actor: any, tenantId: string, capability: string, input: any) =>
        invoke(getContainer(), actor, { capability, tenant: tenantId, input, idempotency_key: `it-pt-${++n}-${Date.now()}` }, { channel: "app" }) as Promise<any>

      beforeAll(async () => {
        const c = getContainer()
        const a: any = await provisionTenant(c, { handle: `ptshop${Date.now()}`, name: "PT Shop" })
        const b: any = await provisionTenant(c, { handle: `ptother${Date.now()}`, name: "PT Other" })
        ctx.a = a.tenant; ctx.b = b.tenant
        const { result } = await createUsersWorkflow(c).run({ input: { users: [{ email: `own${Date.now()}@pt.bh` }, { email: `view${Date.now()}@pt.bh` }, { email: `oth${Date.now()}@pt.bh` }] } as any })
        ctx.owner = result[0].id; ctx.viewer = result[1].id; ctx.otherOwner = result[2].id
        const created: any = await call(person(ctx.owner, "owner", ctx.a.id), ctx.a.id, "catalog.products.create", { title: "Mug", variants: [{ sku: "PT-MUG", price: 3, initial_stock: 5 }] })
        ctx.productId = created.data.id
        const created2: any = await call(person(ctx.otherOwner, "owner", ctx.b.id), ctx.b.id, "catalog.products.create", { title: "Secret", variants: [{ sku: "PT-SEC", price: 3, initial_stock: 5 }] })
        ctx.otherProduct = created2.data.id
      })

      it("validates, reports changes against the product, and saves nothing", async () => {
        const r = await call(person(ctx.owner, "owner", ctx.a.id), ctx.a.id, "catalog.products.validate_text", { id: ctx.productId, description: "A sturdy ceramic mug that holds 350 ml and survives the dishwasher.", description_ar: "كوب سيراميك متين يتسع لـ 350 مل." })
        expect(r.ok).toBe(true)
        expect(r.data).toMatchObject({ valid: true, product_id: ctx.productId, changes: { description: true, description_ar: true }, normalized_patch: { id: ctx.productId } })
        const [p]: any = await getContainer().resolve(Modules.PRODUCT).listProducts({ id: ctx.productId }, { take: 1 })
        expect(p.description).toBeNull()
        const bad = await call(person(ctx.owner, "owner", ctx.a.id), ctx.a.id, "catalog.products.validate_text", { description: "Hello <script>alert(1)</script> world" })
        expect(bad.ok).toBe(true)
        expect(bad.data).toMatchObject({ valid: false, normalized_patch: null })
        expect(bad.data.issues[0]).toMatchObject({ pointer: "/description", code: "unsafe_markup" })
        // The validated patch is accepted by catalog.products.update.
        const upd = await call(person(ctx.owner, "owner", ctx.a.id), ctx.a.id, "catalog.products.update", r.data.normalized_patch)
        expect(upd.ok).toBe(true)
      })

      it("another business's product is not_found; viewers are refused; strict input", async () => {
        const x = await call(person(ctx.owner, "owner", ctx.a.id), ctx.a.id, "catalog.products.validate_text", { id: ctx.otherProduct, title: "x" })
        expect(x.ok).toBe(false)
        expect(x.error.code).toBe("not_found")
        const v = await call(person(ctx.viewer, "viewer", ctx.a.id), ctx.a.id, "catalog.products.validate_text", { title: "x" })
        expect(v.ok).toBe(false)
        const s = await call(person(ctx.owner, "owner", ctx.a.id), ctx.a.id, "catalog.products.validate_text", { title: "x", extra: 1 })
        expect(s.ok).toBe(false)
      })
    })
  },
})
