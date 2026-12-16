import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createUsersWorkflow } from "@medusajs/medusa/core-flows"
import { provisionTenant } from "../../src/lib/foulad/provision"
import { generateSecret } from "../../src/lib/foulad/keys"
import { ALL_SCOPES } from "../../src/lib/foulad/authz"
import { issueSession } from "../../src/lib/foulad/app-auth"
import { issueApiClient } from "../../src/lib/foulad/api-clients"
import { QA_SESSION_PROVIDER } from "../../src/lib/foulad/qa-auth"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../src/modules/agent-governance"
import { APP_ACCESS_MODULE } from "../../src/modules/app-access"
import qaMetricsAuditScript from "../../src/migration-scripts/qa-metrics-audit"
import { AUDIT_CREATED_AT_INDEX, ensureAuditLogCreatedAtIndex } from "../../src/lib/foulad/audit-log-index"
import { AI_EXECUTION_MODULE } from "../../src/modules/ai-execution"
import { MARKETPLACE_MODULE } from "../../src/modules/marketplace"
import qaIsolationMonitorJob from "../../src/jobs/qa-isolation-monitor"

jest.setTimeout(240 * 1000)

/**
 * Regression: QA activity must never contaminate production business metrics (super-admin overview, waiting list).
 * Classification uses authoritative flags only. Names are deliberately misleading here: a business with a "qa-"
 * handle that is NOT flagged is production; a person with a reserved test email who is NOT flagged is production; a
 * flagged person with an ordinary-looking email is QA.
 */
medusaIntegrationTestRunner({
  dbName: process.env.SEDRA_IT_DB_NAME,
  env: {},
  testSuite: ({ api, getContainer }) => {
    describe("Production vs QA metrics", () => {
      const ctx: Record<string, any> = {}
      const H = (token: string) => ({ headers: { authorization: `Bearer ${token}` }, validateStatus: () => true })

      async function user(email: string) {
        const { result } = await createUsersWorkflow(getContainer()).run({ input: { users: [{ email }] } as any })
        return result[0].id as string
      }
      async function credential(name: string, seats: { tenant_id: string; role: string }[], testIdentity = false) {
        const svc: any = getContainer().resolve(TENANT_MODULE)
        const s = generateSecret("fos_ai")
        const c = await svc.createApiClients({ name, key_prefix: s.prefix, key_hash: s.hash, scopes: { scopes: ALL_SCOPES }, test_identity: testIdentity })
        if (seats.length) await svc.createTenantMembers(seats.map((x) => ({ ...x, actor_type: "api_client", actor_id: c.id })))
        return { id: c.id, token: s.token }
      }

      beforeEach(async () => {
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        const gov: any = c.resolve(AGENT_GOVERNANCE_MODULE)
        const access: any = c.resolve(APP_ACCESS_MODULE)
        const real = (await provisionTenant(c, { handle: "realco", name: "Real Co" })).tenant
        // A qa- handle WITHOUT the flag: production (naming is never used for metrics).
        const lookalike = (await provisionTenant(c, { handle: "qa-lookalike", name: "Lookalike" })).tenant
        // A flagged test business with an ordinary handle: QA.
        const flagged = (await provisionTenant(c, { handle: "plainshop", name: "Plain Shop" })).tenant
        await tenants.updateTenants({ id: flagged.id, settings: { ...(flagged.settings ?? {}), test_business: true } })
        const market = (await provisionTenant(c, { handle: "testmarket", name: "Test Market" })).tenant
        await tenants.updateTenants({ id: market.id, mode: "marketplace", settings: { ...(market.settings ?? {}), test_business: true, accepting_vendors: true } })
        Object.assign(ctx, { real, lookalike, flagged, market })

        const adminId = await user("ops-admin@realco.bh")
        await tenants.createPlatformAdmins({ user_id: adminId })
        ctx.admin = (await issueSession(c, adminId, "email")).access_token

        // QA identity: flagged when its QA session is issued (ordinary-looking email on purpose).
        ctx.qaUser = await user("alex@realco-partner.bh")
        await tenants.createTenantMembers({ tenant_id: flagged.id, actor_type: "user", actor_id: ctx.qaUser, role: "owner" })
        ctx.qaSession = (await issueSession(c, ctx.qaUser, QA_SESSION_PROVIDER)).access_token
        // A real person whose email LOOKS like a test address, never flagged: production.
        ctx.realUser = await user("qa-tester@example.com")

        // API credentials: real (seat on realco), QA by seats (only on the flagged business), QA by its own flag.
        ctx.realCred = await credential("real-agent", [{ tenant_id: real.id, role: "viewer" }])
        ctx.qaSeatCred = await credential("qa-by-seats", [{ tenant_id: flagged.id, role: "manager" }])
        ctx.qaFlagCred = await credential("qa-by-flag", [{ tenant_id: real.id, role: "viewer" }], true)

        // Real HTTP traffic through the governed pipeline:
        // - real credential denied on a business it cannot see (tenant_id null) -> production security refusal;
        // - QA-by-seats credential denied the same way (tenant_id null)        -> QA, classified by the actor;
        // - QA-by-flag credential lacking the role on the REAL business         -> QA, classified by the actor;
        // - QA session (confined) refused on the real business, channel app.qa  -> QA.
        const agent = (token: string, cap: string, tenant: string, input: any = {}) => api.post(`/foulad/agent/invoke/${cap}`, { tenant, input, idempotency_key: `it-${Math.random().toString(36).slice(2, 12)}` }, H(token))
        expect((await agent(ctx.realCred.token, "catalog.products.search", "lookalike-missing")).status).toBe(403)
        expect((await agent(ctx.qaSeatCred.token, "catalog.products.search", "realco")).status).toBe(403)
        expect((await agent(ctx.qaFlagCred.token, "catalog.products.create", "realco", { title: "x" })).status).toBe(403)
        expect((await api.post(`/sedra/app/invoke/catalog.products.search`, { tenant: "realco", input: {} }, H(ctx.qaSession))).status).toBe(403)

        // Recorded outcomes on businesses and without a business (append-only audit rows, as the pipeline writes them).
        const row = (o: any) => ({ actor_type: "user", actor_id: adminId, tenant_id: real.id, capability: "orders.get", action_class: "read", channel: "app", ...o })
        await gov.createAuditLogs([
          row({ status: "failed", error: "internal: Operation failed" }), // production server error
          row({ status: "failed", error: "not_found: Order not found" }), // production application failure
          row({ status: "failed", error: "conflict: Already fulfilled", action_class: "write" }), // production application failure
          row({ status: "denied", error: "invalid_input: Input failed validation" }), // production client validation
          row({ status: "denied", error: "not_found: Unknown capability \"x\"" }), // production client validation
          row({ status: "denied", error: "forbidden: Missing scope orders:write" }), // production security refusal
          row({ status: "denied", error: "rate_limited: Rate limit exceeded" }), // production security refusal
          row({ status: "denied", error: null, action_class: "sensitive", channel: "admin" }), // production approval rejection
          row({ status: "failed", error: "unavailable: Provider down", tenant_id: lookalike.id }), // production (qa- handle, no flag)
          row({ status: "failed", error: "internal: boom", actor_id: ctx.realUser, tenant_id: null }), // production (no business; real person)
          row({ status: "success" }), // not a problem
          row({ status: "failed", error: "internal: boom", tenant_id: flagged.id }), // QA: test business
          row({ status: "failed", error: "internal: boom", actor_id: ctx.qaUser, tenant_id: null }), // QA: flagged person, no business
          row({ status: "denied", error: "invalid_input: bad", channel: "mcp.qa", actor_id: "anything", tenant_id: null }), // QA: .qa channel
        ])

        // Approvals.
        const apr = (o: any) => ({ tenant_id: real.id, capability: "catalog.products.delete", input: {}, requested_by_type: "api_client", requested_by_id: ctx.realCred.id, expires_at: new Date(Date.now() + 864e5), ...o })
        await gov.createApprovalRequests([
          apr({}), // production
          apr({ tenant_id: lookalike.id }), // production (qa- handle, no flag)
          apr({ tenant_id: flagged.id }), // QA: test business
          apr({ requested_by_type: "user.qa", requested_by_id: ctx.qaUser }), // QA: made by a QA session
          apr({ requested_by_type: "api_client", requested_by_id: ctx.qaFlagCred.id }), // QA: flagged credential on a real business
          apr({ status: "rejected" }), // not pending
        ])

        // Seller applications.
        const app = (o: any) => ({ kind: "own_store", business_name: "Shop", status: "pending", ...o })
        const [realApp, , , withdrawn] = await access.createVendorApplications([
          app({ applicant_user_id: ctx.realUser, applicant_email: "qa-tester@example.com" }), // production (reserved-looking email, not flagged)
          app({ applicant_user_id: ctx.qaUser }), // QA: flagged applicant
          app({ applicant_user_id: adminId, kind: "marketplace_vendor", target_tenant_id: market.id }), // QA: test marketplace
          app({ applicant_user_id: adminId, status: "withdrawn" }), // not pending
        ])
        Object.assign(ctx, { realApp, withdrawn })
      })

      const overview = async (q = "") => {
        const r = await api.get(`/sedra/app/admin/overview${q}`, H(ctx.admin))
        expect(r.status).toBe(200)
        return r.data
      }

      it("separates server errors, application failures, validation, security refusals and QA (default: production only)", async () => {
        const o = await overview()
        expect(o.test_data_included).toBe(false)
        expect(o.problems_24h.production).toEqual({ server_errors: 3, application_failures: 2, client_validation: 2, security_refusals: 3, approval_rejections: 1, total: 11 })
        expect(o.problems_24h.qa).toEqual({ server_errors: 2, application_failures: 0, client_validation: 1, security_refusals: 3, approval_rejections: 0, total: 6 })
        expect(o.problems_24h.headline).toMatchObject({ count: 5, includes: ["server_errors", "application_failures"] })
        expect(o.problems_24h.server_errors).toBe(3)
        expect(o.problems_24h.total).toBe(11)
        // Existing field kept, production only.
        expect(o.operations_24h.failed_or_denied).toBe(11)
        expect(o.operations_24h.by_channel_and_status.some((r: any) => /\.qa$/.test(r.channel))).toBe(false)
        expect(o.qa_activity.problems_24h.total).toBe(6)
        expect(o.recent_activity.every((a: any) => a.is_test === false)).toBe(true)
        expect(o.recent_activity.some((a: any) => a.tenant_id === ctx.flagged.id)).toBe(false)
      })

      it("excludes QA approvals and seller applications by default and counts them under QA", async () => {
        const o = await overview()
        expect(o.approvals).toMatchObject({ pending: 2, production_pending: 2, qa_pending: 3, production_actionable: 2 })
        expect(o.waiting_list).toMatchObject({ pending: 1, production_pending: 1, qa_pending: 2 })
        expect(o.qa_activity).toMatchObject({ approvals_pending: 3, seller_applications_pending: 2 })

        const me = (await api.get("/sedra/app/me", H(ctx.admin))).data
        // The badge equals what GET /approvals lists: the approvals of businesses the person is a member of, never a test
        // business's (qa-visibility.ts). A platform role alone adds none (P0 2026-12-05); the admin API is platform-wide.
        expect(me.pending_approvals).toBe(0)
        expect(me.pending_applications).toBe(1)

        const list = (await api.get("/sedra/app/admin/applications", H(ctx.admin))).data
        expect(list.applications.map((a: any) => a.id)).toEqual([ctx.realApp.id])
        expect(list.excluded_test_applications).toBe(2)
        const all = (await api.get("/sedra/app/admin/applications?include_test=1", H(ctx.admin))).data
        expect(all.applications).toHaveLength(3)
        expect(all.applications.filter((a: any) => a.is_test)).toHaveLength(2)
      })

      it("include_test=1 adds QA activity back", async () => {
        const o = await overview("?include_test=1")
        expect(o.test_data_included).toBe(true)
        expect(o.problems_24h.total).toBe(17)
        expect(o.problems_24h.security_refusals).toBe(6)
        expect(o.problems_24h.headline.count).toBe(5 + 2)
        expect(o.approvals.pending).toBe(5)
        expect(o.waiting_list.pending).toBe(3)
        expect(o.operations_24h.failed_or_denied).toBe(17)
      })

      it("a genuine real-business error, approval and application are always counted; withdrawal removes the application", async () => {
        const gov: any = getContainer().resolve(AGENT_GOVERNANCE_MODULE)
        const before = await overview()
        await gov.createAuditLogs({ actor_type: "api_client", actor_id: ctx.realCred.id, tenant_id: ctx.real.id, capability: "orders.list", action_class: "read", status: "failed", error: "internal: Operation failed", channel: "mcp" })
        const after = await overview()
        expect(after.problems_24h.production.server_errors).toBe(before.problems_24h.production.server_errors + 1)
        expect(after.problems_24h.headline.count).toBe(before.problems_24h.headline.count + 1)

        // The applicant withdraws through the customer-side endpoint: status withdrawn, nothing deleted.
        const applicantSession = (await issueSession(getContainer(), ctx.realUser, "email")).access_token
        const w = await api.post(`/sedra/app/applications/${ctx.realApp.id}/withdraw`, {}, H(applicantSession))
        expect(w.status).toBe(200)
        expect(w.data.status).toBe("withdrawn")
        expect((await overview()).waiting_list.production_pending).toBe(0)
        const [still] = await (getContainer().resolve(APP_ACCESS_MODULE) as any).listVendorApplications({ id: ctx.realApp.id })
        expect(still.status).toBe("withdrawn")
      })

      it("QA sessions flag the person; credentials issued by test identities or on test businesses only carry the flag", async () => {
        const c = getContainer()
        const [u] = await (c.resolve(Modules.USER) as any).listUsers({ id: ctx.qaUser })
        expect(u.metadata?.sedra_qa_identity).toBe(true)
        const [r] = await (c.resolve(Modules.USER) as any).listUsers({ id: ctx.realUser })
        expect(r.metadata?.sedra_qa_identity).not.toBe(true)

        const tenants: any = c.resolve(TENANT_MODULE)
        // A test identity seats credentials on a permanent QA business only (qa-scope.ts).
        const qaShop = (await provisionTenant(c, { handle: "qa-shop", name: "QA Shop" })).tenant
        await tenants.updateTenants({ id: qaShop.id, settings: { ...(qaShop.settings ?? {}), test_business: true } })
        const qaIssued = await issueApiClient(c, { type: "user", id: ctx.qaUser, scopes: "*", platformAdmin: false, memberships: { [qaShop.id]: "owner" } } as any, { name: "qa", kind: "ai_assistant", preset: "read_only", tenants: [{ tenant: qaShop.id, role: "viewer" }], expires_in_days: 1 })
        const realIssued = await issueApiClient(c, { type: "user", id: ctx.realUser, scopes: "*", platformAdmin: false, memberships: { [ctx.real.id]: "owner" } } as any, { name: "real", kind: "ai_assistant", preset: "read_only", tenants: [{ tenant: ctx.real.id, role: "viewer" }], expires_in_days: 1 })
        const [qa] = await tenants.listApiClients({ id: qaIssued.api_client.id })
        const [real] = await tenants.listApiClients({ id: realIssued.api_client.id })
        expect(qa.test_identity).toBe(true)
        expect(real.test_identity).toBe(false)
      })

      it("a flag never hides a genuine fault on a real business; unflagging a test business brings it back", async () => {
        const c = getContainer()
        const gov: any = c.resolve(AGENT_GOVERNANCE_MODULE)
        const before = (await overview()).problems_24h
        // Credential stored as a test identity, server error on a REAL business: production (a flag never hides it).
        await gov.createAuditLogs({ actor_type: "api_client", actor_id: ctx.qaFlagCred.id, tenant_id: ctx.real.id, capability: "orders.list", action_class: "read", status: "failed", error: "internal: Operation failed", channel: "mcp" })
        // Credential that is QA only by its seats, server error on its (still flagged) test business: QA.
        await gov.createAuditLogs({ actor_type: "api_client", actor_id: ctx.qaSeatCred.id, tenant_id: ctx.flagged.id, capability: "orders.list", action_class: "read", status: "failed", error: "conflict: Already fulfilled", channel: "mcp" })
        let o = (await overview()).problems_24h
        expect(o.production.server_errors).toBe(before.production.server_errors + 1)
        expect(o.qa.application_failures).toBe(before.qa.application_failures + 1)

        // The test business is later unflagged: its rows, and its credential's rows, are production again.
        const tenants: any = c.resolve(TENANT_MODULE)
        const [t] = await tenants.listTenants({ id: ctx.flagged.id })
        await tenants.updateTenants({ id: t.id, settings: { ...(t.settings ?? {}), test_business: false } })
        o = (await overview()).problems_24h
        expect(o.production.application_failures).toBe(before.production.application_failures + 1)
        expect(o.production.server_errors).toBe(before.production.server_errors + 1 + 1) // + the earlier internal row on that business
        expect(o.qa.application_failures).toBe(0)

        // A credential issued later by a real owner on test businesses only is NOT stored as a test identity.
        await tenants.updateTenants({ id: t.id, settings: { ...(t.settings ?? {}), test_business: true } })
        const issued = await issueApiClient(c, { type: "user", id: ctx.realUser, scopes: "*", platformAdmin: false, memberships: { [ctx.flagged.id]: "owner" } } as any, { name: "owner-on-test", kind: "ai_assistant", preset: "read_only", tenants: [{ tenant: ctx.flagged.id, role: "viewer" }], expires_in_days: 1 })
        const [row] = await tenants.listApiClients({ id: issued.api_client.id })
        expect(row.test_identity).toBe(false)
      })

      it("admin approvals and the applicant queue count production by default", async () => {
        const list = (await api.get("/sedra/app/admin/approvals?status=pending", H(ctx.admin))).data
        expect(list.count).toBe(2)
        expect(list.approvals).toHaveLength(2)
        expect(list.approvals.every((a: any) => a.is_test === false)).toBe(true)
        expect(list.excluded_test_approvals).toBe(3)
        // include_test=1 is ignored on approvals: QA approvals are reachable through QA sessions only.
        const all = (await api.get("/sedra/app/admin/approvals?status=pending&include_test=1", H(ctx.admin))).data
        expect(all.count).toBe(2)
        expect(all.approvals.filter((a: any) => a.is_test)).toHaveLength(0)
        expect(all.excluded_test_approvals).toBe(3)
        const page = (await api.get("/sedra/app/admin/approvals?status=pending&limit=1", H(ctx.admin))).data
        expect(page.approvals).toHaveLength(1)
        expect(page.next_cursor).toBeTruthy()

        const applicant = (await issueSession(getContainer(), ctx.realUser, "email")).access_token
        expect((await api.get("/sedra/app/applications", H(applicant))).data.pending_in_queue).toBe(1)
        expect((await api.get("/sedra/app/applications?include_test=1", H(applicant))).data.pending_in_queue).toBe(1) // not an admin
        // Merchant routes never run in the platform context (P0 2026-12-05): the QA queue is not added for an admin here.
        expect((await api.get("/sedra/app/applications?include_test=1", H(ctx.admin))).data.pending_in_queue).toBe(1)
      })

      it("the predeploy QA metrics audit is a dry run that logs aggregates and hashes only", async () => {
        const c = getContainer()
        const gov: any = c.resolve(AGENT_GOVERNANCE_MODULE)
        const access: any = c.resolve(APP_ACCESS_MODULE)
        const [, auditBefore] = await gov.listAndCountAuditLogs({})
        const appsBefore = await access.listVendorApplications({}, { take: 100 })
        const qa1T = (await provisionTenant(c, { handle: "qa-sedra-app-1", name: "QA Sedra App One" })).tenant
        await (c.resolve(TENANT_MODULE) as any).updateTenants({ id: qa1T.id, settings: { ...(qa1T.settings ?? {}), test_business: true } })
        const customers: any = c.resolve(Modules.CUSTOMER)
        const [realShopper, qaShopper] = await customers.createCustomers([
          { email: "layla.real@gmail.com", has_account: true, first_name: "Layla" },
          { email: "qa-shopper@sedra-qa.test", has_account: true, metadata: { sedra_qa_identity: true } },
        ])
        const link: any = c.resolve(ContainerRegistrationKeys.LINK)
        await link.create([realShopper, qaShopper].map((cu: any) => ({ foulad_tenant: { foulad_tenant_id: qa1T.id }, [Modules.CUSTOMER]: { customer_id: cu.id } })))
        await (c.resolve(TENANT_MODULE) as any).createTenantMembers({ tenant_id: qa1T.id, actor_type: "api_client", actor_id: ctx.realCred.id, role: "viewer" })
        const lines: string[] = []
        const logger = { info: (m: string) => lines.push(m), warn: (m: string) => lines.push(`WARN ${m}`), error: (m: string) => lines.push(`ERROR ${m}`) }
        const container = { resolve: (k: string) => (k === "logger" ? logger : c.resolve(k)) }
        await qaMetricsAuditScript({ container } as any)
        expect(lines).toHaveLength(1)
        expect(lines[0].startsWith("[sedra] QA metrics audit (dry run, nothing changed): ")).toBe(true)
        const report = JSON.parse(lines[0].slice(lines[0].indexOf("{")))
        // The three permanent QA businesses only; noqat and arab-backup are real businesses, reported apart as real
        // (no local fixture uses their handles: they are real production businesses).
        const [qs, qm, qa1] = report.businesses
        expect([qs.handle, qm.handle, qa1.handle]).toEqual(["qa-shop", "qa-market", "qa-sedra-app-1"])
        expect(qs).toMatchObject({ classification: "permanent_qa", exists: false })
        expect(report.real_businesses_formerly_used_by_suites).toEqual([{ handle: "noqat", classification: "real", exists: false }, { handle: "arab-backup", classification: "real", exists: false }])
        expect(qa1).toMatchObject({ handle: "qa-sedra-app-1", exists: true, found_by: "handle", flags: { test_business: true } })
        expect(qa1.customers).toMatchObject({ linked: 2, without_test_flag: 1, registered_non_test_email: 1 })
        expect(qa1.credentials).toMatchObject({ total: 1, test_identity_flagged: 0, also_on_non_test_business: 1, active: 1 })
        expect(qa1.orders).toMatchObject({ valid_orders: 0 })
        expect(qa1.financial_transactions).toMatchObject({ live_payment_accounts: 0 })
        expect(qa1.marketplace).toHaveProperty("listings")
        expect(qa1.created_by).toMatchObject({ source: "owner_membership", owners: 0 })
        expect(report.qa_seller_applications.would_withdraw).toMatchObject({ count: 2, by_target: { none: 1, test_business: 1 }, by_applicant: { test_identity: 1, not_flagged: 1 } })
        expect(report.qa_seller_applications.would_withdraw.id_hashes.every((h: string) => /^[0-9a-f]{12}$/.test(h))).toBe(true)
        expect(report.qa_handles_without_test_business_flag.count).toBe(1) // qa-lookalike
        // Every section ran (no query errors).
        expect(lines[0]).not.toMatch(/"error"/)
        expect(qa1.orders).toMatchObject({ valid_orders: 0 })
        expect(qa1.storefront).toHaveProperty("website_published")
        expect(qa1.financial_transactions).toMatchObject({ live_enabled: 0, live_payment_accounts: 0 })
        expect(qa1.marketplace).toHaveProperty("participations_as_merchant")
        expect(qa1.plan).toHaveProperty("billing_plan_code")
        // No ids, emails or names in the log.
        expect(lines[0]).not.toMatch(/@|Noqat Trading|Real Co|QA Sedra App One|Layla|gmail|vapp_|apic_|cus_|ten_[0-9A-Z]{6}|user_[0-9A-Z]{6}/)
        // Nothing changed.
        const [, auditAfter] = await gov.listAndCountAuditLogs({})
        expect(auditAfter).toBe(auditBefore)
        const appsAfter = await access.listVendorApplications({}, { take: 100 })
        expect(appsAfter.map((a: any) => `${a.id}:${a.status}`).sort()).toEqual(appsBefore.map((a: any) => `${a.id}:${a.status}`).sort())
      })

      it("qa-shop and qa-market are absent from every production figure by default and present with include_test=1", async () => {
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        const flag = async (t: any, extra: any = {}) => tenants.updateTenants({ id: t.id, ...extra, settings: { ...(t.settings ?? {}), test_business: true, ...(extra.settings ?? {}) } })
        const qaShop = (await provisionTenant(c, { handle: "qa-shop", name: "QA Shop" })).tenant
        const qaMarket = (await provisionTenant(c, { handle: "qa-market", name: "QA Market" })).tenant
        await flag(qaShop)
        await flag(qaMarket, { mode: "marketplace" })
        const realMarket = (await provisionTenant(c, { handle: "realmarket", name: "Real Market" })).tenant
        await tenants.updateTenants({ id: realMarket.id, mode: "marketplace" })
        const get = async (path: string) => { const r = await api.get(path, H(ctx.admin)); expect(r.status).toBe(200); return r.data }
        const handles = (list: any[]) => list.map((t: any) => t.handle)

        // Merchant directory.
        // The plain list (what iOS Build 12 loads and searches on the device) carries the permanent QA businesses,
        // labelled, and nothing else that is a test business; test=exclude is production only.
        const otherQa = (await provisionTenant(c, { handle: "qa-historical-dir", name: "QA Historical" })).tenant
        await flag(otherQa)
        const plain = (await get("/sedra/app/admin/tenants?limit=100")).tenants
        expect(handles(plain)).toEqual(expect.arrayContaining(["qa-shop", "qa-market", "realco"]))
        expect(handles(plain)).not.toContain("qa-historical-dir")
        expect(plain.filter((t: any) => t.handle.startsWith("qa-")).every((t: any) => t.is_test_business === true)).toBe(true)
        expect(plain.find((t: any) => t.handle === "realco").is_test_business).toBe(false)
        const excluded = handles((await get("/sedra/app/admin/tenants?limit=100&test=exclude")).tenants)
        expect(excluded).not.toContain("qa-shop")
        expect(excluded).not.toContain("qa-market")
        expect(excluded).toContain("realco")
        expect(handles((await get("/sedra/app/admin/tenants?limit=100&test=only")).tenants)).toContain("qa-historical-dir")
        expect(handles((await get("/sedra/app/admin/tenants?limit=100&include_test=1")).tenants)).toEqual(expect.arrayContaining(["qa-shop", "qa-market", "realco"]))
        expect(handles((await get("/sedra/app/admin/tenants?limit=100&test=only")).tenants)).toEqual(expect.arrayContaining(["qa-shop", "qa-market"]))

        // Marketplace participation (admin list).
        const mkt: any = c.resolve(MARKETPLACE_MODULE)
        await mkt.createMarketplaceParticipations([
          { marketplace_tenant_id: qaMarket.id, merchant_tenant_id: qaShop.id, status: "approved", requested_by: "test" },
          { marketplace_tenant_id: realMarket.id, merchant_tenant_id: ctx.real.id, status: "pending", requested_by: "test" },
        ])
        const part = await get("/sedra/app/admin/marketplace/participations")
        expect(part.participations.map((p: any) => p.marketplace.handle)).toEqual(["realmarket"])
        expect(part.excluded_test_participations).toBe(1)
        const partAll = await get("/sedra/app/admin/marketplace/participations?include_test=1")
        expect(partAll.participations).toHaveLength(2)
        expect(partAll.participations.find((p: any) => p.marketplace.handle === "qa-market").is_test).toBe(true)
        // A real merchant never sees qa-market among the marketplaces it can join.
        const marketplaces = (await api.get("/sedra/app/marketplaces", H(ctx.admin))).data.marketplaces
        expect(handles(marketplaces)).not.toContain("qa-market")

        // Customer statistics: a shopper only of qa-shop (ordinary email) and a flagged shopper are not customers.
        const customers: any = c.resolve(Modules.CUSTOMER)
        const [real, qaOnly, flagged] = await customers.createCustomers([
          { email: "maryam@realmail.bh", has_account: true },
          { email: "sam@shopper.bh", has_account: true },
          { email: "kim@shopper.bh", has_account: true, metadata: { sedra_qa_identity: true } },
        ])
        const link: any = c.resolve(ContainerRegistrationKeys.LINK)
        await link.create([
          { foulad_tenant: { foulad_tenant_id: ctx.real.id }, [Modules.CUSTOMER]: { customer_id: real.id } },
          { foulad_tenant: { foulad_tenant_id: qaShop.id }, [Modules.CUSTOMER]: { customer_id: qaOnly.id } },
          { foulad_tenant: { foulad_tenant_id: qaMarket.id }, [Modules.CUSTOMER]: { customer_id: flagged.id } },
        ])
        const cs = await get("/sedra/app/admin/customers")
        expect(cs.totals).toMatchObject({ unique_registered_customers: 1, business_relationships: 1, excluded_test_identities: 2 })
        expect(cs.customers.map((x: any) => x.id)).toEqual([real.id])
        const csAll = await get("/sedra/app/admin/customers?include_test=1")
        expect(csAll.customers).toHaveLength(3)
        expect(csAll.customers.filter((x: any) => x.is_test_identity)).toHaveLength(2)

        // AI usage: QA spend is real (in the budget) but not in the production breakdown.
        const now = new Date(), period = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`
        const run = (tenant_id: string, usd: number) => ({ tenant_id, period, purpose: "test", trigger_type: "person", provider: "anthropic", model: "m", status: "succeeded", reserved_usd_e4: usd, actual_usd_e4: usd })
        await (c.resolve(AI_EXECUTION_MODULE) as any).createAiRuns([run(ctx.real.id, 100), run(qaShop.id, 50)])
        const ai = await get(`/sedra/app/admin/native-ai/usage?period=${period}`)
        expect(Object.keys(ai.by.business)).toEqual([ctx.real.id])
        expect(ai).toMatchObject({ committed_usd_e4: 150, production_committed_usd_e4: 100, test_data_included: false, qa: { runs: 1, used_usd_e4: 50 } })
        const aiAll = await get(`/sedra/app/admin/native-ai/usage?period=${period}&include_test=1`)
        expect(Object.keys(aiAll.by.business).sort()).toEqual([ctx.real.id, qaShop.id].sort())
        expect(aiAll).toMatchObject({ committed_usd_e4: 150, production_committed_usd_e4: 100 })

        // MCP / credential usage: QA credentials and their calls are summarised apart.
        const mcp = await get("/sedra/app/admin/mcp?days=1")
        const ids = mcp.credentials.map((x: any) => x.id)
        expect(ids).toContain(ctx.realCred.id)
        expect(ids).not.toContain(ctx.qaSeatCred.id)
        expect(ids).not.toContain(ctx.qaFlagCred.id)
        expect(mcp.excluded_test_credentials).toBe(2)
        expect(mcp.qa.calls.denied).toBe(2)
        const mcpAll = await get("/sedra/app/admin/mcp?days=1&include_test=1")
        expect(mcpAll.credentials.find((x: any) => x.id === ctx.qaSeatCred.id)).toMatchObject({ is_test: true, calls: { denied: 1 } })

        // Operational error counts, approvals and the waiting list: QA on qa-shop stays under qa_activity.
        const gov: any = c.resolve(AGENT_GOVERNANCE_MODULE)
        const before = (await get("/sedra/app/admin/overview")).problems_24h.production.total
        await gov.createAuditLogs({ actor_type: "user", actor_id: "u_any", tenant_id: qaShop.id, capability: "orders.get", action_class: "read", status: "failed", error: "internal: boom", channel: "app" })
        await gov.createApprovalRequests({ tenant_id: qaMarket.id, capability: "catalog.products.delete", input: {}, requested_by_type: "api_client", requested_by_id: ctx.realCred.id, expires_at: new Date(Date.now() + 864e5) })
        const ov = await get("/sedra/app/admin/overview")
        expect(ov.problems_24h.production.total).toBe(before)
        expect(ov.qa_activity.problems_24h.server_errors).toBe(3)
        expect(ov.approvals.production_pending).toBe(2)
        const ovAll = await get("/sedra/app/admin/overview?include_test=1")
        expect(ovAll.approvals.pending).toBe(6)
      })

      it("merchant directory: a search finds a test business by default; the plain list carries the suspended permanent QA business; test=exclude does not", async () => {
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        const qa = (await provisionTenant(c, { handle: "qa-sedra-app-1", name: "QA Sedra App" })).tenant
        await tenants.updateTenants({ id: qa.id, status: "suspended", settings: { ...(qa.settings ?? {}), test_business: true } })
        const list = async (q: string) => { const r = await api.get(`/sedra/app/admin/tenants${q}`, H(ctx.admin)); expect(r.status).toBe(200); return r.data.tenants.map((t: any) => t.handle) }
        expect(await list("?q=qa-sedra-app-1")).toEqual(["qa-sedra-app-1"]) // iOS Build 12 sends no test parameter
        expect(await list("?q=QA%20Sedra")).toEqual(["qa-sedra-app-1"])
        // iOS Build 12 loads the plain list and searches it on the device: the suspended permanent QA business must be in it.
        const plain = (await api.get(`/sedra/app/admin/tenants?limit=100`, H(ctx.admin))).data.tenants
        expect(plain.find((t: any) => t.handle === "qa-sedra-app-1")).toMatchObject({ status: "suspended", is_test_business: true })
        expect(await list("?limit=100&test=exclude")).not.toContain("qa-sedra-app-1")
        // A flagged business that is not on the permanent list stays out of the plain list.
        const other = (await provisionTenant(c, { handle: "qa-sedra-app-2", name: "QA Sedra App Two" })).tenant
        await tenants.updateTenants({ id: other.id, settings: { ...(other.settings ?? {}), test_business: true } })
        expect(await list("?limit=100")).not.toContain("qa-sedra-app-2")
        expect(await list("?q=qa-sedra-app-2")).toEqual(["qa-sedra-app-2"])
        expect(await list("?q=qa-sedra-app-1&test=exclude")).toEqual([])
        expect(await list("?q=qa-sedra-app-1&include_test=0")).toEqual([])
        expect(await list("?q=qa-sedra-app-1&test=only")).toEqual(["qa-sedra-app-1"])
        expect(await list("?q=%20")).not.toContain("qa-sedra-app-2") // a blank search does not widen the list to every test business
      })

      it("record lookups are never filtered: a test customer's detail is 200 for the admin and for the merchant of the test business", async () => {
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        const qaShop = (await provisionTenant(c, { handle: "qa-shop", name: "QA Shop" })).tenant
        await tenants.updateTenants({ id: qaShop.id, settings: { ...(qaShop.settings ?? {}), test_business: true } })
        const [qaOnly, flagged] = await (c.resolve(Modules.CUSTOMER) as any).createCustomers([
          { email: "sam@shopper.bh", has_account: true },
          { email: "kim@shopper.bh", has_account: true, metadata: { sedra_qa_identity: true } },
        ])
        const link: any = c.resolve(ContainerRegistrationKeys.LINK)
        await link.create([qaOnly, flagged].map((cu: any) => ({ foulad_tenant: { foulad_tenant_id: qaShop.id }, [Modules.CUSTOMER]: { customer_id: cu.id } })))
        const merchantId = await user("owner@qa-shop-merchant.bh")
        await tenants.createTenantMembers({ tenant_id: qaShop.id, actor_type: "user", actor_id: merchantId, role: "owner" })
        const merchant = (await issueSession(c, merchantId, "email")).access_token

        // Hidden from the platform's production directory by default...
        expect((await api.get("/sedra/app/admin/customers", H(ctx.admin))).data.customers.map((x: any) => x.id)).not.toContain(qaOnly.id)
        for (const cu of [qaOnly, flagged]) {
          // ...but a lookup by id is unchanged, for the platform admin and for the merchant of the (test) business.
          expect((await api.get(`/sedra/app/admin/customers/${cu.id}`, H(ctx.admin))).status).toBe(200)
          expect((await api.get(`/sedra/app/businesses/qa-shop/customers/${cu.id}`, H(merchant))).status).toBe(200)
          // Not a member: the merchant workspace is closed to a platform administrator (P0 2026-12-05).
          expect((await api.get(`/sedra/app/businesses/qa-shop/customers/${cu.id}`, H(ctx.admin))).status).toBe(403)
        }
        // The merchant's own list on its own (test) business shows all its customers.
        const own = await api.get("/sedra/app/businesses/qa-shop/customers", H(merchant))
        expect(own.status).toBe(200)
        expect(own.data.customers.map((x: any) => x.id).sort()).toEqual([qaOnly.id, flagged.id].sort())
        // And the admin's per-business list for the test business is not filtered either.
        const perBusiness = await api.get(`/sedra/app/admin/tenants/qa-shop/customers`, H(ctx.admin))
        expect(perBusiness.status).toBe(200)
      })

      it("shopper-writable metadata never hides a customer from the directory", async () => {
        const c = getContainer()
        const link: any = c.resolve(ContainerRegistrationKeys.LINK)
        // A real customer whose metadata carries the QA key (as a shopper could have written it before this fix).
        const [selfFlagged] = await (c.resolve(Modules.CUSTOMER) as any).createCustomers([{ email: "noor@realmail.bh", has_account: true, metadata: { sedra_qa_identity: true } }])
        await link.create({ foulad_tenant: { foulad_tenant_id: ctx.real.id }, [Modules.CUSTOMER]: { customer_id: selfFlagged.id } })
        const dir = (await api.get("/sedra/app/admin/customers", H(ctx.admin))).data
        expect(dir.customers.map((x: any) => x.id)).toContain(selfFlagged.id)
        expect(dir.totals.unique_registered_customers).toBe(1)
        // Stripping sedra_* keys from Store API customer writes is #76's middleware; this suite only proves the
        // directory never trusts the key.
      })

      it("the MCP page lists a QA credential's genuine faults on a real business", async () => {
        const gov: any = getContainer().resolve(AGENT_GOVERNANCE_MODULE)
        await gov.createAuditLogs({ actor_type: "api_client", actor_id: ctx.qaFlagCred.id, tenant_id: ctx.real.id, capability: "orders.list", action_class: "read", status: "failed", error: "internal: Operation failed", channel: "mcp" })
        const mcp = (await api.get("/sedra/app/admin/mcp?days=1", H(ctx.admin))).data
        const row = mcp.credentials.find((x: any) => x.id === ctx.qaFlagCred.id)
        expect(row).toMatchObject({ is_test: true, calls: { failed: 1, denied: 0 } }) // its QA denial stays under qa
        expect(mcp.credentials.map((x: any) => x.id)).not.toContain(ctx.qaSeatCred.id) // no production calls: hidden
        expect(mcp.qa.production_calls_by_qa_credentials.failed).toBe(1)
        expect(mcp.excluded_test_credentials).toBe(1)
      })

      it("QA isolation monitor counts a real-email customer even if its metadata claims QA", async () => {
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        const qaShop = (await provisionTenant(c, { handle: "qa-shop", name: "QA Shop" })).tenant
        await tenants.updateTenants({ id: qaShop.id, settings: { ...(qaShop.settings ?? {}), test_business: true } })
        const [cu] = await (c.resolve(Modules.CUSTOMER) as any).createCustomers([{ email: "rami@realmail.bh", has_account: true, metadata: { sedra_qa_identity: true } }])
        await (c.resolve(ContainerRegistrationKeys.LINK) as any).create({ foulad_tenant: { foulad_tenant_id: qaShop.id }, [Modules.CUSTOMER]: { customer_id: cu.id } })
        await qaIsolationMonitorJob(c as any)
        const [row] = await (c.resolve(AGENT_GOVERNANCE_MODULE) as any).listJobRuns({ name: "qa-isolation-monitor" })
        expect(row.details.snapshot["qa-shop"]).toMatchObject({ non_test_customers: 1 })
      })

      it("builds the audit-log index concurrently: audit writes continue and none is lost", async () => {
        const c = getContainer()
        const knex: any = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
        const gov: any = c.resolve(AGENT_GOVERNANCE_MODULE)
        await knex.raw(`drop index if exists "${AUDIT_CREATED_AT_INDEX}"`)
        await knex.raw(`insert into foulad_audit_log (id, actor_type, actor_id, tenant_id, capability, action_class, status, channel, duration_ms, created_at, updated_at)
                        select 'aud_bulk_' || g, 'user', 'u', null, 'x', 'read', 'success', 'app', 0, now() - (g || ' seconds')::interval, now() from generate_series(1, 150000) g`)
        const latencies: number[] = []
        const writes = (async () => {
          for (let i = 0; i < 60; i++) {
            const t0 = Date.now()
            await gov.createAuditLogs({ actor_type: "user", actor_id: "writer", tenant_id: null, capability: `during.index.${i}`, action_class: "read", status: "success", channel: "app" })
            latencies.push(Date.now() - t0)
          }
        })()
        const [outcome] = await Promise.all([ensureAuditLogCreatedAtIndex(c), writes])
        expect(outcome.status).toBe("created")
        const { rows: [ix] } = await knex.raw(`select i.indisvalid from pg_class c join pg_index i on i.indexrelid = c.oid where c.relname = ?`, [AUDIT_CREATED_AT_INDEX])
        expect(ix.indisvalid).toBe(true)
        const [, written] = await gov.listAndCountAuditLogs({ actor_id: "writer" })
        expect(written).toBe(60) // no audit write was lost
        expect(Math.max(...latencies)).toBeLessThan(2000) // and none waited on the build
        expect((await ensureAuditLogCreatedAtIndex(c)).status).toBe("exists") // idempotent
      })

      it("an index build that cannot get its lock gives up quickly, leaves no invalid index and never throws", async () => {
        const c = getContainer()
        const knex: any = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
        await knex.raw(`drop index if exists "${AUDIT_CREATED_AT_INDEX}"`)
        const holder = await knex.client.acquireConnection()
        try {
          await holder.query("begin")
          await holder.query("lock table foulad_audit_log in share mode") // conflicts with CREATE INDEX CONCURRENTLY
          const t0 = Date.now()
          const outcome = await ensureAuditLogCreatedAtIndex(c, { lockTimeoutMs: 300 })
          expect(outcome.status).toBe("failed")
          expect(Date.now() - t0).toBeLessThan(10_000)
        } finally {
          await holder.query("rollback")
          await knex.client.releaseConnection(holder)
        }
        const { rows } = await knex.raw(`select 1 from pg_class where relname = ?`, [AUDIT_CREATED_AT_INDEX])
        expect(rows).toHaveLength(0)
        // The overview still works without the index.
        expect((await api.get("/sedra/app/admin/overview", H(ctx.admin))).status).toBe(200)
      })

      it("QA isolation monitor: no alert when unchanged; alerts on a removed flag or a real customer; writes no business data", async () => {
        const c = getContainer()
        const tenants: any = c.resolve(TENANT_MODULE)
        const knex: any = c.resolve(ContainerRegistrationKeys.PG_CONNECTION)
        const qaShop = (await provisionTenant(c, { handle: "qa-shop", name: "QA Shop" })).tenant
        await tenants.updateTenants({ id: qaShop.id, settings: { ...(qaShop.settings ?? {}), test_business: true } })
        const qaMarket = (await provisionTenant(c, { handle: "qa-market", name: "QA Market" })).tenant
        await tenants.updateTenants({ id: qaMarket.id, settings: { ...(qaMarket.settings ?? {}), test_business: true } })
        const qaShopper = (await (c.resolve(Modules.CUSTOMER) as any).createCustomers({ email: "shopper@sedra-qa.test", has_account: true }))
        const link: any = c.resolve(ContainerRegistrationKeys.LINK)
        await link.create({ foulad_tenant: { foulad_tenant_id: qaShop.id }, [Modules.CUSTOMER]: { customer_id: qaShopper.id } })

        const businessRows = async () => {
          const q = async (sql: string) => JSON.stringify((await knex.raw(sql)).rows)
          return [
            await q(`select id, handle, status, settings, updated_at from foulad_tenant order by id`),
            await q(`select id, updated_at, metadata from customer order by id`),
            await q(`select count(*) from foulad_audit_log`), await q(`select count(*) from "order"`),
            await q(`select count(*) from foulad_tenant_member`), await q(`select count(*) from foulad_marketplace_participation`),
          ].join("|")
        }
        const notifications = async () => (await knex.raw(`select count(*)::int as n from foulad_app_notification where type = 'qa_monitoring'`)).rows[0].n
        const lastDetails = async () => (await (c.resolve(AGENT_GOVERNANCE_MODULE) as any).listJobRuns({ name: "qa-isolation-monitor" }))[0].details

        const before = await businessRows()
        await qaIsolationMonitorJob(c as any) // baseline
        let d = await lastDetails()
        expect(d.baseline).toBe(true)
        expect(d.snapshot["qa-shop"]).toMatchObject({ exists: true, test_business: true, non_test_customers: 0, credentials_on_real_businesses: 0 })
        expect(d.snapshot["qa-sedra-app-1"]).toEqual({ exists: false })
        await qaIsolationMonitorJob(c as any) // unchanged
        d = await lastDetails()
        expect(d.alerts).toEqual([])
        expect(await notifications()).toBe(0)
        expect(await businessRows()).toBe(before) // the job wrote no business data

        // The QA flag is removed from qa-market: alert + admin notification.
        await tenants.updateTenants({ id: qaMarket.id, settings: { ...(qaMarket.settings ?? {}), test_business: false } })
        await qaIsolationMonitorJob(c as any)
        d = await lastDetails()
        expect(d.alerts).toEqual([{ handle: "qa-market", kind: "qa_flag_changed", detail: "test_business true -> false" }])
        expect(await notifications()).toBe(1)

        // A real (non-test) customer appears at qa-shop: isolation degraded.
        const real = await (c.resolve(Modules.CUSTOMER) as any).createCustomers({ email: "huda@realmail.bh", has_account: true })
        await link.create({ foulad_tenant: { foulad_tenant_id: qaShop.id }, [Modules.CUSTOMER]: { customer_id: real.id } })
        await qaIsolationMonitorJob(c as any)
        d = await lastDetails()
        expect(d.alerts).toEqual([{ handle: "qa-shop", kind: "isolation_degraded", detail: "non_test_customers 0 -> 1" }])
        expect(await notifications()).toBe(2)
        // Snapshot is aggregates only, and the owner sees it in the overview's QA block.
        expect(JSON.stringify(d)).not.toMatch(/@|ten_[0-9A-Z]{6}|cus_/)
        const ov = (await api.get("/sedra/app/admin/overview", H(ctx.admin))).data
        expect(ov.qa_activity.isolation_monitor).toMatchObject({ status: "succeeded", alerts: [{ handle: "qa-shop", kind: "isolation_degraded" }] })
        expect(ov.problems_24h.production.total).toBe(11) // monitoring never counts as a production error
      })

      it("never rewrites or deletes audit rows", async () => {
        const gov: any = getContainer().resolve(AGENT_GOVERNANCE_MODULE)
        // Platform access itself is audited (one platform.admin_access row per request); nothing else is written or removed.
        const rows = async () => (await gov.listAuditLogs({}, { take: 100000 })).filter((r: any) => r.capability !== "platform.admin_access").map((r: any) => r.id).sort()
        const before = await rows()
        await overview()
        await overview("?include_test=1")
        expect(await rows()).toEqual(before)
      })
    })
  },
})
