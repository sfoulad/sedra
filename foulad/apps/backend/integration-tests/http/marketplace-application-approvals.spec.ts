import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { decideApproval } from "../../src/lib/foulad/pipeline"
import "../../src/lib/foulad/capabilities"
import { fileParticipationApproval, openParticipationApprovals, setParticipationStatus } from "../../src/lib/foulad/participation"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { MARKETPLACE_MODULE } from "../../src/modules/marketplace"
import { BUSINESS_MODULE } from "../../src/modules/business"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"
import { syncMarketplaceModule } from "../../src/lib/foulad/business-modules"

jest.setTimeout(240 * 1000)

/** A marketplace application waits in the Approvals list; approving admits the business, rejecting rejects it. */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("marketplace applications in approvals", () => {
      const admin = { type: "user" as const, id: "user_it_admin", scopes: "*" as const, platformAdmin: true, memberships: {} }
      let mktId: string
      let n = 0

      beforeAll(async () => {
        const c = getContainer()
        const t = await provisionTenant(c, { handle: "aprmkt", name: "Approval Market", settings: { test_business: true } } as any)
        mktId = t.tenant.id
        await (c.resolve(TENANT_MODULE) as any).updateTenants({ id: mktId, mode: "marketplace", settings: { test_business: true, accepting_vendors: true } })
        await (c.resolve(BUSINESS_MODULE) as any).createEntitlementOverrides({ tenant_id: mktId, key: "modules.marketplace", value: true, reason: "integration test", granted_by: "system:test" })
        await syncMarketplaceModule(c, mktId, "marketplace")
      })

      const apply = async () => {
        const c = getContainer()
        const m = await provisionTenant(c, { handle: `aprmer${++n}`, name: `Applicant ${n}`, settings: { test_business: true } } as any)
        const p = await (c.resolve(MARKETPLACE_MODULE) as any).createMarketplaceParticipations({ marketplace_tenant_id: mktId, merchant_tenant_id: m.tenant.id, status: "pending", requested_by: "user:user_it_owner", commission_rate: 12 })
        const apr = await fileParticipationApproval(c, p)
        return { p, apr }
      }
      const statusOf = async (id: string) => (await (getContainer().resolve(MARKETPLACE_MODULE) as any).retrieveMarketplaceParticipation(id)).status
      const approvalStatus = async (id: string) => (await (getContainer().resolve(AGENT_GOVERNANCE_MODULE) as any).listApprovalRequests({ id }, { take: 1 }))[0].status

      it("files one approval per application on the marketplace, and approving admits the business at its rate", async () => {
        const { p, apr } = await apply()
        expect(apr).toMatchObject({ tenant_id: mktId, capability: "marketplace.participants.approve", status: "pending", input: { participation_id: p.id } })
        expect((await fileParticipationApproval(getContainer(), p)).id).toBe(apr.id) // idempotent
        const r: any = await decideApproval(getContainer(), admin, apr.id, "approve")
        expect(r.status).toBe("executed")
        expect(await statusOf(p.id)).toBe("approved")
        const after = await (getContainer().resolve(MARKETPLACE_MODULE) as any).retrieveMarketplaceParticipation(p.id)
        expect(Number(after.commission_rate)).toBe(12)
        expect(after.decided_by).toBe("user:user_it_admin")
      })

      it("rejecting the approval rejects the application", async () => {
        const { p, apr } = await apply()
        const r: any = await decideApproval(getContainer(), admin, apr.id, "reject", "Not a fit")
        expect(r.status).toBe("rejected")
        expect(await statusOf(p.id)).toBe("rejected")
        expect(await approvalStatus(apr.id)).toBe("rejected")
      })

      it("the real marketplace reject hook is idempotent: run again, sequentially and concurrently, it changes nothing and never throws", async () => {
        const { getCapability } = require("../../src/lib/foulad/registry")
        const hook = getCapability("marketplace.participants.approve").onReject
        const { p, apr } = await apply()
        await decideApproval(getContainer(), admin, apr.id, "reject", "Not a fit")
        const before = await (getContainer().resolve(MARKETPLACE_MODULE) as any).retrieveMarketplaceParticipation(p.id)
        await hook(getContainer(), admin, { participation_id: p.id }, "Not a fit")
        await Promise.all([hook(getContainer(), admin, { participation_id: p.id }, "Not a fit"), hook(getContainer(), admin, { participation_id: p.id }, "Not a fit")])
        const after = await (getContainer().resolve(MARKETPLACE_MODULE) as any).retrieveMarketplaceParticipation(p.id)
        expect(after.status).toBe("rejected")
        expect(after.decided_at).toEqual(before.decided_at)
        // Two hooks racing on a still-pending application: one decides, the other tolerates it.
        const second = await apply()
        await expect(Promise.all([hook(getContainer(), admin, { participation_id: second.p.id }, null), hook(getContainer(), admin, { participation_id: second.p.id }, null)])).resolves.toBeDefined()
        expect(await statusOf(second.p.id)).toBe("rejected")
      })

      it("withdrawing the application closes its approval", async () => {
        const { p, apr } = await apply()
        const owner = { type: "user" as const, id: "user_it_owner", scopes: "*" as const, platformAdmin: false, memberships: { [p.merchant_tenant_id]: "owner" as const } }
        await setParticipationStatus(getContainer(), owner, p.id, "withdrawn")
        expect(await approvalStatus(apr.id)).toBe("expired")
        expect(await openParticipationApprovals(getContainer(), p)).toEqual([])
        await expect(decideApproval(getContainer(), admin, apr.id, "approve")).rejects.toThrow(/already expired/)
      })
    })
  },
})
