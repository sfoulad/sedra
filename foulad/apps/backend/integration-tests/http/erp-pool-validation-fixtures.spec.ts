import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createOrderWorkflow } from "@medusajs/medusa/core-flows"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { ERP_MODULE } from "../../src/modules/erp"
import { ensureSynthetic } from "../../src/migration-scripts/erp-pool-validation-businesses"
import { ensureFixtures, FIXTURE } from "../../src/migration-scripts/erp-pool-validation-fixtures"
import { erpBusinessId, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { deliverDue, type Sender } from "../../src/lib/foulad/erp/outbox"
import { emitOrderInvoiced } from "../../src/lib/foulad/erp/emit"
import { verifyPoolRouting } from "../../src/lib/foulad/erp/pool-validation"
import { signInWith } from "../../src/lib/foulad/app-auth"
import { TenantScope } from "../../src/lib/foulad/scope"

jest.setTimeout(240 * 1000)

/**
 * qa-pool-a synthetic fixtures: the product reaches ERP only as qa-pool-a's business, qa-pool-b stays empty, and the restricted
 * identity is seated in qa-pool-a only. Real Postgres; the ERP client is a fake that records the business it is addressed to.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("qa-pool synthetic fixtures", () => {
      const ON = { ...process.env, SEDRA_DISABLE_ERP_SYNC: "", SEDRA_DISABLE_ERP_AUTO_PROVISION: "", SEDRA_QA_POOL_FIXTURES: "1" } as NodeJS.ProcessEnv
      const CFG = { url: "http://erp-gateway.invalid", keyId: "core-test", secret: "not-a-real-secret", timeoutMs: 2000 }
      const c = () => getContainer() as any
      const erp = () => c().resolve(ERP_MODULE) as any
      const pg = () => c().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const tenant = async (handle: string) => (await (c().resolve(TENANT_MODULE) as any).listTenants({ handle }, { take: 1 }))[0]

      const setup = async () => {
        await ensureSynthetic(c(), ON)
        const a = await tenant("qa-pool-a"), b = await tenant("qa-pool-b")
        await setErpProvisioningState(c(), a.id, "ready", { company: "Synthetic Company A" })
        await setErpProvisioningState(c(), b.id, "ready", { company: "Synthetic Company B" })
        return { a, b }
      }

      it("routes the product and an order of qa-pool-a to qa-pool-a's ERP business only; qa-pool-b has no variant and no identity", async () => {
        const { a, b } = await setup()
        const first: any = await ensureFixtures(c(), ON)
        expect(first).toMatchObject({ outcome: "ensured", product: { outcome: "created", price_ok: true }, identity: { outcome: "created", seat: "seated" } })
        const again: any = await ensureFixtures(c(), ON)
        expect(again).toMatchObject({ product: { outcome: "exists" }, identity: { outcome: "exists", seat: "already_seated" } })

        // Product: one variant, BHD 300.000, published, in qa-pool-a only.
        const { data: [p] } = await c().resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "product", fields: ["id", "status", "variants.id", "variants.sku", "variants.prices.amount", "variants.prices.currency_code"], filters: { id: first.product.product_id } })
        expect(p.status).toBe("published")
        expect(p.variants).toHaveLength(1)
        expect(p.variants[0]).toMatchObject({ sku: FIXTURE.sku })
        expect(Number(p.variants[0].prices[0].amount)).toBe(300)
        expect(await TenantScope.tenantOfProduct(c(), p.id)).toBe(a.id)
        expect(await TenantScope.productIds(c(), b.id)).toHaveLength(0)

        // product.upserted exists once, for qa-pool-a's business id.
        const productRows = await erp().listErpOutboxEvents({ type: "product.upserted" }, { take: 20 })
        expect(productRows).toHaveLength(1)
        expect(productRows[0]).toMatchObject({ tenant_id: a.id, erp_business_id: erpBusinessId(a.id) })

        // An order of qa-pool-a: invoiced event goes to qa-pool-a too.
        const sc = (await TenantScope.salesChannelIds(c(), a.id))[0]
        const region = (await c().resolve(Modules.REGION).listRegions({}, { take: 1 }))[0]
        const { result: order } = await createOrderWorkflow(c()).run({ input: { region_id: region.id, sales_channel_id: sc, currency_code: "bhd", status: "pending", items: [{ title: "QA", quantity: 1, unit_price: 300 }] } as any })
        await emitOrderInvoiced(c(), (order as any).id, null, ON)

        const calls: Array<{ business: string; type: string }> = []
        const send: Sender = async (_cfg, business, req) => { calls.push({ business, type: String(req.event.type) }); return { kind: "applied", document: "DOC-1", status: 200, duplicate: false } as any }
        for (let i = 0; i < 4; i++) await deliverDue(c(), { env: ON, config: CFG, send })
        expect(calls.length).toBeGreaterThan(0)
        expect(calls.every((x) => x.business === erpBusinessId(a.id))).toBe(true)
        expect(calls.some((x) => x.business === erpBusinessId(b.id))).toBe(false)
        expect(await erp().listErpOutboxEvents({ tenant_id: b.id }, { take: 5 })).toHaveLength(0)

        // qa-pool-b: no variant, no identity.
        expect(await (c().resolve(TENANT_MODULE) as any).listTenantMembers({ tenant_id: b.id }, { take: 5 })).toHaveLength(0)

        // The read-only verifier agrees, and fails when a row names the other business.
        const ok = await verifyPoolRouting(c())
        expect(ok).toMatchObject({ ok: true, violations: [] })
        expect(ok.lines.find((l) => l.handle === "qa-pool-a")!.outbox_by_type["product.upserted"]).toBe(1)
        await pg().raw(`update foulad_erp_outbox set erp_business_id = ? where tenant_id = ? and type = 'product.upserted'`, [erpBusinessId(b.id), a.id])
        const bad = await verifyPoolRouting(c())
        expect(bad.ok).toBe(false)
        expect(bad.violations.join(" ")).toMatch(/qa-pool-a:outbox_rows_with_foreign_erp_business_id/)
        expect(bad.violations.join(" ")).toMatch(/qa-pool-b:erp_business_id_used_by_other_tenant/)
      })

      it("the QA identity has exactly one seat (manager in qa-pool-a), is not a platform admin, and developer sign-in reaches the same account", async () => {
        const { a } = await setup()
        const r: any = await ensureFixtures(c(), ON)
        const tenants = c().resolve(TENANT_MODULE) as any
        const seats = await tenants.listTenantMembers({ actor_type: "user", actor_id: r.identity.user_id }, { take: 10 })
        expect(seats).toEqual([expect.objectContaining({ tenant_id: a.id, role: "manager" })])
        expect(await tenants.listPlatformAdmins({ user_id: r.identity.user_id })).toHaveLength(0)
        // Developer sign-in (test credential only; this value exists only for this test process).
        process.env.FOULAD_DEV_AUTH_SECRET = "integration-test-only-secret-0123456789"
        try {
          await signInWith(c(), "dev", { secret: process.env.FOULAD_DEV_AUTH_SECRET, email: FIXTURE.identity_email })
        } finally { delete process.env.FOULAD_DEV_AUTH_SECRET }
        const users = await c().resolve(Modules.USER).listUsers({ email: FIXTURE.identity_email }, { take: 5 })
        expect(users.map((u: any) => u.id)).toEqual([r.identity.user_id])
        expect(await tenants.listTenantMembers({ actor_type: "user", actor_id: r.identity.user_id }, { take: 10 })).toHaveLength(1)
      })

      it("the verifier fails (not vacuously passes) when a synthetic business is missing", async () => {
        const r = await verifyPoolRouting(c())
        expect(r.ok).toBe(false)
        expect(r.violations).toEqual(expect.arrayContaining(["qa-pool-a:tenant_missing", "qa-pool-b:tenant_missing"]))
      })
    })
  },
})
