import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createUsersWorkflow, updateUsersWorkflow } from "@medusajs/medusa/core-flows"
import crypto from "crypto"
import { appActor, issueSession } from "../../src/lib/foulad/app-auth"
import { deleteMyAccount } from "../../src/lib/foulad/profile"
import { APP_ACCESS_MODULE } from "../../src/modules/app-access"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { MARKETPLACE_MODULE } from "../../src/modules/marketplace"
import { ONBOARDING_MODULE } from "../../src/modules/onboarding"
import { HELPDESK_MODULE } from "../../src/modules/helpdesk"
import { WEBSITE_MODULE } from "../../src/modules/website"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"
import { MERCHANT_PAYMENTS_MODULE } from "../../src/modules/merchant-payments"
import { ERP_MODULE } from "../../src/modules/erp"

jest.setTimeout(600 * 1000)

/**
 * Account deletion (POST /sedra/app/me/delete-request) on real Postgres.
 *
 * Defect 1: the last-owner check counted every owner row of the business, so a marketplace vendor seat (an owner row
 * with vendor_id set) satisfied the business-owner check, and two owners deleting at the same time both passed it.
 * Defect 2: the user update merged metadata, so metadata.sedra_profile (name, phone, preferences) survived deletion,
 * and secondary records of personal data were never touched.
 *
 * Rule for a vendor seat: the owners of one vendor are the owners with that vendor_id; a vendor's only owner cannot
 * delete (the same rule as the last-owner demotion in marketplace.members.set_role). Business owners are the owners
 * with vendor_id null. A user with several memberships is refused when ANY of them is the only owner seat; nothing
 * changes then. Synthetic data only.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME || undefined,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("account deletion: owner counts, race safety and personal data", () => {
      const H = (token: string) => ({ headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })
      const run = `${Date.now().toString(36)}${crypto.randomBytes(2).toString("hex")}`
      let seq = 0
      const pg = () => getContainer().resolve(ContainerRegistrationKeys.PG_CONNECTION) as any
      const tenants = () => getContainer().resolve(TENANT_MODULE) as any
      const access = () => getContainer().resolve(APP_ACCESS_MODULE) as any

      async function mkTenant(label: string) {
        const t = await tenants().createTenants({ handle: `del${run}${label}${++seq}`, name: `Deletion ${label}` })
        return t.id as string
      }
      async function mkUser(email?: string, extra: Record<string, any> = {}) {
        const { result } = await createUsersWorkflow(getContainer()).run({ input: { users: [{ email: email ?? `del-${run}-${++seq}@merchant.test`, ...extra }] } as any })
        return result[0].id as string
      }
      const member = (tenant_id: string, actor_id: string, role: string, vendor_id: string | null = null) =>
        tenants().createTenantMembers({ tenant_id, actor_type: "user", actor_id, role, vendor_id })
      async function session(userId: string, device = "iPhone") {
        const s: any = await issueSession(getContainer(), userId, "email", device)
        return { access: s.access_token as string, refresh: s.refresh_token as string }
      }
      // Over HTTP (the route is rate limited to 20 a minute per address, so only the tests that prove the route use it) ...
      const delHttp = async (token: string) => {
        const r = await api.post("/sedra/app/me/delete-request", { confirm: "DELETE" }, H(token))
        return { status: r.status, reason: r.data?.error?.details?.reason as string | undefined, data: r.data }
      }
      // ... and straight through the same function the route calls (actor resolved from the token like the route does).
      const del = async (token: string) => {
        try {
          const { actor, sessionId } = await appActor(getContainer(), `Bearer ${token}`, { allowDeleted: true })
          return { status: 200, reason: undefined as string | undefined, data: { data: await deleteMyAccount(getContainer(), actor as any, sessionId, "DELETE") } as any }
        } catch (e: any) {
          return { status: e.status as number, reason: e.details?.reason as string | undefined, data: { error: { details: e.details } } as any }
        }
      }
      const members = async (tenantId: string) => (await tenants().listTenantMembers({ tenant_id: tenantId }, { take: 500 })) as any[]
      const memberIds = async (tenantId: string) => (await members(tenantId)).map((m) => m.actor_id).sort()
      const row = async (sql: string, args: any[] = []) => (await pg().raw(sql, args)).rows as any[]

      /** A marketplace tenant with one business owner and two vendors. */
      async function market() {
        const tid = await mkTenant("mk")
        const mk = getContainer().resolve(MARKETPLACE_MODULE) as any
        const [v1, v2] = await mk.createVendors([
          { tenant_id: tid, handle: `v1${run}${++seq}`, name: "Vendor One", commission_rate: 10 },
          { tenant_id: tid, handle: `v2${run}${++seq}`, name: "Vendor Two", commission_rate: 10 },
        ])
        return { tid, v1: v1.id as string, v2: v2.id as string }
      }

      describe("defect 1: owner count", () => {
        it("a vendor seat owner is not a business owner: the real owner cannot delete", async () => {
          const { tid, v1 } = await market()
          const real = await mkUser(), seat = await mkUser()
          await member(tid, real, "owner")
          await member(tid, seat, "owner", v1)
          const r = await delHttp((await session(real)).access)
          expect([r.status, r.reason]).toEqual([409, "sole_owner"])
          expect(r.data.error.details.tenant_ids).toEqual([tid])
          expect(await memberIds(tid)).toEqual([real, seat].sort())
        })

        it("a business with two real owners lets one of them delete; the vendor seat does not count either way", async () => {
          const { tid, v1 } = await market()
          const a = await mkUser(), b = await mkUser(), seat = await mkUser()
          await member(tid, a, "owner")
          await member(tid, b, "owner")
          await member(tid, seat, "owner", v1)
          expect((await del((await session(a)).access)).status).toBe(200)
          expect(await memberIds(tid)).toEqual([b, seat].sort())
          const r = await del((await session(b)).access)
          expect([r.status, r.reason]).toEqual([409, "sole_owner"])
          expect(await memberIds(tid)).toEqual([b, seat].sort())
        })

        it("a vendor owner can delete while another owner of the same vendor exists; the business owner and other vendors are untouched", async () => {
          const { tid, v1, v2 } = await market()
          const real = await mkUser(), a = await mkUser(), b = await mkUser(), other = await mkUser()
          await member(tid, real, "owner")
          await member(tid, a, "owner", v1)
          await member(tid, b, "owner", v1)
          await member(tid, other, "owner", v2)
          expect((await del((await session(a)).access)).status).toBe(200)
          expect(await memberIds(tid)).toEqual([real, b, other].sort())
        })

        it("a vendor's only owner cannot delete, and another vendor's owner does not satisfy the check (documented rule)", async () => {
          const { tid, v1, v2 } = await market()
          const real = await mkUser(), a = await mkUser(), other = await mkUser()
          await member(tid, real, "owner")
          await member(tid, a, "owner", v1)
          await member(tid, other, "owner", v2)
          const r = await del((await session(a)).access)
          expect([r.status, r.reason]).toEqual([409, "sole_owner"])
          expect(r.data.error.details.vendor_ids).toEqual([v1])
          expect(await memberIds(tid)).toEqual([real, a, other].sort())
        })

        it("a vendor owner who is not the vendor's only owner is not blocked by a business that has no other owner row", async () => {
          // Only vendor seats are owners here (the state the old code produced). A seat owner with a vendor colleague may delete.
          const { tid, v1 } = await market()
          const a = await mkUser(), b = await mkUser()
          await member(tid, a, "owner", v1)
          await member(tid, b, "owner", v1)
          expect((await del((await session(a)).access)).status).toBe(200)
          expect(await memberIds(tid)).toEqual([b])
        })

        it("the only owner of a business cannot delete (existing behaviour) and nothing changes", async () => {
          const tid = await mkTenant("solo")
          const o = await mkUser(), m = await mkUser()
          await member(tid, o, "owner")
          await member(tid, m, "manager")
          const s = await session(o)
          const r = await del(s.access)
          expect([r.status, r.reason]).toEqual([409, "sole_owner"])
          expect(await memberIds(tid)).toEqual([o, m].sort())
          expect((await api.get("/sedra/app/me", H(s.access))).status).toBe(200)
        })

        it("several memberships: refused when ANY is the only owner seat, with no partial deletion; allowed when none is", async () => {
          const A = await mkTenant("ma"), B = await mkTenant("mb"), C = await mkTenant("mc")
          const u = await mkUser(), a2 = await mkUser(), b2 = await mkUser(), c2 = await mkUser()
          await member(A, u, "owner"); await member(A, a2, "owner")
          await member(B, u, "owner")
          await member(C, c2, "owner")
          const s = await session(u)
          const blocked = await del(s.access)
          expect([blocked.status, blocked.reason, blocked.data.error.details.tenant_ids]).toEqual([409, "sole_owner", [B]])
          expect(await memberIds(A)).toEqual([a2, u].sort())
          expect(await memberIds(B)).toEqual([u])
          // B gets a second owner: now every membership is satisfied and the user is removed from both; C is never touched.
          await member(B, b2, "owner")
          const cBefore = await memberIds(C)
          expect((await del(s.access)).status).toBe(200)
          expect(await memberIds(A)).toEqual([a2])
          expect(await memberIds(B)).toEqual([b2])
          expect(await memberIds(C)).toEqual(cBefore)
        })

        it("two owners deleting at the same time: exactly one succeeds and the business is never left ownerless (many iterations)", async () => {
          const results: string[] = []
          for (let i = 0; i < 12; i++) {
            const tid = await mkTenant(`race${i}`)
            const a = await mkUser(), b = await mkUser()
            await member(tid, a, "owner"); await member(tid, b, "owner")
            const [sa, sb] = [await session(a), await session(b)]
            const out = await Promise.all([del(sa.access), del(sb.access)])
            results.push(out.map((o) => `${o.status}${o.reason ? ":" + o.reason : ""}`).sort().join(","))
            const left = (await members(tid)).filter((m) => m.role === "owner")
            expect(left).toHaveLength(1)
          }
          expect(results).toEqual(Array(12).fill("200,409:sole_owner"))
        })

        it("two owners of the same vendor deleting at the same time: exactly one succeeds", async () => {
          const results: string[] = []
          for (let i = 0; i < 8; i++) {
            const { tid, v1 } = await market()
            const real = await mkUser(), a = await mkUser(), b = await mkUser()
            await member(tid, real, "owner"); await member(tid, a, "owner", v1); await member(tid, b, "owner", v1)
            const [sa, sb] = [await session(a), await session(b)]
            const out = await Promise.all([del(sa.access), del(sb.access)])
            results.push(out.map((o) => `${o.status}${o.reason ? ":" + o.reason : ""}`).sort().join(","))
            expect((await members(tid)).filter((m) => m.vendor_id === v1 && m.role === "owner")).toHaveLength(1)
          }
          expect(results).toEqual(Array(8).fill("200,409:sole_owner"))
        })

        it("replay: a second call with the same token is refused, and a deleted user cannot sign in again with the old tokens", async () => {
          const tid = await mkTenant("replay")
          const u = await mkUser(), o = await mkUser()
          await member(tid, u, "owner"); await member(tid, o, "owner")
          const s = await session(u)
          expect((await delHttp(s.access)).status).toBe(200)
          expect((await delHttp(s.access)).status).toBe(401)
          expect((await api.get("/sedra/app/me", H(s.access))).status).toBe(401)
          const refreshed = await api.post("/sedra/app/auth/refresh", { refresh_token: s.refresh }, { validateStatus: () => true })
          expect(refreshed.status).toBe(401)
          expect(await memberIds(tid)).toEqual([o])
        })
      })

      describe("defect 2: personal data", () => {
        // Every personal value carries the marker, so a database-wide sweep proves what is gone. Rows in KEPT tables keep it by design.
        const KEPT = new Set(["foulad_payment_record", "foulad_idempotency_record"])
        const marker = `zqpii${run}`
        const other = `zqoth${run}`

        async function sweep(m: string) {
          const cols: any[] = await row(`select c.table_name, c.column_name from information_schema.columns c join information_schema.tables t on t.table_schema = c.table_schema and t.table_name = c.table_name
            where c.table_schema = 'public' and t.table_type = 'BASE TABLE' and c.data_type in ('text', 'character varying', 'jsonb', 'json', 'ARRAY')`)
          const byTable = new Map<string, string[]>()
          for (const c of cols) byTable.set(c.table_name, [...(byTable.get(c.table_name) ?? []), c.column_name])
          const hits: Record<string, number> = {}
          for (const [t, cs] of byTable) {
            const [{ n }] = await row(`select count(*)::int as n from "${t}" where ${cs.map((c) => `"${c}"::text ilike ?`).join(" or ")}`, cs.map(() => `%${m}%`))
            if (n) hits[t] = n
          }
          return hits
        }
        async function fingerprint(table: string, ids: string[]) {
          if (!ids.length) return "none"
          return (await row(`select md5(coalesce(string_agg(t::text, '|' order by t.id), '')) as h from "${table}" t where t.id = any(?)`, [ids]))[0].h as string
        }

        it("removes sedra_profile and every other personal field; keeps financial and audit records byte for byte; other businesses untouched", async () => {
          const c = getContainer()
          const tid = await mkTenant("pii"), tidB = await mkTenant("piib")
          const email = `${marker}.person@merchant.test`
          const u = await mkUser(email, { first_name: `First${marker}`, last_name: `Last${marker}`, avatar_url: `https://media.test/avatars/${marker}.png` })
          const co = await mkUser(), bo = await mkUser()
          await member(tid, u, "owner"); await member(tid, co, "owner"); await member(tidB, bo, "owner"); await member(tidB, u, "viewer")
          const userSvc = c.resolve(Modules.USER) as any
          await updateUsersWorkflow(c).run({ input: { updates: [{ id: u, metadata: {
            sedra_profile: { display_name: `Name ${marker}`, phone: `+97300${marker}`, locale: "en", preferences: { notifications: { orders: false } } },
            sedra_email_proven: email, sedra_email_proven_at: new Date().toISOString(), sedra_qa_identity: true,
          } }] } as any })
          // Medusa emailpass identity of the user (admin sign-in), with the email as provider identity.
          await (c.resolve(Modules.AUTH) as any).createAuthIdentities([{ provider_identities: [{ provider: "emailpass", entity_id: email, provider_metadata: { password: "x" } }], app_metadata: { user_id: u } }])
          // Linked shopping account.
          const cu = await (c.resolve(Modules.CUSTOMER) as any).createCustomers({ email: `${other}.shopper@example.test`, first_name: `Shop${other}`, metadata: { sedra_merchant_user_id: u } })
          await updateUsersWorkflow(c).run({ input: { updates: [{ id: u, metadata: { sedra_customer_id: cu.id } }] } as any })

          const ac = access()
          await ac.createAppIdentities([{ provider: "email", subject: email, email, user_id: u, display_name: `Name ${marker}` }, { provider: "phone", subject: `phone:${marker}`, user_id: u }])
          await ac.createUsernames({ key: marker, username: marker, owner_type: "person", owner_id: u, claimed_at: new Date() })
          await (c.resolve(ONBOARDING_MODULE) as any).createPhoneVerifications({ user_id: u, phone_e164: `+973${marker}`, provider: "test", verified_at: new Date() })
          const s = await session(u, `Device ${marker}`)
          await ac.createPushDevices({ user_id: u, token: `tok${marker}`, enabled: true })
          await ac.createAppNotifications({ user_id: u, type: "general", title: `Hello ${marker}`, body: "body" })
          await ac.createInvitations({ code_hash: crypto.randomBytes(16).toString("hex"), email, tenant_id: tid, role: "viewer", status: "accepted", expires_at: new Date(Date.now() + 1e9), invited_by: co, accepted_by: u, accepted_at: new Date() })
          await ac.createVendorApplications({ applicant_user_id: u, applicant_email: email, kind: "own_store", business_name: "Synthetic Biz", phone: `+973${marker}`, status: "pending" })
          await (c.resolve(ONBOARDING_MODULE) as any).createOnboardingApplications({ user_id: u, status: "provisioned", tenant_id: tid, data: { personal: { first_name: `First${marker}` }, business: { name: "Synthetic Biz" } } })
          await (c.resolve(ONBOARDING_MODULE) as any).createRegistrationInvitations({ code_hash: crypto.randomBytes(16).toString("hex"), email, phone_e164: `+973${marker}`, expires_at: new Date(Date.now() + 1e9), created_by: co, used_by: u, status: "used" })
          const hd = c.resolve(HELPDESK_MODULE) as any
          const conv = await hd.createHelpdeskConversations({ kind: "business_sedra", tenant_id: tid, subject: "Synthetic", category: "general", created_by_type: "person", created_by_id: u, last_message_at: new Date() })
          await hd.createHelpdeskReadStates({ conversation_id: conv.id, user_id: u, read_at: new Date() })
          await hd.createHelpdeskMessages({ conversation_id: conv.id, tenant_id: tid, sender_party: "business", sender_type: "person", sender_id: u, sender_name: `Sender ${marker}`, text: "synthetic text" })
          await (c.resolve(WEBSITE_MODULE) as any).createThemeFavourites({ tenant_id: tid, user_id: u, theme_id: "theme_x" })

          // Kept records (financial and audit) that reference the person by opaque id.
          const [order] = await (c.resolve(Modules.ORDER) as any).createOrders([{ email: `${other}.buyer@example.test`, currency_code: "bhd", status: "pending", items: [{ title: "Item", quantity: 1, unit_price: 5 }] }])
          const pr = await (c.resolve(MERCHANT_PAYMENTS_MODULE) as any).createPaymentRecords({ tenant_id: tid, target_type: "order", target_id: order.id, kind: "payment", method: "cash", amount: 5, currency_code: "bhd", received_at: new Date(), recorded_by: u, recorded_by_name: `Cashier ${marker}` })
          const gov = c.resolve(AGENT_GOVERNANCE_MODULE) as any
          const audit = await gov.createAuditLogs({ actor_type: "user", actor_id: u, tenant_id: tid, capability: "orders.create", action_class: "write", status: "success", channel: "app", input_redacted: {}, result_summary: {}, duration_ms: 1 })
          const appr = await gov.createApprovalRequests({ tenant_id: tid, capability: "payments.refund", input: { amount: 1 }, requested_by_type: "user", requested_by_id: u, expires_at: new Date(Date.now() + 1e9) })
          await gov.createIdempotencyRecords({ actor_id: u, key: `k${marker}`, capability: "me.profile.update", request_hash: "h", response: { display_name: `Name ${marker}` } })
          const ob = await (c.resolve(ERP_MODULE) as any).createErpOutboxEvents({ event_id: `ord_${order.id}:invoiced`, tenant_id: tid, erp_business_id: "erp_x", type: "order.invoiced", source_id: order.id, payload: { total: 5 }, actor_type: "user", actor_id: u, next_attempt_at: new Date() })
          const tracked: [string, string[]][] = [
            ["order", [order.id]], ["foulad_payment_record", [pr.id]], ["foulad_audit_log", [audit.id]], ["foulad_approval_request", [appr.id]], ["foulad_erp_outbox", [ob.id]],
          ]
          const idem = (await row(`select id from foulad_idempotency_record where actor_id = ?`, [u])).map((r) => r.id)
          tracked.push(["foulad_idempotency_record", idem])
          const before = Object.fromEntries(await Promise.all(tracked.map(async ([t, ids]) => [t, await fingerprint(t, ids)])))
          const bMembersBefore = await members(tidB)
          const preHits = await sweep(marker)
          // The sweep is meaningful only if the marker really reached the places it is meant to find.
          for (const t of ["user", "foulad_app_identity", "foulad_username", "foulad_phone_verification", "foulad_app_session", "foulad_push_device", "foulad_app_notification", "foulad_invitation", "foulad_vendor_application", "foulad_onboarding_application", "foulad_registration_invitation", "foulad_helpdesk_message", "provider_identity"]) expect(preHits[t]).toBeGreaterThan(0)

          const bViewerSession = s
          const r = await delHttp(bViewerSession.access)
          expect(r.status).toBe(200)

          // 1. user row: pseudonymised email, no names, no avatar, metadata only from the allow-list.
          const [after] = await row(`select email, first_name, last_name, avatar_url, metadata from "user" where id = ?`, [u])
          expect(after.email).toMatch(/^deleted\.[0-9a-f]+@users\.sedra\.invalid$/)
          expect([after.first_name, after.last_name, after.avatar_url]).toEqual([null, null, null])
          expect(Object.keys(after.metadata ?? {}).sort()).toEqual(["sedra_deleted_at", "sedra_qa_identity"])
          // 2. every secondary record of personal data is gone: only the kept tables may still hold the marker.
          const hits = await sweep(marker)
          expect(Object.keys(hits).filter((t) => !KEPT.has(t))).toEqual([])
          // 3. shopping account is unlinked in both directions, not erased (owner decision pending).
          const [cuAfter] = await row(`select email, metadata from customer where id = ?`, [cu.id])
          expect(cuAfter.email).toContain(other)
          expect(cuAfter.metadata?.sedra_merchant_user_id ?? null).toBeNull()
          // 4. cannot authenticate or hold sessions.
          expect((await api.get("/sedra/app/me", H(s.access))).status).toBe(401)
          expect((await api.post("/sedra/app/auth/refresh", { refresh_token: s.refresh }, { validateStatus: () => true })).status).toBe(401)
          expect(await row(`select 1 from foulad_app_session where user_id = ? and revoked_at is null`, [u])).toHaveLength(0)
          expect(await row(`select 1 from foulad_push_device where user_id = ?`, [u])).toHaveLength(0)
          // 5. financial and audit records unchanged byte for byte (rows that existed before; the deletion itself adds its own audit row).
          for (const [t, ids] of tracked) expect([t, await fingerprint(t, ids)]).toEqual([t, before[t]])
          // 6. cross-tenant: the other business and its members are untouched except the deleted user's own seat.
          expect((await members(tidB)).map((m) => m.id)).toEqual(bMembersBefore.filter((m) => m.actor_id !== u).map((m) => m.id))
          expect(await memberIds(tid)).toEqual([co])
          // 7. the deletion is itself audited, by opaque id only.
          const [log] = await row(`select input_redacted, result_summary from foulad_audit_log where capability = 'me.account.delete' and actor_id = ? order by created_at desc limit 1`, [u])
          expect(JSON.stringify(log)).not.toContain(marker)
          void userSvc
        })
      })
    })
  },
})
