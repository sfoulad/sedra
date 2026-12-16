import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { generateSecret } from "../../src/lib/foulad/keys"
import { ALL_SCOPES } from "../../src/lib/foulad/authz"
import { hashId } from "../../src/lib/foulad/qa-metrics-audit"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"
import { APP_ACCESS_MODULE } from "../../src/modules/app-access"
import qaBusinessFlags, { QA_SEDRA_APP_1, applyQaBusinessFlags } from "../../src/migration-scripts/qa-business-flags"
import qaSellerApplicationsWithdraw, { CUTOFF, withdrawQaSellerApplications } from "../../src/migration-scripts/qa-seller-applications-withdraw"
import realBusinessQaExposureReport from "../../src/migration-scripts/real-business-qa-exposure-report"

jest.setTimeout(240 * 1000)

/** Owner-approved QA fixes (2026-11-30): QA flags, withdrawal of QA seller applications, read-only real-business report. */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("Owner-approved QA fixes", () => {
      const svc = () => getContainer().resolve(TENANT_MODULE) as any
      const gov = () => getContainer().resolve(AGENT_GOVERNANCE_MODULE) as any
      const access = () => getContainer().resolve(APP_ACCESS_MODULE) as any
      const pg = () => getContainer().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      async function user(email: string, metadata?: any) {
        const { result } = await createUsersWorkflow(getContainer()).run({ input: { users: [{ email, ...(metadata ? { metadata } : {}) }] } as any })
        return result[0].id as string
      }
      async function flag(t: any) {
        return svc().updateTenants({ id: t.id, settings: { ...(t.settings ?? {}), test_business: true } })
      }
      const capture = () => {
        const lines: string[] = []
        const logger = { info: (m: string) => lines.push(m), warn: (m: string) => lines.push(`WARN ${m}`), error: (m: string) => lines.push(`ERROR ${m}`) }
        const c = getContainer()
        return { lines, container: { resolve: (k: string) => (k === "logger" ? logger : c.resolve(k)) } as any }
      }
      const tenantSnapshot = async () => (await pg().raw(`select id, handle, status, mode, name, settings, updated_at from foulad_tenant order by id`)).rows
      const auditSnapshot = async () => (await pg().raw(`select id, capability, status, actor_id, updated_at, deleted_at from foulad_audit_log order by id`)).rows

      it("A: flags qa-sedra-app-1 (exact id and handle) and the unflagged permanent fixtures; nothing else; idempotent", async () => {
        const c = getContainer()
        const app1 = await svc().createTenants({ id: QA_SEDRA_APP_1.id, handle: "qa-sedra-app-1", name: "QA app 1", status: "suspended", settings: { test_business: false, keep: "me" } })
        expect(app1.id).toBe(QA_SEDRA_APP_1.id)
        const shop = (await provisionTenant(c, { handle: "qa-shop", name: "QA Shop" })).tenant
        const market = (await provisionTenant(c, { handle: "qa-market", name: "QA Market" })).tenant
        await flag(market)
        const real = (await provisionTenant(c, { handle: "noqat", name: "Real one" })).tenant
        await provisionTenant(c, { handle: "qa-other", name: "Other" })
        const before = await tenantSnapshot()
        const auditBefore = await auditSnapshot()

        const { lines, container } = capture()
        await qaBusinessFlags({ container })
        expect(lines).toHaveLength(1)
        expect(lines[0]).toMatch(/^\[sedra\] QA business flags/)
        expect(lines[0]).not.toMatch(/ten_[0-9A-Z]{6}/)
        const r = JSON.parse(lines[0].slice(lines[0].indexOf("{")))
        expect(r.results).toEqual([
          { handle: "qa-sedra-app-1", tenant_hash: "4b6849aa4b54", outcome: "flagged" },
          { handle: "qa-shop", tenant_hash: hashId(shop.id), outcome: "flagged" },
          { handle: "qa-market", tenant_hash: hashId(market.id), outcome: "already_flagged" },
        ])
        expect(r.unflagged_qa_handles.count).toBe(1) // qa-other: not approved, left alone and reported

        const after = await tenantSnapshot()
        const [a1] = after.filter((t: any) => t.id === app1.id)
        expect(a1.status).toBe("suspended") // never reactivated
        expect(a1.settings).toEqual({ test_business: true, keep: "me" })
        const untouched = (rows: any[]) => rows.filter((t: any) => ![app1.id, shop.id].includes(t.id))
        expect(untouched(after)).toEqual(untouched(before))
        expect(after.find((t: any) => t.id === real.id).settings?.test_business).not.toBe(true)
        const { settings: s1, updated_at: _u1, ...shopAfter } = after.find((t: any) => t.id === shop.id)
        const { settings: s0, updated_at: _u0, ...shopBefore } = before.find((t: any) => t.id === shop.id)
        expect(shopAfter).toEqual(shopBefore)
        expect(s1).toEqual({ ...(s0 ?? {}), test_business: true })

        const auditAfter = await auditSnapshot()
        for (const row of auditBefore) expect(auditAfter).toContainEqual(row)
        const added = auditAfter.filter((x: any) => !auditBefore.some((y: any) => y.id === x.id))
        expect(added.map((x: any) => x.capability)).toEqual(["admin.tenants.test_business", "admin.tenants.test_business"])

        // Idempotent.
        const again = await applyQaBusinessFlags(c)
        expect(again.changed).toBe(0)
        expect(await tenantSnapshot()).toEqual(after)
        expect(await auditSnapshot()).toEqual(auditAfter)
      })

      it("A: the flag and its audit row commit together: a failing audit insert leaves the business unflagged", async () => {
        const c = getContainer()
        const shop = (await provisionTenant(c, { handle: "qa-shop", name: "QA Shop" })).tenant
        const before = await tenantSnapshot()
        const auditBefore = await auditSnapshot()
        const r = await applyQaBusinessFlags(c, [{ handle: "qa-shop" }], { insertAudit: async () => { throw Object.assign(new Error("audit down"), { code: "AUDIT_DOWN" }) } })
        expect(r.results).toEqual([{ handle: "qa-shop", outcome: "refused", reason: "error:AUDIT_DOWN" }])
        expect(r.changed).toBe(0)
        expect(await tenantSnapshot()).toEqual(before)
        expect((await tenantSnapshot()).find((t: any) => t.id === shop.id).settings?.test_business).not.toBe(true)
        expect(await auditSnapshot()).toEqual(auditBefore)
        // A later (manual) re-run applies it.
        expect((await applyQaBusinessFlags(c, [{ handle: "qa-shop" }])).changed).toBe(1)
      })

      it("A: changes nothing for qa-sedra-app-1 when the handle and the pinned id do not name the same row", async () => {
        const c = getContainer()
        const impostor = (await provisionTenant(c, { handle: "qa-sedra-app-1", name: "Different row" })).tenant
        const before = await tenantSnapshot()
        const auditBefore = await auditSnapshot()
        const { lines, container } = capture()
        await qaBusinessFlags({ container })
        expect(lines[0]).toMatch(/^WARN \[sedra\] QA business flags/)
        const r = JSON.parse(lines[0].slice(lines[0].indexOf("{")))
        expect(r.results[0]).toEqual({ handle: "qa-sedra-app-1", outcome: "refused", reason: "id_and_handle_do_not_match", tenant_hash: hashId(impostor.id) })
        expect(r.changed).toBe(0)
        expect(await tenantSnapshot()).toEqual(before)
        expect(await auditSnapshot()).toEqual(auditBefore)
      })

      it("B: withdraws only provable QA applications to test businesses, skips ambiguous ones, keeps the audit trail; idempotent", async () => {
        const c = getContainer()
        const market = (await provisionTenant(c, { handle: "qa-market", name: "QA Market" })).tenant
        await svc().updateTenants({ id: market.id, mode: "marketplace", settings: { ...(market.settings ?? {}), test_business: true } })
        const unflaggedShop = (await provisionTenant(c, { handle: "qa-shop", name: "QA Shop" })).tenant // permanent QA handle, flag not set yet
        const realMarket = (await provisionTenant(c, { handle: "realmarket", name: "Real Market" })).tenant
        const realBiz = (await provisionTenant(c, { handle: "noqat", name: "Real Biz" })).tenant

        const qa1 = await user("seller-aaa@example.com") // unflagged pre-deploy QA identity
        const qa2 = await user("seller-bbb@example.com")
        const qa3 = await user("seller-ccc@example.com")
        const real = await user("layla@gmail.com")
        const flaggedOrdinary = await user("alex@partner.bh", { sedra_qa_identity: true })
        const qaWithApple = await user("seller-ddd@example.com")
        await access().createAppIdentities({ provider: "apple", subject: "apple-sub-1", email: "seller-ddd@example.com", user_id: qaWithApple })
        const flaggedNoEmail = await user("sam@partner.bh", { sedra_qa_identity: true })
        const qa4 = await user("seller-fff@example.com")
        const qaOnRealBiz = await user("seller-eee@example.com")
        await svc().createTenantMembers({ tenant_id: realBiz.id, actor_type: "user", actor_id: qaOnRealBiz, role: "viewer" })

        const app = (o: any) => ({ kind: "marketplace_vendor", business_name: "Manama Candles", status: "pending", target_tenant_id: market.id, ...o })
        const created = await access().createVendorApplications([
          app({ applicant_user_id: qa1, applicant_email: "seller-aaa@example.com" }), // 0 withdraw
          app({ applicant_user_id: qa2, applicant_email: null, target_tenant_id: unflaggedShop.id }), // 1 withdraw (permanent handle)
          app({ applicant_user_id: real, applicant_email: "layla@gmail.com" }), // 2 ambiguous: real person on a test target
          app({ applicant_user_id: flaggedOrdinary, applicant_email: "alex@partner.bh" }), // 3 ambiguous: flag with ordinary email
          app({ applicant_user_id: qaWithApple }), // 4 ambiguous: Apple sign-in
          app({ applicant_user_id: qaOnRealBiz }), // 5 ambiguous: member of a real business
          app({ applicant_user_id: qa3, target_tenant_id: realMarket.id }), // 6 QA applicant, real target: not withdrawn
          app({ applicant_user_id: qa3, kind: "own_store", target_tenant_id: null }), // 7 own store: not withdrawn
          app({ applicant_user_id: real, target_tenant_id: realMarket.id }), // 8 production: out of scope
          app({ applicant_user_id: qa1, status: "approved" }), // 9 not pending
          app({ applicant_user_id: qa1, status: "rejected" }), // 10 not pending
          app({ applicant_user_id: flaggedNoEmail, applicant_email: null }), // 11 ambiguous: flagged, ordinary account email, no application email
          app({ applicant_user_id: qa4, applicant_email: "seller-fff@example.com" }), // 12 eligible but created after the cutoff: out of scope
        ])
        // Historical applications predate the cutoff; #12 was filed after it.
        await pg().raw(`update foulad_vendor_application set created_at = '2026-11-29T10:00:00Z' where id <> ?`, [created[12].id])
        await pg().raw(`update foulad_vendor_application set created_at = '2026-12-01T10:00:00Z' where id = ?`, [created[12].id])
        expect(CUTOFF).toBe("2026-11-30T15:00:00Z")
        await gov().createAuditLogs({ actor_type: "user", actor_id: qa1, tenant_id: market.id, capability: "platform.applications.decide", action_class: "write", status: "success", channel: "app", duration_ms: 0 })
        const auditBefore = await auditSnapshot()
        const statusOf = async () => Object.fromEntries((await access().listVendorApplications({}, { take: 100 })).map((a: any) => [a.id, a.status]))
        const before = await statusOf()

        const { lines, container } = capture()
        await qaSellerApplicationsWithdraw({ container })
        expect(lines).toHaveLength(1)
        expect(lines[0]).not.toMatch(/@|vapp_|user_[0-9A-Z]{6}/)
        const r = JSON.parse(lines[0].slice(lines[0].indexOf("{")))
        expect(r.withdrawn).toBe(2)
        expect(r.withdrawn_hashes.sort()).toEqual([hashId(created[0].id), hashId(created[1].id)].sort())
        expect(r.skipped_ambiguous.map((x: any) => x.hash).sort()).toEqual([2, 3, 4, 5, 11].map((i) => hashId(created[i].id)).sort())
        // The flagged applicant with an ordinary email and no application email is skipped: the flag alone is not proof.
        expect(r.skipped_ambiguous.find((x: any) => x.hash === hashId(created[11].id)).reasons).toEqual(["applicant_email_not_reserved"])
        expect(r).toMatchObject({ cutoff: "2026-11-30T15:00:00Z", approved_max: 38, eligible: 2 })
        expect(r.refused).toBeUndefined()
        expect(r.skipped_not_test_target.map((x: any) => x.hash).sort()).toEqual([6, 7].map((i) => hashId(created[i].id)).sort())

        const after = await statusOf()
        for (const [i, a] of created.entries()) expect(after[a.id]).toBe(i <= 1 ? "withdrawn" : before[a.id])
        // Same transition as the product flow: only the status changed.
        const [w] = await access().listVendorApplications({ id: created[0].id }, { take: 1 })
        expect(w).toMatchObject({ decided_by: null, decided_at: null, decision_note: null, result: null, business_name: "Manama Candles" })

        const auditAfter = await auditSnapshot()
        for (const row of auditBefore) expect(auditAfter).toContainEqual(row)
        const added = auditAfter.filter((x: any) => !auditBefore.some((y: any) => y.id === x.id))
        expect(added).toHaveLength(2)
        expect(added.every((x: any) => x.capability === "applications.withdraw")).toBe(true)

        // Idempotent.
        const again = await withdrawQaSellerApplications(c)
        expect(again.withdrawn).toBe(0)
        expect(await statusOf()).toEqual(after)
        expect(await auditSnapshot()).toEqual(auditAfter)
      })

      it("B: withdraws NOTHING when more applications qualify than approved, and a failing audit insert leaves them pending", async () => {
        const c = getContainer()
        const market = (await provisionTenant(c, { handle: "qa-market", name: "QA Market" })).tenant
        await flag(market)
        const a1 = await user("seller-one@example.com")
        const a2 = await user("seller-two@example.com")
        const created = await access().createVendorApplications([a1, a2].map((u) => ({ kind: "marketplace_vendor", business_name: "Shop", status: "pending", target_tenant_id: market.id, applicant_user_id: u })))
        await pg().raw(`update foulad_vendor_application set created_at = '2026-11-29T10:00:00Z'`)
        const auditBefore = await auditSnapshot()
        const pendingIds = async () => (await access().listVendorApplications({ status: "pending" }, { take: 100 })).map((a: any) => a.id).sort()

        const over = await withdrawQaSellerApplications(c, { max: 1 })
        expect(over).toMatchObject({ refused: "more_than_approved", eligible: 2, approved_max: 1, withdrawn: 0 })
        expect(await pendingIds()).toEqual(created.map((a: any) => a.id).sort())
        expect(await auditSnapshot()).toEqual(auditBefore)

        await expect(withdrawQaSellerApplications(c, { insertAudit: async () => { throw new Error("audit down") } })).rejects.toThrow("audit down")
        expect(await pendingIds()).toEqual(created.map((a: any) => a.id).sort())
        expect(await auditSnapshot()).toEqual(auditBefore)

        // The deploy script logs the refusal for the owner and never throws.
        const { lines, container } = capture()
        await qaSellerApplicationsWithdraw({ container })
        expect(lines[0]).toMatch(/^\[sedra\] QA seller applications withdrawn/) // 2 <= 38: applied
        expect(await pendingIds()).toEqual([])
      })

      it("C: the real-business report reads only (read-only transaction, selects only) and logs masked emails and hashes", async () => {
        const c = getContainer()
        const noqat = (await provisionTenant(c, { handle: "noqat", name: "Noqat Trading" })).tenant
        const realOwner = await user("layla.owner@gmail.com")
        const qaUser = await user("qa-sedra-owner-1@example.com")
        await svc().createTenantMembers([
          { tenant_id: noqat.id, actor_type: "user", actor_id: realOwner, role: "owner" },
          { tenant_id: noqat.id, actor_type: "user", actor_id: qaUser, role: "manager" },
        ])
        const exp = new Date(Date.now() + 864e5)
        await access().createInvitations([
          { code_hash: "h1", email: "qa-sedra-owner-1@example.com", tenant_id: noqat.id, role: "manager", status: "accepted", expires_at: exp, invited_by: realOwner, accepted_by: qaUser, accepted_at: new Date() },
          { code_hash: "h2", email: "new.staff@gmail.com", tenant_id: noqat.id, role: "viewer", status: "pending", expires_at: exp, invited_by: qaUser },
        ])
        const customers: any = c.resolve(Modules.CUSTOMER)
        const [realShopper, qaShopper] = await customers.createCustomers([
          { email: "layla.real@gmail.com", has_account: true, first_name: "Layla" },
          { email: "qa-shopper@sedra-qa.test", has_account: true, metadata: { sedra_qa_identity: true } },
        ])
        await (c.resolve(ContainerRegistrationKeys.LINK) as any).create([realShopper, qaShopper].map((cu: any) => ({ foulad_tenant: { foulad_tenant_id: noqat.id }, [Modules.CUSTOMER]: { customer_id: cu.id } })))
        const s = generateSecret("fos_ai")
        const cred = await svc().createApiClients({ name: "qa agent", key_prefix: s.prefix, key_hash: s.hash, scopes: { scopes: ALL_SCOPES }, created_by: qaUser, status: "revoked" })
        await svc().createTenantMembers({ tenant_id: noqat.id, actor_type: "api_client", actor_id: cred.id, role: "viewer" })

        const tables = ["foulad_tenant", "foulad_tenant_member", "foulad_invitation", "customer", "foulad_api_client", "foulad_audit_log", "\"user\""]
        const fingerprint = async () => Promise.all(tables.map(async (t) => (await pg().raw(`select count(*)::int as n, max(updated_at)::text as u from ${t}`)).rows[0]))
        const before = await fingerprint()

        // Wrap the connection: record every statement and confirm the transaction is read only.
        const sql: string[] = []
        let readOnly: string | null = null
        const real = pg()
        const wrapped = {
          transaction: async () => {
            const trx = await real.transaction()
            return {
              raw: async (q: string, b?: any) => {
                sql.push(q)
                const res = await trx.raw(q, b)
                if (sql.length === 1) readOnly = (await trx.raw("show transaction_read_only")).rows[0].transaction_read_only
                return res
              },
              rollback: () => trx.rollback(),
            }
          },
        }
        const { lines, container: base } = capture()
        const container = { resolve: (k: string) => (k === ContainerRegistrationKeys.PG_CONNECTION ? wrapped : base.resolve(k)) }
        await realBusinessQaExposureReport({ container } as any)

        expect(readOnly).toBe("on")
        expect(sql[0]).toBe("set transaction read only")
        expect(sql[1]).toBe("set local statement_timeout = '20s'")
        expect(sql.slice(2).every((q) => /^\s*select\b/i.test(q))).toBe(true)
        expect(await fingerprint()).toEqual(before)

        expect(lines).toHaveLength(3)
        expect(lines.every((l) => l.startsWith("[sedra] real-business report "))).toBe(true)
        const all = lines.join("\n")
        expect(all).not.toMatch(/"error"/)
        for (const raw of ["layla.owner@gmail.com", "qa-sedra-owner-1@example.com", "new.staff@gmail.com", "layla.real@gmail.com", "Noqat Trading", "Layla", noqat.id, realOwner, qaUser, cred.id]) expect(all).not.toContain(raw)
        const nq = JSON.parse(lines[0].slice(lines[0].indexOf("{")))
        const ab = JSON.parse(lines[1].slice(lines[1].indexOf("{")))
        expect(ab).toEqual({ handle: "arab-backup", exists: false })
        expect(nq.owners).toEqual([expect.objectContaining({ role: "owner", class: "genuine", email: "l***@g*****.com", user_hash: hashId(realOwner), added_via: "direct" })])
        expect(nq.team_members).toEqual([expect.objectContaining({ role: "manager", class: "qa", email: "q***@e*****.com", added_via: "invitation", inviter_class: "genuine" })])
        expect(nq.customers.map((x: any) => [x.email, x.class, x.orders]).sort()).toEqual([["l***@g*****.com", "genuine", 0], ["q***@s*****.test", "qa", 0]])
        expect(nq.invitations.map((x: any) => [x.status, x.inviter_class, x.invitee_email, x.class]).sort()).toEqual([["accepted", "genuine", "q***@e*****.com", "ambiguous"], ["pending", "qa", "n***@g*****.com", "ambiguous"]])
        expect(nq.credentials).toEqual([expect.objectContaining({ status: "revoked", issuer_class: "qa", class: "qa", seats: [{ tenant_hash: hashId(noqat.id), test_business: false }] })])
        expect(nq.summary).toEqual({
          owners: { genuine: 1, qa: 0, ambiguous: 0 }, team_members: { genuine: 0, qa: 1, ambiguous: 0 }, customers: { genuine: 1, qa: 1, ambiguous: 0 },
          invitations: { genuine: 0, qa: 0, ambiguous: 2 }, credentials: { genuine: 0, qa: 1, ambiguous: 0 },
        })
      })
    })
  },
})
