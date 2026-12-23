import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { ERP_MODULE } from "../../src/modules/erp"
import { ensureErpBusiness, setErpProvisioningState } from "../../src/lib/foulad/erp/business"
import { assignPlan } from "../../src/lib/foulad/plans"
import { BUSINESS_MODULE } from "../../src/modules/business"
import { resetQuoteSupportCache } from "../../src/lib/foulad/erp/quotations"

jest.setTimeout(240 * 1000)

/**
 * Quotations (finance.quotations.*) over the app API on real Postgres. No ERP gateway is configured and none is called:
 * the outbox holds the queued events. Covers the empty state, the 409 on writes, the queued flow on an ERP-active test
 * business, the contract refusals, the manager gate and isolation between businesses.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("quotations (finance.quotations.*, ERP-backed, Beta)", () => {
      const H = (token: string, extra: any = {}) => ({ headers: { authorization: `Bearer ${token}`, ...extra }, validateStatus: () => true })
      let n = 0
      const key = () => ({ "idempotency-key": `it-quo-${++n}-${Date.now()}` })
      const body = (over: any = {}) => ({ customer_name: "Walk-in Co", valid_until: "2099-01-31", lines: [{ description: "Consulting", qty: 2, price: "10.500" }], ...over })
      const saved: Record<string, string | undefined> = {}
      let tok: Record<string, string>
      let erpTenant: any
      let plain: any
      let other: any

      beforeAll(() => { saved.sync = process.env.SEDRA_ERP_SYNC; saved.dis = process.env.SEDRA_DISABLE_ERP_SYNC })
      afterAll(() => {
        for (const [k, v] of [["SEDRA_ERP_SYNC", saved.sync], ["SEDRA_DISABLE_ERP_SYNC", saved.dis]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
      })

      beforeEach(async () => {
        process.env.SEDRA_ERP_SYNC = "1"
        delete process.env.SEDRA_DISABLE_ERP_SYNC
        resetQuoteSupportCache()
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        const mk = async (handle: string, flagged: boolean) => {
          const r = await provisionTenant(c, { handle, name: handle, currency_code: "bhd" } as any)
          if (flagged) await tenants.updateTenants({ id: r.tenant.id, settings: { ...(r.tenant.settings ?? {}), test_business: true } })
          return r
        }
        erpTenant = await mk("quo-erp", true)
        plain = await mk("quo-plain", false)
        other = await mk("quo-other", true)
        // The plan includes quotations for the ERP and the other test business; "quo-plain" has the plan too, so its 409 is the ERP reason and not the plan.
        await (c.resolve(BUSINESS_MODULE) as any).createPlans({ code: "quo-plan", name: "quo-plan", version: 1, status: "active", classification: "commercial", entitlements: { modules: {}, features: { erp_accounting: true, quotations: true }, limits: {} }, prices: null, is_default: false })
        for (const t of [erpTenant, plain, other]) await assignPlan(c, t.tenant.id, "quo-plan")
        await ensureErpBusiness(c, erpTenant.tenant.id)
        await setErpProvisioningState(c, erpTenant.tenant.id, "ready")
        const user = async (email: string) => ((await createUsersWorkflow(c).run({ input: { users: [{ email }] } as any })).result as any)[0].id as string
        const mgr = await user("quo-manager@example.test")
        const op = await user("quo-operator@example.test")
        const stranger = await user("quo-stranger@example.test")
        const viewer = await user("quo-viewer@example.test")
        await tenants.createTenantMembers([
          { tenant_id: erpTenant.tenant.id, actor_type: "user", actor_id: viewer, role: "viewer" },
          { tenant_id: erpTenant.tenant.id, actor_type: "user", actor_id: mgr, role: "manager" },
          { tenant_id: erpTenant.tenant.id, actor_type: "user", actor_id: op, role: "operator" },
          { tenant_id: plain.tenant.id, actor_type: "user", actor_id: mgr, role: "manager" },
          { tenant_id: other.tenant.id, actor_type: "user", actor_id: stranger, role: "manager" },
        ])
        tok = { mgr: (await issueSession(c, mgr, "email")).access_token, op: (await issueSession(c, op, "email")).access_token, stranger: (await issueSession(c, stranger, "email")).access_token, viewer: (await issueSession(c, viewer, "email")).access_token }
      })

      it("a business without an active ERP binding: reads are the 200 empty state, writes are 409 erp_not_active", async () => {
        const base = "/sedra/app/businesses/quo-plain/finance/quotations"
        const list = await api.get(base, H(tok.mgr))
        expect(list.status).toBe(200)
        expect(list.data).toMatchObject({ available: false, reason: "erp_not_active", status: "beta", items: [], has_more: false })
        const get = await api.get(`${base}/quo_00000000000000000000`, H(tok.mgr))
        expect(get.status).toBe(200)
        expect(get.data).toMatchObject({ available: false, reason: "erp_not_active" })
        const w = await api.post(base, body(), H(tok.mgr, key()))
        expect(w.status).toBe(409)
        expect(JSON.stringify(w.data)).toContain("erp_not_active")
        expect(await (getContainer().resolve(ERP_MODULE) as any).listErpOutboxEvents({ tenant_id: plain.tenant.id }, { take: 10 })).toHaveLength(0)
      })

      it("an ERP-active test business: a draft is queued with the typed fields only, never a total", async () => {
        const base = "/sedra/app/businesses/quo-erp/finance/quotations"
        const made = await api.post(base, body({ notes: "Thanks" }), H(tok.mgr, key()))
        expect(made.status).toBe(200)
        const id = made.data.quotation?.id ?? made.data.id
        expect(id).toMatch(/^quo_[0-9a-f]{20}$/)

        const rows = await (getContainer().resolve(ERP_MODULE) as any).listErpOutboxEvents({ tenant_id: erpTenant.tenant.id, type: "quotation.upserted" }, { take: 10 })
        expect(rows).toHaveLength(1)
        expect(rows[0]).toMatchObject({ source_id: id, event_id: `${id}:v1`, status: "pending" })
        const ev = rows[0].payload?.event ?? rows[0].payload
        const text = JSON.stringify(ev)
        expect(text).toContain("10.5")
        expect(text).not.toMatch(/total|vat|net_amount|grand/i)

        const list = await api.get(base, H(tok.mgr))
        expect(list.status).toBe(200)
        expect(list.data.available).not.toBe(false)
        expect(JSON.stringify(list.data)).toContain(id)
        const got = await api.get(`${base}/${id}`, H(tok.mgr))
        expect(got.status).toBe(200)
        expect(JSON.stringify(got.data)).toContain(id)

        // Edit as the next version of the same draft.
        const upd = await api.patch(`${base}/${id}`, body({ lines: [{ description: "Consulting", qty: 3, price: "10.500" }] }), H(tok.mgr, key()))
        expect(upd.status).toBe(200)
        const rows2 = await (getContainer().resolve(ERP_MODULE) as any).listErpOutboxEvents({ tenant_id: erpTenant.tenant.id, type: "quotation.upserted" }, { take: 10 })
        expect(rows2.map((r: any) => r.event_id).sort()).toEqual([`${id}:v1`, `${id}:v2`])
      })

      it("refuses what the contract refuses and stores nothing", async () => {
        const base = "/sedra/app/businesses/quo-erp/finance/quotations"
        const bad = await api.post(base, body({ lines: [{ description: "x", qty: 1, price: "1.0005" }] }), H(tok.mgr, key()))
        expect(bad.status).toBe(400)
        const none = await api.post(base, body({ lines: [] }), H(tok.mgr, key()))
        expect(none.status).toBe(400)
        const foreign = await api.post(base, body({ customer_name: undefined, customer_id: "cus_does_not_exist" }), H(tok.mgr, key()))
        expect([400, 404]).toContain(foreign.status)
        expect(await (getContainer().resolve(ERP_MODULE) as any).listErpOutboxEvents({ tenant_id: erpTenant.tenant.id }, { take: 10 })).toHaveLength(0)
      })

      it("permissions and isolation: operators may prepare quotations (quotations.manage), viewers are refused, another business sees nothing", async () => {
        const base = "/sedra/app/businesses/quo-erp/finance/quotations"
        const made = await api.post(base, body(), H(tok.mgr, key()))
        expect(made.status).toBe(200)
        const id = made.data.quotation?.id ?? made.data.id

        expect((await api.get(base, H(tok.op))).status).toBe(200)
        expect((await api.post(base, body(), H(tok.op, key()))).status).toBe(200)
        expect((await api.get(base, H(tok.viewer))).status).toBe(403)
        expect((await api.post(base, body(), H(tok.viewer, key()))).status).toBe(403)

        // A manager of a different business is not a member here.
        expect([403, 404]).toContain((await api.get(base, H(tok.stranger))).status)
        expect([403, 404]).toContain((await api.post(`${base}/${id}/send`, {}, H(tok.stranger, key()))).status)

        // The same id under the other business is not found (never leaks).
        const mine = await api.get(`/sedra/app/businesses/quo-other/finance/quotations`, H(tok.stranger))
        expect(mine.status).toBe(200)
        expect(JSON.stringify(mine.data)).not.toContain(id)
        const cross = await api.get(`/sedra/app/businesses/quo-other/finance/quotations/${id}`, H(tok.stranger))
        expect(JSON.stringify(cross.data)).not.toContain(`"id":"${id}"`)
        expect(cross.status === 404 || cross.data.available === false).toBe(true)
      })

      it("a step id already sent with other content is refused with idempotency_conflict and the stored row is never rewritten", async () => {
        const base = "/sedra/app/businesses/quo-erp/finance/quotations"
        const made = await api.post(base, body(), H(tok.mgr, key()))
        expect(made.status).toBe(200)
        const id = made.data.quotation?.id ?? made.data.id
        const erp: any = getContainer().resolve(ERP_MODULE)
        const [up] = await erp.listErpOutboxEvents({ tenant_id: erpTenant.tenant.id, type: "quotation.upserted", source_id: id }, { take: 1 })
        // The quotation was sent (the ERP applied it): the send row stands, then it is marked lost once and that row is applied.
        await erp.createErpOutboxEvents({ tenant_id: erpTenant.tenant.id, type: "quotation.sent", event_id: `${id}:sent:v1`, source_id: id, status: "applied", payload: { type: "quotation.sent", event_id: `${id}:sent:v1`, quotation_id: id, version: 1 }, depends_on: [up.event_id], erp_business_id: up.erp_business_id, next_attempt_at: new Date() })
        const first = await api.post(`${base}/${id}/lost`, { reason: "Price too high" }, H(tok.mgr, key()))
        expect(first.status).toBe(200)
        const [lost] = await erp.listErpOutboxEvents({ tenant_id: erpTenant.tenant.id, type: "quotation.lost", source_id: id }, { take: 1 })
        await erp.updateErpOutboxEvents({ id: lost.id, status: "sent" })
        const second = await api.post(`${base}/${id}/lost`, { reason: "A different reason" }, H(tok.mgr, key()))
        expect(second.status).toBe(409)
        expect(JSON.stringify(second.data)).toContain("idempotency_conflict")
        const [after] = await erp.listErpOutboxEvents({ tenant_id: erpTenant.tenant.id, type: "quotation.lost", source_id: id }, { take: 5 })
        expect(after.payload?.event?.reason ?? after.payload?.reason).toBe("Price too high")
      })

      it("the legacy /foulad/app path serves the same routes", async () => {
        const r = await api.get("/foulad/app/businesses/quo-plain/finance/quotations", H(tok.mgr))
        expect(r.status).toBe(200)
        expect(r.data.reason).toBe("erp_not_active")
      })
    })
  },
})
