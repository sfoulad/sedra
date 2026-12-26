import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { Modules } from "@medusajs/framework/utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { decideApproval, invoke } from "../../src/lib/foulad/pipeline"
import { getSite, updateDraft, draftRevision } from "../../src/lib/foulad/website"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"
import { BUSINESS_MODULE } from "../../src/modules/business"
import "../../src/lib/foulad/capabilities"
import { ALL_SCOPES } from "../../src/lib/foulad/authz"
import { TENANT_MODULE } from "../../src/modules/tenant"

jest.setTimeout(300 * 1000)

/**
 * An approval applies exactly what the person reviewed: a change after the request refuses the approved run and leaves
 * nothing changed. One case per kind of bound content, plus the refusals around it.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("approval content binding", () => {
      const c = () => getContainer() as any
      let t = ""
      let n = 0
      let clientId = ""
      const owner = () => ({ type: "user" as const, id: "user_bind_owner", scopes: "*" as const, platformAdmin: false, memberships: { [t]: "owner" as const } })
      const ai = () => ({ type: "api_client" as const, id: clientId, scopes: "*" as const, platformAdmin: false, memberships: { [t]: "manager" as const } })
      const call = (actor: any, capability: string, input: any = {}): Promise<any> => invoke(c(), actor, { capability, tenant: t, input, idempotency_key: `bind-${++n}-${Date.now()}` }, { channel: "rest" })
      const ok = async (actor: any, capability: string, input: any = {}) => { const r = await call(actor, capability, input); expect(r.error).toBeUndefined(); return r }
      const propose = async (capability: string, input: any = {}) => { const r = await ok(ai(), capability, input); expect(r.status).toBe("pending_approval"); return r.approval_id as string }
      const approve = (id: string): Promise<any> => decideApproval(c(), owner(), id, "approve")
      const refusedAsChanged = async (id: string, reason = "changed_since_request") => {
        const r = await approve(id)
        expect(r.status).toBe("failed")
        expect(r.result.error.details.reason).toBe(reason)
      }
      const gov = () => c().resolve(AGENT_GOVERNANCE_MODULE) as any
      const edit = (title: string) => updateDraft(c(), t, { announcement: { en: title, ar: title } } as any)
      const published = async () => (await getSite(c(), t)).published_version

      beforeEach(async () => {
        t = (await provisionTenant(c(), { handle: `bind-${Date.now()}`, name: "Bind" })).tenant.id
        await (c().resolve(BUSINESS_MODULE) as any).createEntitlementOverrides({ tenant_id: t, key: "features.website_publishing", value: true, reason: "test", granted_by: "test" })
        // The approved run rebuilds the requester from its stored connection, so it has to be a real one.
        const tenants = c().resolve(TENANT_MODULE) as any
        const client = await tenants.createApiClients({ name: `bind ai ${Date.now()}`, kind: "ai_assistant", key_prefix: `b${Date.now()}`, key_hash: "h", scopes: { scopes: ALL_SCOPES } })
        clientId = client.id
        await tenants.createTenantMembers([{ tenant_id: t, actor_type: "api_client", actor_id: clientId, role: "manager" }])
        await edit("first")
      })

      it("website publish: a draft edited after the request is not published; an unchanged one is", async () => {
        const stale = await propose("website.publish")
        await edit("changed")
        const before = await published()
        await refusedAsChanged(stale)
        expect(await published()).toBe(before)
        const fresh = await propose("website.publish")
        expect((await approve(fresh)).status).toBe("executed")
      })

      it("website schedule: a draft edited after the request is not scheduled", async () => {
        const revision = draftRevision((await getSite(c(), t)).draft)
        const id = await propose("website.schedule_publish", { run_at: new Date(Date.now() + 3600_000).toISOString(), if_revision: revision })
        await edit("changed")
        await refusedAsChanged(id)
      })

      it("website publish and schedule: a theme-only change after the request invalidates the approval", async () => {
        const { writeSiteJson, getSite: site } = require("../../src/lib/foulad/website")
        const before = await site(c(), t)
        const publishId = await propose("website.publish")
        const scheduleId = await propose("website.schedule_publish", { run_at: new Date(Date.now() + 3600_000).toISOString(), if_revision: draftRevision(before.draft) })
        await writeSiteJson(c(), before.id, {}, { theme_id: before.theme_id === "classic" ? "sedra" : "classic" })
        expect(draftRevision((await site(c(), t)).draft)).toBe(draftRevision(before.draft))
        await refusedAsChanged(publishId)
        await refusedAsChanged(scheduleId)
        expect(await published()).toBeFalsy()
      })

      it("website republish: a version published after the request needs a new approval", async () => {
        expect((await approve(await propose("website.publish"))).status).toBe("executed")
        expect((await approve(await propose("website.unpublish"))).status).toBe("executed")
        const id = await propose("website.republish")
        await edit("second")
        expect((await approve(await propose("website.publish"))).status).toBe("executed")
        await refusedAsChanged(id)
      })

      it("discarding unpublished changes: asks, and newer edits are kept", async () => {
        expect((await approve(await propose("website.publish"))).status).toBe("executed")
        await edit("mine")
        const id = await propose("website.discard_draft")
        await edit("newer")
        await refusedAsChanged(id)
        expect((await getSite(c(), t)).draft.announcement.en).toBe("newer")
      })

      it("promotion activation: a value changed after the request is not activated", async () => {
        const made = await ok(owner(), "promotions.create", { code: "BIND", type: "percentage", value: 10 })
        const id = made.data.id
        await ok(owner(), "promotions.set_status", { id, status: "inactive" })
        const request = await propose("promotions.set_status", { id, status: "active" })
        await ok(ai(), "promotions.update", { id, value: 90 })
        await refusedAsChanged(request)
        const [p] = await c().resolve(Modules.PROMOTION).listPromotions({ id })
        expect(p.status).toBe("inactive")
      })

      it("product publishing: texts changed after the request are not published", async () => {
        const made = await ok(owner(), "catalog.products.create", { title: "Gahwa", status: "draft", variants: [{ price: 2 }] })
        const id = made.data.id
        const request = await propose("catalog.products.update", { id, status: "published" })
        await ok(ai(), "catalog.products.update", { id, description: "something else" })
        await refusedAsChanged(request)
        expect((await c().resolve(Modules.PRODUCT).retrieveProduct(id)).status).toBe("draft")
      })

      it("a live product's images: an assistant asks, and newer pictures are not overwritten", async () => {
        const url = (n: string) => `https://cdn.example.com/${n}.jpg`
        const made = await ok(owner(), "catalog.products.create", { title: "Lamp", thumbnail: url("a"), images: [url("a")], variants: [{ price: 1 }] })
        const id = made.data.id ?? made.data.product?.id
        const pictures = async () => (await (c().resolve("product") as any).retrieveProduct(id)).thumbnail
        await ok(owner(), "catalog.products.update", { id, status: "published" })
        // The same pictures again change nothing, so they stay direct.
        expect((await ok(ai(), "catalog.products.update", { id, thumbnail: url("a"), images: [url("a")] })).status).toBe("success")
        const stale = await propose("catalog.products.update", { id, thumbnail: url("b") })
        expect(await pictures()).toBe(url("a"))
        await ok(owner(), "catalog.products.update", { id, thumbnail: url("c") })
        await refusedAsChanged(stale)
        expect(await pictures()).toBe(url("c"))
        expect((await approve(await propose("catalog.products.update", { id, images: [url("d")] }))).status).toBe("executed")
      })

      it("product publishing: a price changed or a variant added since the request needs a new approval", async () => {
        const make = async (title: string) => {
          const made = await ok(owner(), "catalog.products.create", { title, status: "draft", variants: [{ price: 7 }] })
          const id = made.data.id ?? made.data.product?.id
          const got = await ok(owner(), "catalog.products.get", { id })
          return { id, variant: (got.data.variants ?? got.data.product.variants)[0].id }
        }
        const lamp = await make("Lamp")
        const publish = await propose("catalog.products.update", { id: lamp.id, status: "published" })
        const price = await propose("catalog.prices.bulk_update", { changes: [{ variant_id: lamp.variant, amount: 1 }] })
        expect((await approve(price)).status).toBe("executed")
        await refusedAsChanged(publish)
        expect((await approve(await propose("catalog.products.update", { id: lamp.id, status: "published" }))).status).toBe("executed")
        const mat = await make("Mat")
        const stale = await propose("catalog.products.update", { id: mat.id, status: "published" })
        await ok(ai(), "catalog.variants.create", { product_id: mat.id, title: "Large", price: 99 })
        await refusedAsChanged(stale)
      })

      it("bulk price change: a price moved after the request is not overwritten", async () => {
        const made = await ok(owner(), "catalog.products.create", { title: "Dates", variants: [{ price: 2 }] })
        const product = await ok(owner(), "catalog.products.get", { id: made.data.id })
        const variant_id = product.data.variants[0].id
        const request = await propose("catalog.prices.bulk_update", { changes: [{ variant_id, amount: 3 }] })
        const moved = await propose("catalog.prices.bulk_update", { changes: [{ variant_id, amount: 4 }] })
        expect((await approve(moved)).status).toBe("executed")
        await refusedAsChanged(request)
      })

      it("delivery option enabling: an option renamed after the request is not enabled", async () => {
        const made = await ok(owner(), "delivery.options.create", { kind: "delivery", name: "Courier", amount: 1 })
        const id = made.data.option.id
        await ok(owner(), "delivery.options.update", { id, enabled: false })
        const request = await propose("delivery.options.update", { id, enabled: true })
        await ok(ai(), "delivery.options.update", { id, name: "Other" })
        await refusedAsChanged(request)
      })

      it("business plan and objective: a later edit refuses the approval", async () => {
        const plan = await ok(ai(), "memory.plans.save", { kind: "plan", title: "Ramadan", summary: "short" })
        const planId = plan.data.plan.id
        const onPlan = await propose("memory.plans.decide", { id: planId, outcome: "approve" })
        await ok(ai(), "memory.plans.save", { id: planId, if_version: plan.data.plan.version, kind: "plan", title: "Ramadan", summary: "rewritten" })
        await refusedAsChanged(onPlan)

        const goal = await ok(ai(), "memory.objectives.save", { title: "Grow" })
        const goalId = goal.data.objective.id
        const onGoal = await propose("memory.objectives.set_status", { id: goalId, status: "active" })
        await ok(ai(), "memory.objectives.save", { id: goalId, if_version: goal.data.objective.version, title: "Shrink" })
        await refusedAsChanged(onGoal)
      })

      it("a request recorded without the reviewed content is refused clearly, not executed", async () => {
        const id = await propose("website.publish")
        await gov().updateApprovalRequests({ id, preview: { next_version: 1, reviewed_state: null } })
        const before = await published()
        await refusedAsChanged(id, "approval_needs_renewal")
        expect(await published()).toBe(before)
      })

      it("an assistant cannot decide its own request, approve through revise, or grant marketing consent", async () => {
        const id = await propose("website.publish")
        await expect(decideApproval(c(), ai(), id, "approve")).rejects.toMatchObject({ code: "forbidden" })
        const revise = await call(ai(), "approvals.revise", { approval_id: id, input: {} })
        expect(revise.ok).toBe(false)
        expect((await gov().listApprovalRequests({ id }))[0].status).toBe("pending")
        const consent = await call(ai(), "customers.relationship.set", { customer_id: "cus_x", marketing_consent: true, reason: "customer_request" })
        expect(consent.error?.code).toBe("invalid_input")
        const channel = await call(owner(), "customers.relationship.set", { customer_id: "cus_x", communication_preferences: { email: true } })
        expect(channel.ok).toBe(false)
      })

      it("publish and discard refuse at the write when the draft differs from the reviewed one", async () => {
        const site = require("../../src/lib/foulad/website")
        const current = await site.getSite(c(), t)
        const stale = { revision: "stale", theme_id: current.theme_id }
        await expect(site.publish(c(), t, "test", undefined, true, { ...stale, reviewed: true })).rejects.toMatchObject({ details: { reason: "changed_since_request" } })
        await site.publish(c(), t, "test")
        await expect(site.discardDraft(c(), t, undefined, stale)).rejects.toMatchObject({ details: { reason: "changed_since_request" } })
        const fresh = await site.getSite(c(), t)
        await expect(site.discardDraft(c(), t, undefined, { revision: site.draftRevision(fresh.draft), theme_id: fresh.theme_id })).resolves.toBeTruthy()
      })

      it("schedule refuses at the write when the theme is no longer the reviewed one", async () => {
        const { schedulePublish } = require("../../src/lib/foulad/theme-store")
        const current = await getSite(c(), t)
        const input = { run_at: new Date(Date.now() + 3600_000).toISOString(), if_revision: draftRevision(current.draft) }
        await expect(schedulePublish(c(), t, "user:test", { ...input, reviewed_theme_id: "other" })).rejects.toMatchObject({ details: { reason: "changed_since_request" } })
        await expect(schedulePublish(c(), t, "user:test", { ...input, reviewed_theme_id: current.theme_id })).resolves.toBeTruthy()
      })
    })
  },
})
