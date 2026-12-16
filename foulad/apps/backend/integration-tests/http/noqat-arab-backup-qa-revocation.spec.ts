import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { generateSecret } from "../../src/lib/foulad/keys"
import { ALL_SCOPES } from "../../src/lib/foulad/authz"
import { hashId } from "../../src/lib/foulad/qa-metrics-audit"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { APP_ACCESS_MODULE } from "../../src/modules/app-access"
import planScript, { noqatArabBackupQaRevocation } from "../../src/migration-scripts/noqat-arab-backup-qa-revocation"
import applyScript from "../../src/migration-scripts/noqat-arab-backup-qa-apply"

jest.setTimeout(240 * 1000)

/** Owner decisions 2026-11-30: plan phase, then apply (QA seats, QA credentials, the noqat exception) on real Postgres. */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ getContainer }) => {
    describe("noqat / arab-backup QA revocation", () => {
      const svc = () => getContainer().resolve(TENANT_MODULE) as any
      const access = () => getContainer().resolve(APP_ACCESS_MODULE) as any
      const pg = () => getContainer().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      async function user(email: string, metadata?: any) {
        const { result } = await createUsersWorkflow(getContainer()).run({ input: { users: [{ email, ...(metadata ? { metadata } : {}) }] } as any })
        return result[0].id as string
      }
      async function cred(createdBy: string, tenantIds: string[], o: any = {}) {
        const s = generateSecret("fos_ai")
        const c = await svc().createApiClients({ name: "agent", key_prefix: s.prefix, key_hash: s.hash, scopes: { scopes: ALL_SCOPES }, created_by: createdBy, ...o })
        for (const t of tenantIds) await svc().createTenantMembers({ tenant_id: t, actor_type: "api_client", actor_id: c.id, role: "viewer" })
        return c.id as string
      }
      const capture = () => {
        const lines: string[] = []
        const logger = { info: (m: string) => lines.push(m), warn: (m: string) => lines.push(`WARN ${m}`), error: (m: string) => lines.push(`ERROR ${m}`) }
        const c = getContainer()
        return { lines, container: { resolve: (k: string) => (k === "logger" ? logger : c.resolve(k)) } as any }
      }

      it("plan writes nothing; apply revokes confirmed QA plus the owner exception, exactly as planned; a second apply changes nothing", async () => {
        const c = getContainer()
        const noqat = (await provisionTenant(c, { handle: "noqat", name: "Noqat Trading" })).tenant
        const ab = (await provisionTenant(c, { handle: "arab-backup", name: "Arab Backup" })).tenant
        const store = (await provisionTenant(c, { handle: "foulad-store", name: "Store" })).tenant
        const qaShop = (await provisionTenant(c, { handle: "qa-shop", name: "QA Shop" })).tenant
        await svc().updateTenants({ id: qaShop.id, settings: { test_business: true } })

        const qaOwner = await user("qa-sedra-owner-1@example.com", { sedra_qa_identity: true })
        const qaTeam = await user("qa-sedra-team-1@example.com")
        const realStaff = await user("layla.staff@gmail.com")
        const flagged = await user("sara.real@gmail.com", { sedra_qa_identity: true })
        const demo = await user("owner@midad-store.demo")
        const seed = await user("seed-owner@foulad-os.dev")
        const qaAb = await user("qa-sedra-owner-2@example.com")
        const storeOwner = await user("owner.real@gmail.com")
        await svc().createTenantMembers([
          { tenant_id: noqat.id, actor_type: "user", actor_id: qaOwner, role: "owner" },
          { tenant_id: noqat.id, actor_type: "user", actor_id: qaTeam, role: "manager" },
          { tenant_id: noqat.id, actor_type: "user", actor_id: realStaff, role: "operator" },
          { tenant_id: noqat.id, actor_type: "user", actor_id: flagged, role: "viewer" },
          { tenant_id: ab.id, actor_type: "user", actor_id: demo, role: "owner" },
          { tenant_id: ab.id, actor_type: "user", actor_id: qaAb, role: "owner" },
          { tenant_id: store.id, actor_type: "user", actor_id: storeOwner, role: "owner" },
        ])
        // The owner's exception: active, issued by a legacy seeded identity (ambiguous), seated on noqat only.
        const seedCred = await cred(seed, [noqat.id], { scopes: { scopes: ALL_SCOPES, pending: { requested: ["x"] } } })
        const realCred = await cred(realStaff, [noqat.id])
        // Created by a QA identity, authorized by a genuine person: ambiguous (both must be QA), untouched.
        const mixedCred = await cred(qaOwner, [noqat.id], { scopes: { scopes: ALL_SCOPES, connected: { authorized_by: realStaff } } })
        const abCred = await cred(qaAb, [ab.id], { test_identity: true })
        const exp = new Date(Date.now() + 864e5)
        const invs = await access().createInvitations([
          { code_hash: "n2", email: null, tenant_id: noqat.id, role: "viewer", status: "pending", expires_at: exp, invited_by: qaOwner },
          { code_hash: "n3", email: "new.staff@gmail.com", tenant_id: noqat.id, role: "viewer", status: "pending", expires_at: exp, invited_by: realStaff },
          { code_hash: "a1", email: "qa-sedra-team-3@example.com", tenant_id: ab.id, role: "viewer", status: "pending", expires_at: exp, invited_by: demo },
        ])
        const customers: any = c.resolve(Modules.CUSTOMER)
        const [shopper, qaShopper] = await customers.createCustomers([
          { email: "layla.real@gmail.com", has_account: true },
          { email: "qa-shopper@sedra-qa.test", has_account: true, metadata: { sedra_qa_identity: true } },
        ])
        await (c.resolve(ContainerRegistrationKeys.LINK) as any).create([shopper, qaShopper].map((cu: any) => ({ foulad_tenant: { foulad_tenant_id: noqat.id }, [Modules.CUSTOMER]: { customer_id: cu.id } })))

        const exceptions = [{ handle: "noqat" as const, credential_hash: hashId(seedCred), reason: "owner_decision_2026-11-30_legacy_seed_credential" }]
        const expected = { noqat: { owner_seats: 1, team_seats: 1, invitations: 0, credentials: 1, credential_seats: 0, exceptions: 1 } }
        const counts = async () => Promise.all(["foulad_tenant_member", "foulad_api_client", "foulad_invitation", "customer", "\"user\"", "foulad_tenant"].map(async (t) => (await pg().raw(`select count(*)::int as n from ${t}`)).rows[0].n))
        const tenantsBefore = (await pg().raw(`select id, status, settings, domains, updated_at from foulad_tenant order by id`)).rows
        const rowsBefore = await counts()
        const auditCount = async () => (await pg().raw(`select count(*)::int as n from foulad_audit_log where actor_id = 'migration:noqat-arab-backup-qa-revocation'`)).rows[0].n
        const statuses = async () => (await pg().raw(`select id, deleted_at::text as v from foulad_tenant_member union all select id, status::text || coalesce(scopes::text, '') from foulad_api_client union all select id, status::text from foulad_invitation order by 1`)).rows
        const statusBefore = await statuses()
        const live = async (tenantId: string) => (await pg().raw(`select actor_id from foulad_tenant_member where tenant_id = ? and deleted_at is null order by actor_id`, [tenantId])).rows.map((r: any) => r.actor_id)

        // Phase 1 (plan script): writes nothing, logs the plan under the PLAN marker.
        const plan = capture()
        await planScript({ container: plan.container })
        expect(await statuses()).toEqual(statusBefore)
        expect(await auditCount()).toBe(0)
        expect(plan.lines.every((l) => l.replace(/^WARN /, "").startsWith("[sedra] PLAN noqat/arab-backup"))).toBe(true)

        // The real apply script uses the production EXPECTED_PLAN and the production hash: this fixture differs for
        // noqat (1 team seat, not 123; no 74b08dbabff6 credential), so noqat changes nothing. arab-backup matches its plan.
        const real = capture()
        await applyScript({ container: real.container })
        expect(real.lines.some((l) => l.startsWith("WARN [sedra] APPLY noqat/arab-backup") && l.includes(" noqat NOT applicable") && l.includes("differs_from_plan"))).toBe(true)
        expect((await live(noqat.id)).length).toBe(7)
        expect(await live(ab.id)).toEqual([abCred, demo].sort())
        const status = async (id: string) => (await pg().raw(`select status, scopes from foulad_api_client where id = ?`, [id])).rows[0]
        expect((await status(abCred)).status).toBe("revoked")

        // Race (real SQL): a seat added inside the transaction just before the revoke blocks it, and the whole business rolls back.
        const realPg = pg()
        let raced = false
        const racing = {
          transaction: async () => {
            const trx = await realPg.transaction()
            return {
              raw: async (q: string, b?: any) => {
                if (!raced && /^update foulad_api_client/.test(q)) {
                  raced = true
                  await trx.raw(`insert into foulad_tenant_member (id, tenant_id, actor_type, actor_id, role) values ('tmem_race', ?, 'api_client', ?, 'viewer')`, [qaShop.id, seedCred])
                }
                return trx.raw(q, b)
              },
              commit: () => trx.commit(),
              rollback: () => trx.rollback(),
            }
          },
        }
        const racingContainer = { resolve: (k: string) => (k === ContainerRegistrationKeys.PG_CONNECTION ? racing : c.resolve(k)) }
        const blocked = await noqatArabBackupQaRevocation(racingContainer, { apply: true, handles: ["noqat"], expected, exceptions })
        expect(raced).toBe(true)
        expect(blocked.businesses[0]).toMatchObject({ refused: "changed_during_apply", changed_meanwhile: 1 })
        expect((await live(noqat.id)).length).toBe(7)
        expect((await status(seedCred)).status).toBe("active")
        expect((await pg().raw(`select count(*)::int as n from foulad_tenant_member where id = 'tmem_race'`)).rows[0].n).toBe(0)

        // Apply with this fixture's exact plan and the exception matched by the credential's hash.
        const r = await noqatArabBackupQaRevocation(c, { apply: true, expected, exceptions })
        expect(r.businesses[0]).toMatchObject({ ownerless: true, planned: expected.noqat, applied: { owner_seats_removed: 1, team_seats_removed: 1, credentials_revoked: 1, exceptions_revoked: 1, credential_seats_removed: 0, invitations_revoked: 0, audit_rows: 3 } })
        expect(r.businesses[1]).toMatchObject({ nothing_to_do: true })
        expect(r.businesses[0].ambiguous!.credentials).toEqual([{ hash: hashId(mixedCred), reasons: ["authorizer_genuine"] }])
        expect(r.businesses[1].ambiguous!.owners).toEqual([{ hash: hashId(demo), reasons: ["legacy_seed_email"] }])

        expect((await live(noqat.id)).sort()).toEqual([realStaff, flagged, seedCred, realCred, mixedCred].sort())
        expect(await live(store.id)).toEqual([storeOwner])
        expect((await status(seedCred)).status).toBe("revoked")
        expect((await status(seedCred)).scopes.pending).toBeNull()
        for (const id of [realCred, mixedCred]) expect((await status(id)).status).toBe("active")
        const inv = (await pg().raw(`select id, status from foulad_invitation`)).rows
        expect(inv.every((i: any) => i.status === "pending")).toBe(true)
        expect(inv).toHaveLength(invs.length)
        // Nothing deleted; tenant status, settings and domains unchanged.
        expect(await counts()).toEqual(rowsBefore)
        expect((await pg().raw(`select id, status, settings, domains, updated_at from foulad_tenant order by id`)).rows).toEqual(tenantsBefore)
        const audits = (await pg().raw(`select tenant_id, capability, channel, input_redacted from foulad_audit_log where actor_id = 'migration:noqat-arab-backup-qa-revocation' order by created_at`)).rows
        expect(audits).toHaveLength(5) // arab-backup 2 (real apply script) + noqat 3
        expect(audits.every((a: any) => [noqat.id, ab.id].includes(a.tenant_id) && a.channel === "migration.qa")).toBe(true)
        expect(audits.filter((a: any) => a.input_redacted.reason === "owner_decision_2026-11-30_legacy_seed_credential").map((a: any) => [a.tenant_id, a.capability, a.input_redacted.id])).toEqual([[noqat.id, "api_clients.revoke", seedCred]])
        expect(JSON.stringify(r.readiness)).not.toMatch(/"error"/)

        // A second apply changes nothing.
        const again = await noqatArabBackupQaRevocation(c, { apply: true, expected, exceptions })
        for (const b of again.businesses) expect(b).toMatchObject({ nothing_to_do: true })
        expect(await auditCount()).toBe(audits.length)

        const all = [...plan.lines, ...real.lines].join("\n")
        for (const raw of ["@example.com", "@gmail.com", ".demo", "foulad-os.dev", noqat.id, qaOwner, seedCred, invs[0].id]) expect(all).not.toContain(raw)
      })
    })
  },
})
